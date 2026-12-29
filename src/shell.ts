import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gitError, type CliError } from './errors.js';

// Node's spawnSync default maxBuffer is 1 MiB. A command that walks a large
// repository (e.g. `git status` over a big ignored tree) can exceed that, in
// which case spawnSync kills the child and reports a null status that callers
// would misread as a command failure. Raise the ceiling well above any realistic
// git query output as defense-in-depth against that ENOBUFS misclassification.
const MAX_OUTPUT_BUFFER_BYTES = 64 * 1024 * 1024;

// The variables that point Git at one repository: those of `git rev-parse
// --local-env-vars` that name a repository's directories or files. Git exports
// them to hooks and aliases, so a CLI started from a pre-commit hook, a `!` alias
// or `git rebase --exec` would otherwise send every git call it makes, whatever
// directory it names, to the repository that ran the hook. Configuration
// (`GIT_CONFIG` and `GIT_CONFIG_*`), identity, `GIT_NAMESPACE`, the replace-object
// variables and every other variable pass through, and so does the environment of
// every other program (a checkout provider's tool, a Hook command).
const REPOSITORY_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_GRAFT_FILE',
  'GIT_SHALLOW_FILE',
  'GIT_PREFIX'
];

// Git by name or by path, also as `git.exe`, its name on Windows: a plugin may
// run the path resolveExecutable returns.
function isGit(command: string): boolean {
  const name = path.basename(command);
  return name === 'git' || name.toLowerCase() === 'git.exe';
}

// The environment of a child process: the caller's, without the repository
// variables for git, and `env` over it, so a variable the caller passes wins.
function childEnv(command: string, env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const inherited = { ...process.env };
  if (isGit(command)) {
    for (const name of REPOSITORY_ENV) {
      delete inherited[name];
    }
  }
  return { ...inherited, ...env };
}

export interface RunResult {
  stdout: string;
  stderr: string;
  status: number;
  // Absent for normal results to preserve existing runner result shapes.
  outputLimitExceeded?: true;
  // The command could not be started or was killed, so `status` is not its answer. Absent like the one above.
  unanswered?: true;
}

export interface RunOptions {
  cwd?: string;
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
  maxBufferBytes?: number;
  /** `latin1` keeps each byte of the output as one character, for output that need not be UTF-8. */
  encoding?: 'utf8' | 'latin1';
}

// The most output of a failed command that an error carries: the last 16 KiB of each stream. A command can print up to
// MAX_OUTPUT_BUFFER_BYTES, and the whole error goes to stderr and into the command log.
export const MAX_FAILURE_OUTPUT_BYTES = 16 * 1024;

// The last `MAX_FAILURE_OUTPUT_BYTES` of `text`, starting on a character boundary.
export function lastOutput(text: string): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text);
  if (bytes.length <= MAX_FAILURE_OUTPUT_BYTES) {
    return { text, truncated: false };
  }
  let start = bytes.length - MAX_FAILURE_OUTPUT_BYTES;
  while ((bytes[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return { text: bytes.subarray(start).toString(), truncated: true };
}

// A short sentence for the failures of Git that an agent meets most, put before what Git printed; undefined for the
// rest. Git may print in the user's language, so only the English wording is matched, and an unmatched failure keeps
// the output of Git as its whole hint.
function gitFailureLead(output: string): string | undefined {
  const refused = 'The remote refused access: check that the SSH key or credentials of this machine can read the repository.';
  if (/permission denied \(|authentication failed|could not read (?:username|password)|http basic: access denied|returned error: 40[13]/i.test(output)) {
    return refused;
  }
  const missing = /couldn't find remote ref (\S+)/i.exec(output);
  if (missing) {
    return `The remote has no ref named ${missing[1]}: check the branch name (start and add-repo take --base-ref <branch>).`;
  }
  const dropped = 'The connection to the remote failed or dropped, which is usually temporary: run the command again.';
  // Git ends every failure to read a remote, a dropped connection included, with "Please make sure you have the correct
  // access rights", so that sentence says "refused" only when nothing above it names a network failure.
  if (/early eof|broken pipe|connection (?:reset|refused|closed)|timed out|could not resolve host|no route to host|network is unreachable|hung up unexpectedly|rpc failed/i.test(output)) {
    return dropped;
  }
  if (/correct access rights/i.test(output)) {
    return refused;
  }
  return /could not read from remote repository/i.test(output) ? dropped : undefined;
}

export interface CommandFailureResult {
  stdout: string;
  stderr: string;
  status: number;
  timedOut?: boolean;
  outputLimitExceeded?: boolean;
}

export interface CommandFailureOptions {
  /** Said before what the command printed, in place of the sentence for a recognised Git failure. */
  note?: string;
  /** More fields of `details`, after the standard ones. */
  details?: Record<string, unknown>;
}

/**
 * The error of a command that failed: GIT_CACHE_ERROR `<command> <args> failed`, with the hint the output of the
 * command, after a short sentence when it is a recognised failure of Git (a refused access, a dropped connection, a
 * missing ref), and `details` with the command, its arguments, directory and exit status, `timedOut`, and each stream
 * as `stdout` and `stderr`, the last 16 KiB of it (`stdoutTruncated` or `stderrTruncated` is true when the start was
 * cut). Every failed command the core reports goes through here, so they all look alike.
 */
export function commandFailure(
  command: string,
  args: string[],
  cwd: string | undefined,
  result: CommandFailureResult,
  options: CommandFailureOptions = {}
): CliError {
  const stdout = lastOutput(result.stdout);
  const stderr = lastOutput(result.stderr);
  const output = stderr.text.trim() || stdout.text.trim();
  const lead = options.note ?? (isGit(command) ? gitFailureLead(output) : undefined);
  return gitError(`${command} ${args.join(' ')} failed`, lead ? `${lead} ${output}`.trim() : output, {
    command,
    args,
    cwd,
    status: result.status,
    stdout: stdout.text,
    stderr: stderr.text,
    timedOut: result.timedOut ?? false,
    ...(result.outputLimitExceeded ? { outputLimitExceeded: true } : {}),
    ...(stdout.truncated ? { stdoutTruncated: true } : {}),
    ...(stderr.truncated ? { stderrTruncated: true } : {}),
    ...options.details
  });
}

export function run(command: string, args: string[], options: RunOptions = {}): RunResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: childEnv(command, options.env),
    encoding: options.encoding ?? 'utf8',
    input: options.input,
    timeout: options.timeoutMs,
    maxBuffer: options.maxBufferBytes ?? MAX_OUTPUT_BUFFER_BYTES
  });
  const stdout = result.stdout || '';
  const outputLimitExceeded = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS';
  const timedOut = !outputLimitExceeded && (result as { signal?: string | null }).signal === 'SIGTERM' && Boolean(options.timeoutMs);
  const stderrParts = [result.stderr || '', result.error?.message || ''];
  if (timedOut) {
    stderrParts.push(`timeout after ${options.timeoutMs}ms`);
  }
  const stderr = stderrParts.filter(Boolean).join('\n').trim() || result.stderr || '';
  const status = result.status ?? (timedOut ? 124 : 1);
  if (!options.allowFailure && status !== 0) {
    throw commandFailure(command, args, options.cwd, { stdout, stderr, status, timedOut, outputLimitExceeded });
  }
  return {
    stdout, stderr, status,
    ...(outputLimitExceeded ? { outputLimitExceeded: true as const } : {}),
    ...(result.status === null ? { unanswered: true as const } : {})
  };
}

export interface RunLoggedOptions extends RunOptions {
  stdoutFile: string;
  stderrFile: string;
}

export async function runLogged(command: string, args: string[], options: RunLoggedOptions): Promise<RunResult> {
  await fsp.mkdir(path.dirname(options.stdoutFile), { recursive: true });
  await fsp.mkdir(path.dirname(options.stderrFile), { recursive: true });
  const stdoutStream = fs.createWriteStream(options.stdoutFile, { flags: 'a' });
  const stderrStream = fs.createWriteStream(options.stderrFile, { flags: 'a' });
  let stdout = '';
  let stderr = '';
  let settled = false;
  let timedOut = false;
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: childEnv(command, options.env),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let timeoutHandle: NodeJS.Timeout | null = null;
  if (options.timeoutMs && options.timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      const note = `timeout after ${options.timeoutMs}ms\n`;
      stderr += note;
      stderrStream.write(note);
      child.kill('SIGTERM');
    }, options.timeoutMs);
  }

  child.stdout.on('data', (chunk: Buffer) => {
    const value = chunk.toString();
    stdout += value;
    stdoutStream.write(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    const value = chunk.toString();
    stderr += value;
    stderrStream.write(chunk);
  });

  const status = await new Promise<number>((resolve) => {
    child.on('error', (error) => {
      /* c8 ignore next 3 -- Defensive guard for rare duplicate child events. */
      if (settled) {
        return;
      }
      settled = true;
      stderr += error.message;
      stderrStream.write(error.message);
      resolve(127);
    });
    child.on('close', (code) => {
      /* c8 ignore next 3 -- Defensive guard for rare duplicate child events. */
      if (settled) {
        return;
      }
      settled = true;
      if (timedOut) {
        resolve(124);
        return;
      }
      /* c8 ignore next -- Node may report null for signal-only exits; normal test processes return a numeric code. */
      resolve(code ?? 1);
    });
  });

  if (timeoutHandle) {
    clearTimeout(timeoutHandle);
  }
  await new Promise<void>((resolve) => stdoutStream.end(resolve));
  await new Promise<void>((resolve) => stderrStream.end(resolve));

  if (!options.allowFailure && status !== 0) {
    throw commandFailure(command, args, options.cwd, { stdout, stderr, status, timedOut });
  }
  return { stdout, stderr, status };
}

export function git(args: string[], cwd?: string, allowFailure = false, env?: NodeJS.ProcessEnv): RunResult {
  return run('git', args, { cwd, allowFailure, env });
}

// Detached updater children must survive their caller and have a bounded process
// group lifetime, including npm descendants. No shell interpolation is used.
export function spawnDetached(command: string, args: string[], options: RunOptions = {}): void {
  const child = spawn(command, args, { cwd: options.cwd, env: childEnv(command, options.env), detached: true, stdio: 'ignore' });
  child.on('error', () => { /* The next invocation/status can retry a spawn failure. */ });
  child.unref();
}
export async function runBounded(command: string, args: string[], options: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', timedOut = false;
    const child = spawn(command, args, { cwd: options.cwd, env: childEnv(command, options.env), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = options.timeoutMs && options.timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
    }, options.timeoutMs) : undefined;
    child.stdout.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-MAX_OUTPUT_BUFFER_BYTES); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-MAX_OUTPUT_BUFFER_BYTES); });
    child.on('error', (error) => { clearTimeout(timer); resolve({ stdout, stderr: error.message, status: 127 }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr: timedOut ? 'Update subprocess timeout.' : stderr, status: timedOut ? 124 : (code ?? 1) }); });
  });
}

export interface HandoffExit {
  status: number | null;
  signal: NodeJS.Signals | null;
  /** The end of the helper's stderr, at most `stderrTailChars` characters, trimmed. */
  stderrTail: string;
}

export interface HandoffResult {
  pid: number;
  /** How the helper ended, or null when it was still running when the wait ended. */
  exit: HandoffExit | null;
}

export interface HandoffOptions {
  cwd?: string | null;
  /** How long to wait for the helper to exit; a helper still running then is left running. */
  waitMs: number;
  stderrTailChars: number;
}

interface StderrFile {
  directory: string;
  file: string;
  fd: number;
}

// A hand-off helper's stderr goes to a file in a fresh private temporary
// directory, not to a pipe. The helper, or a process it started (a terminal
// server, a session wrapper), can inherit stderr and outlive this CLI; on a pipe
// whose read end is gone its next write would kill it with SIGPIPE. The
// directory is removed once the tail is read, and a late writer keeps writing
// to the unlinked file. Null when no file can be made (the temporary directory
// is missing, full or read-only): stderr is then discarded, so the launch does
// not depend on it.
async function openStderrFile(): Promise<StderrFile | null> {
  let directory: string;
  try {
    directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'handoff-'));
  } catch {
    return null;
  }
  const file = path.join(directory, 'stderr');
  try {
    return { directory, file, fd: fs.openSync(file, 'a', 0o600) };
  } catch {
    await fsp.rm(directory, { recursive: true, force: true });
    return null;
  }
}

// The last `chars` characters of a file, trimmed. At most four bytes per
// character are read from its end, so a large stderr is not read whole.
async function readTail(file: string, chars: number): Promise<string> {
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, chars * 4);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.toString('utf8', 0, bytesRead).slice(-chars).trim();
  } finally {
    await handle.close();
  }
}

// Start a helper that hands work to another process and exits (osascript, a
// D-Bus client), detached so what it starts outlives this CLI, and wait for its
// exit. The exit comes from the process `exit` event: a process the helper
// started can hold its stderr long after the helper is gone, and must not hide
// the exit. Everything the helper wrote before it exited is in the stderr file
// by then, so the tail is read at once. A spawn `error` (ENOENT, EACCES)
// rejects. Stdin and stdout are discarded; no shell interpolation is used.
export async function spawnHandoff(command: string, args: string[], options: HandoffOptions): Promise<HandoffResult> {
  const stderrFile = await openStderrFile();
  try {
    let child: ChildProcess;
    try {
      child = spawn(command, args, { cwd: options.cwd ?? undefined, detached: true, stdio: ['ignore', 'ignore', stderrFile?.fd ?? 'ignore'] });
    } finally {
      // The child holds its own copy of the descriptor once spawn returns.
      if (stderrFile) {
        fs.closeSync(stderrFile.fd);
      }
    }
    const ended = await new Promise<Omit<HandoffExit, 'stderrTail'> | null>((resolve, reject) => {
      const waitTimer = setTimeout(() => resolve(null), options.waitMs);
      child.on('error', (error) => { clearTimeout(waitTimer); reject(error); });
      child.on('exit', (status, signal) => { clearTimeout(waitTimer); resolve({ status, signal }); });
    });
    child.unref();
    // A failed spawn emits `error` on the next tick, before the timer or an
    // exit can settle the wait, so here the child was spawned and has a pid.
    const pid = child.pid as number;
    if (!ended) {
      return { pid, exit: null };
    }
    const stderrTail = stderrFile ? await readTail(stderrFile.file, options.stderrTailChars) : '';
    return { pid, exit: { ...ended, stderrTail } };
  } finally {
    if (stderrFile) {
      await fsp.rm(stderrFile.directory, { recursive: true, force: true });
    }
  }
}

/** A word for a POSIX shell command in a hint: unchanged when it is plain, single-quoted otherwise. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}
