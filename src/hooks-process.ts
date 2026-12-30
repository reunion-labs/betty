// Hook-specific subprocess helpers. Like shell.ts, this is a command runner
// boundary: callers supply argv and never construct shell command strings.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { productEnv } from './distribution.js';
import { validationError } from './errors.js';
import { HOOK_EXECUTABLE_HINT, hookExecutableProblem } from './hooks-executable.js';
import { interruptedBy, onInterrupt, type InterruptSignal } from './hooks-interrupt.js';
import { comparedToRecorded, localOwner, type ProcessIdentity } from './process-identity.js';
import type { FileHandle } from 'node:fs/promises';

// How long an interrupted Hook has to end after SIGTERM before SIGKILL ends what is left of its process group, and how
// long that is then waited for, because a process that the kernel keeps cannot hold up the command.
export const HOOK_STOP_GRACE_MS = 2000;
const HOOK_KILL_WAIT_MS = 1000;
const HOOK_STOP_POLL_MS = 20;

/** The error of a run that its command did not start any more. */
export function notStarted(signal: InterruptSignal): string { return `Not started: the command received ${signal}.`; }

export async function spawnHookWorker(command: string, args: string[], cwd: string): Promise<number> {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', cwd });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(child.pid!); });
  });
}

export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether the process that wrote a Hook record (a run, an operation or a lock) still runs; another one that has its PID now does not count. */
export function recorderAlive(record: { pid: number | null; processIdentity?: ProcessIdentity }): boolean {
  const pid = record.pid as number;
  return processAlive(pid) && comparedToRecorded(pid, record.processIdentity) !== 'other';
}

// Signals the process group of a Hook, on Windows its process alone; 0 only asks. False when nothing is left of it. What
// may not be signalled is still there.
function signalHook(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { process.kill(process.platform === 'win32' ? pid : -pid, signal); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * What still runs of a Hook whose supervisor is gone, as a sentence that follows the error of its run; empty when nothing
 * does, or when that cannot be told from here. Only a process that is certainly the Hook is called that.
 */
export function remainingHookProcesses(run: { hookPid?: number; hookProcessIdentity?: ProcessIdentity }): string {
  const { hookPid: pid, hookProcessIdentity: identity } = run;
  if (!pid || (identity && !localOwner(identity))) return '';
  const leader = processAlive(pid) ? comparedToRecorded(pid, identity) : 'gone';
  if (leader === 'same') return ` The Hook still runs: its PID, which is also its process group, is ${pid}.`;
  return leader !== 'other' && signalHook(pid, 0) ? ` Something of the Hook may still run: there is a process group ${pid}, which was its own. Check what is in it before you stop it.` : '';
}

// Ends the whole process group, not only its leader: the leader can exit before the processes that it started.
async function stopHook(pid: number): Promise<void> {
  const gone = async (withinMs: number): Promise<boolean> => {
    for (const deadline = performance.now() + withinMs; signalHook(pid, 0); await sleep(HOOK_STOP_POLL_MS)) {
      if (performance.now() >= deadline) return false;
    }
    return true;
  };
  signalHook(pid, 'SIGTERM');
  if (await gone(HOOK_STOP_GRACE_MS)) return;
  signalHook(pid, 'SIGKILL');
  await gone(HOOK_KILL_WAIT_MS);
}

export async function runHookProcess(command: string, args: string[], options: {
  cwd: string; contextPath: string; stdoutPath: string; stderrPath: string; timeoutMs: number; agentRequestPath?: string; agentResultPath?: string;
  onSpawn?: (pid: number) => void;
}): Promise<{ exitCode: number; timedOut: boolean; error: string | null; interruptedBy?: InterruptSignal }> {
  // Checked immediately before spawn: planning checked the same program, but it
  // may have changed since.
  const problem = process.platform === 'win32' ? null : await hookExecutableProblem(command);
  if (problem) throw validationError(`Hook executable cannot run directly: ${problem}.`, HOOK_EXECUTABLE_HINT, { executable: command, problem });
  // Direct file descriptors avoid unbounded output buffers and pipes kept alive
  // by grandchildren. Timeout kills the POSIX process group, even if SIGTERM is
  // ignored. Windows kills the direct process; no process-tree guarantee there.
  const stdout = await fs.open(options.stdoutPath, 'a');
  let stderr: FileHandle | undefined;
  try {
    stderr = await fs.open(options.stderrPath, 'a');
    // No signal is handled between this check and the reaction below, because nothing in between waits.
    const early = interruptedBy();
    if (early) throw new Error(notStarted(early));
    const child = spawn(command, args, { cwd: options.cwd, detached: process.platform !== 'win32',
      // The contract variables are set under the primary prefix and every legacy one.
      env: { ...process.env, ...productEnv('HOOK_CONTEXT', options.contextPath),
        ...(options.agentRequestPath ? { ...productEnv('AGENT_REQUEST', options.agentRequestPath), ...productEnv('AGENT_RESULT', options.agentResultPath as string) } : {}) },
      stdio: ['ignore', stdout.fd, stderr.fd] });
    // There is none when the program could not be started.
    if (child.pid) options.onSpawn?.(child.pid);
    let timedOut = false;
    let interruption: { signal: InterruptSignal; stopped: Promise<void> } | undefined;
    const timer = setTimeout(() => { timedOut = true; signalHook(child.pid!, 'SIGKILL'); }, options.timeoutMs);
    const stopReacting = onInterrupt((signal) => {
      // The timeout has ended this Hook already.
      if (timedOut) return;
      clearTimeout(timer);
      interruption = { signal, stopped: stopHook(child.pid!) };
    });
    const end = await new Promise<{ code: number | null; signal: NodeJS.Signals | null } | Error>((resolve) => {
      child.once('error', resolve);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    clearTimeout(timer);
    // The Hook has ended, so a signal from here on does not change its outcome.
    stopReacting();
    if (end instanceof Error) return { exitCode: 127, timedOut: false, error: end.message };
    if (interruption) {
      await interruption.stopped;
      return { exitCode: end.code ?? 1, timedOut: false, interruptedBy: interruption.signal, error: `Interrupted: the command that ran this Hook received ${interruption.signal}.` };
    }
    // A timed-out run reports 124 and the timeout's signal, never the code it may have exited with as the timer fired.
    return { exitCode: timedOut ? 124 : end.code ?? 1, timedOut, error: end.signal ?? (end.code && !timedOut ? `Hook exited with code ${end.code}.` : null) };
  } finally {
    await stdout.close();
    if (stderr) await stderr.close();
  }
}
