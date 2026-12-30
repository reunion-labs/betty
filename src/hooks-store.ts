import crypto from 'node:crypto';
import type { AgentRunner } from './agent-runners.js';
import type { AgentHookRequest, AgentHookReceipt } from './hooks-prompt.js';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cliName } from './distribution.js';
import { SUBCODES, subcodeDetails } from './error-subcodes.js';
import { CliError, asCliError, blockingError, isCliError, validationError } from './errors.js';
import { ensureDir, readJson, writeJson } from './fsutil.js';
import { rootStorage } from './paths.js';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { recorderAlive, remainingHookProcesses } from './hooks-process.js';
import type { ProcessIdentity } from './process-identity.js';
import type { HookDefinition, HookEvent, HookPlanEntry } from './hooks-config.js';
import type { Manifest } from './types.js';

// handed-off: a caller prompt given to the calling Agent, which performs it;
// Betty neither executes nor tracks its outcome.
export const HOOK_STATUSES = ['prepared', 'queued', 'running', 'succeeded', 'failed', 'timed-out', 'unknown', 'disabled', 'abandoned', 'handed-off'] as const;
export type HookStatus = typeof HOOK_STATUSES[number];
export interface HookContext {
  schemaVersion: 1;
  eventId: string;
  runId: string;
  event: HookEvent;
  phase: 'before' | 'after' | 'failure';
  operation: 'create' | 'add-repo' | 'destroy';
  task: Manifest['task'];
  workspace: { taskRoot: string; repos: string[]; addedRepos: string[] };
  repo: HookPlanEntry['repo'];
  result: { status: 'pending' | 'succeeded' | 'failed'; error: string | null; archiveRoot: string | null; diskReclaimed: boolean | null };
  execution: { cwd: string; snapshotRoot: string; attempt: number; retryOf: string | null };
}
export interface HookRun {
  schemaVersion: 1;
  id: string;
  eventId: string;
  taskId: string;
  hookId: string;
  scope: 'global' | 'repo';
  repo: HookPlanEntry['repo'];
  digest: string;
  configPath: string;
  hook: HookDefinition;
  interpreterPath: string | null;
  runner?: AgentRunner;
  operationId?: string;
  request?: AgentHookRequest;
  receipt?: AgentHookReceipt;
  snapshotRoot: string;
  snapshotDigest: string;
  context: HookContext;
  status: HookStatus;
  /** The process that supervises the Hook: the command itself, or the worker of an async one. */
  pid: number | null;
  processIdentity?: ProcessIdentity;
  /** The process of the Hook itself, which on POSIX is also its process group. */
  hookPid?: number;
  hookProcessIdentity?: ProcessIdentity;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  heartbeatAt: string | null;
  exitCode: number | null;
  error: string | null;
  retryOf: string | null;
  retryKey: string | null;
  attempt: number;
  stdoutPath: string;
  stderrPath: string;
}
export interface HookEventRecord {
  schemaVersion: 1; id: string; taskId: string; event: HookEvent;
  context: Omit<HookContext, 'runId' | 'repo' | 'execution'>;
  runIds: string[];
  status: 'prepared' | 'dispatching' | 'dispatched';
  operationId?: string;
  createdAt: string;
}

export function newHookId(): string { return crypto.randomUUID(); }
// Every Hook record path starts here, so a root of another product is refused before any record or lock is read or written.
export function hookStore(root: string): string { rootStorage(root); return path.join(root, 'hook-runs'); }
export async function canonicalHookPath(target: string): Promise<string> {
  try { return await fs.realpath(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return path.join(await canonicalHookPath(path.dirname(target)), path.basename(target));
  }
}
// The store holds prompts, contexts and operation records: only its owner may enter it, which also covers everything
// below it. Every process writes it first through a lock or an event preparation, both of which call this; a store an
// earlier version created with the default mode is tightened then. Only the owner may change the mode, so a store
// another user owns (a root shared between users) is left as it is rather than failing every command with EPERM.
export async function ensureHookStore(root: string): Promise<void> {
  const store = hookStore(root);
  await ensureDir(root);
  await fs.mkdir(store, { recursive: true, mode: 0o700 });
  const stat = await fs.stat(store);
  if (stat.mode & 0o077 && stat.uid === process.getuid?.()) await fs.chmod(store, 0o700);
}
export async function assertDurableHookStore(root: string, taskRoot: string): Promise<void> {
  const store = hookStore(root);
  try {
    if ((await fs.lstat(store)).isSymbolicLink()) throw validationError('Hook state directory must not be a symlink.', undefined, { store });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const relative = path.relative(await canonicalHookPath(path.resolve(taskRoot)), await canonicalHookPath(path.resolve(store)));
  if (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)) {
    throw validationError('Hook state must be outside the target workspace.', undefined, { store, taskRoot });
  }
}
export function recordPath(root: string, id: string, kind: 'runs' | 'events' = 'runs'): string {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw validationError('Invalid Hook record ID.', undefined, { id });
  return path.join(hookStore(root), kind, `${id}.json`);
}
export async function saveRun(root: string, run: HookRun): Promise<void> { await writeJson(recordPath(root, run.id), run); }

export async function readRun(root: string, id: string): Promise<HookRun> {
  const file = recordPath(root, id);
  try { return observedRun(id, await readJson<HookRun | null>(file, null)); }
  catch (error) { throw isCliError(error) ? error : unreadableRecord(error, file); }
}

// The failure to read one record, which says nothing about the file by itself: the same error, with the file in its details.
function unreadableRecord(error: unknown, filePath: string): CliError {
  const { code, message, exitCode, hint, details } = asCliError(error);
  return new CliError(code, message, exitCode, hint, { ...details, filePath });
}

function observedRun(id: string, run: HookRun | null): HookRun {
  if (!run) throw validationError('Hook run does not exist.', undefined, { runId: id });
  const active = run.status === 'queued' || run.status === 'running';
  // A stale queued record or a disappeared supervisor has an unknown outcome.
  // Observation never restarts a process or asserts whether its effects happened.
  if (active && ((run.pid !== null && !recorderAlive(run)) ||
    Date.now() - Date.parse(run.heartbeatAt ?? run.createdAt) > Math.max(run.hook.timeout_ms + 30_000, 60_000))) {
    return { ...run, status: 'unknown', error: 'Supervisor disappeared or its lease expired; effects may have happened. Explicit retry with --ack-unknown is required.' + remainingHookProcesses(run) };
  }
  return run;
}

export async function listHookRuns(root: string, taskId?: string): Promise<HookRun[]> {
  const directory = path.join(hookStore(root), 'runs');
  let files: string[];
  try { files = await fs.readdir(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const runs: HookRun[] = [];
  // Every run is kept until it is pruned, so read each record with one synchronous
  // call: several times faster than an awaited existence check and read per file.
  // Writers replace records by rename, so a read never sees a partial record; one
  // removed since the listing (by prune) is skipped, anything else fails closed:
  // which task a damaged record belongs to is not known, so it fails every list.
  for (const file of files.filter((name) => name.endsWith('.json')).sort()) {
    const id = file.slice(0, -5);
    let run: HookRun;
    try { run = observedRun(id, JSON.parse(readFileSync(recordPath(root, id), 'utf8')) as HookRun | null); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw unreadableRecord(error, path.join(directory, file)); }
    if (!taskId || run.taskId === taskId) runs.push(run);
  }
  return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/**
 * Whether an unfinished run ends without help: its worker is at work or about to start. A prepared run is only started
 * by the command that prepared it, so once that command has returned it has to be inspected and resolved, like an
 * unknown one.
 */
export function runEndsByItself(run: Pick<HookRun, 'status'>): boolean {
  return run.status === 'queued' || run.status === 'running';
}

// `repos` narrows the check to Hook runs of those repositories (remove-repo only
// needs its own targets to be idle).
export async function assertNoLiveRepoHooks(root: string, taskId: string, repos?: string[]): Promise<void> {
  const unsafe = (await listHookRuns(root, taskId)).filter((run) => run.hook.cwd === 'repo' &&
    (!repos || repos.includes(run.repo?.name as string)) &&
    ['prepared', 'queued', 'running', 'unknown'].includes(run.status));
  if (!unsafe.length) return;
  const ids = (endsByItself: boolean) => unsafe.filter((run) => runEndsByItself(run) === endsByItself).map((run) => run.id);
  const active = ids(true), stale = ids(false);
  throw blockingError('Repo-cwd Hooks may still be using this workspace.', [
    ...(active.length ? [`Wait for each run with ${active.map((id) => `\`${cliName()} hooks wait ${id} --json\``).join(', ')}.`] : []),
    ...(stale.length ? [`Inspect ${stale.map((id) => `\`${cliName()} hooks status ${id} --json\``).join(', ')}; once no process uses the workspace, record that for each run with ${stale.map((id) => `\`${cliName()} hooks resolve ${id} --note <evidence> --execute --json\``).join(', ')}.`] : []),
    'Then run this command again.'
  ].join(' '), {
    runIds: unsafe.map((run) => run.id),
    runs: unsafe.map((run) => ({ id: run.id, hookId: run.hookId, repo: run.repo!.name, status: run.status, pid: run.pid, createdAt: run.createdAt, heartbeatAt: run.heartbeatAt })),
    // One run that has to be resolved first keeps blocking the command.
    ...subcodeDetails(SUBCODES.hookRunning, stale.length === 0)
  });
}

export async function claimRun(root: string, id: string): Promise<boolean> {
  const claim = path.join(hookStore(root), 'claims', id);
  // Validate ID before constructing an exclusive filesystem claim.
  recordPath(root, id);
  await ensureDir(path.dirname(claim));
  try { await fs.mkdir(claim); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
}

function waitDeadline(timeoutSeconds: number): number {
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) throw validationError('Hook wait timeout must be nonnegative.');
  return Date.now() + timeoutSeconds * 1000;
}

// Reads the run again and again until it has ended or the deadline has passed, and returns it as it was read last.
async function observeUntil(root: string, id: string, deadline: number): Promise<HookRun> {
  for (;;) {
    const run = await readRun(root, id);
    if (!runEndsByItself(run) || Date.now() >= deadline) return run;
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, deadline - Date.now())));
  }
}

export async function waitForHook(root: string, id: string, timeoutSeconds: number): Promise<HookRun> {
  const run = await observeUntil(root, id, waitDeadline(timeoutSeconds));
  if (!runEndsByItself(run)) return run;
  throw blockingError('Timed out waiting for Hook; it has not been cancelled.', undefined, { runId: id, status: run.status, ...subcodeDetails(SUBCODES.hookRunning, true) });
}

/**
 * Waits until no run of the task is queued or running, and returns all its runs as `listHookRuns` does. A prepared or
 * unknown run may never end, so it is returned as it is and not waited for. While the command that starts the Hooks is
 * still at work, that can be between two of them, with the later ones prepared.
 */
export async function waitForTaskHooks(root: string, taskId: string, timeoutSeconds: number): Promise<HookRun[]> {
  const deadline = waitDeadline(timeoutSeconds);
  for (;;) {
    const runs = await listHookRuns(root, taskId);
    const pending = runs.filter(runEndsByItself);
    if (!pending.length) return runs;
    if (Date.now() >= deadline) {
      throw blockingError('Timed out waiting for the Hooks of the task; none of them has been cancelled.',
        `Run the command again to go on waiting, or pass a longer --timeout. \`${cliName()} hooks status --task-id ${taskId} --json\` shows the runs.`,
        { taskId, runIds: pending.map((run) => run.id), ...subcodeDetails(SUBCODES.hookRunning, true) });
    }
    // Listing reads every record of the root, so between two lists only the pending runs are read. The next list also
    // finds a run that was started meanwhile, such as a retry.
    for (const run of pending) await observeUntil(root, run.id, deadline);
  }
}

export async function resolveHookRun(root: string, id: string, note: string, execute: boolean): Promise<HookRun> {
  if (!note.trim()) throw validationError('Explain how you verified this run no longer uses the workspace.');
  let run = await readRun(root, id);
  const release = execute ? await acquireHookWorkspaceLock(root, run.taskId, run.context.workspace.taskRoot, run.id) : null;
  try {
  run = await readRun(root, id);
  if (!['unknown', 'prepared', 'abandoned'].includes(run.status)) {
    throw blockingError('Only unknown or undispatched prepared attempts can be resolved.', undefined, { status: run.status });
  }
  const resolved: HookRun = { ...run, status: 'abandoned', endedAt: new Date().toISOString(), error: `Manually resolved without replay: ${note}` };
  if (execute) await saveRun(root, resolved);
  return execute ? resolved : run;
  } finally { if (release) await release(); }
}
