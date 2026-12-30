import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cliName } from './distribution.js';
import { SUBCODES, subcodeDetails } from './error-subcodes.js';
import { blockingError, validationError } from './errors.js';
import { ensureDir, isProcessAlive, writeJson } from './fsutil.js';
import { readHookOperation } from './hooks-operation-store.js';
import { assertDurableHookStore, ensureHookStore, hookStore, listHookRuns, newHookId, runEndsByItself, type HookRun } from './hooks-store.js';
import { recorderAlive } from './hooks-process.js';
import { processIdentity, type ProcessIdentity } from './process-identity.js';

interface HookLockOwner { id: string; taskId: string; runId: string | null; pid: number; processIdentity?: ProcessIdentity; createdAt: string }
function lockPath(root: string, taskId: string, runId: string | null): string {
  return path.join(hookStore(root), 'workspace-locks', `${crypto.createHash('sha256').update(JSON.stringify([taskId, runId])).digest('hex')}.json`);
}

/** The task's Hook runs that are not finished, in any cwd. */
export async function unfinishedRuns(root: string, taskId: string): Promise<HookRun[]> {
  const unfinished: HookRun[] = [];
  for (const run of await listHookRuns(root, taskId)) {
    if (['succeeded', 'failed', 'timed-out', 'disabled', 'abandoned', 'handed-off'].includes(run.status)) continue;
    // Only its own operation dispatches a prepared run, and retry refuses one, so a
    // prepared run of an ended operation can never start. One without an operation
    // (a retry attempt), or whose operation record is missing or not finished, still counts.
    if (run.status === 'prepared' && run.operationId && await operationEnded(root, run.operationId)) continue;
    unfinished.push(run);
  }
  return unfinished;
}

// A record that cannot be read (missing, malformed or unreadable) is not an ended
// operation: its run keeps the recovery declined with the ordinary lock error.
async function operationEnded(root: string, id: string): Promise<boolean> {
  try { return ['succeeded', 'failed', 'abandoned'].includes((await readHookOperation(root, id)).status); }
  catch { return false; }
}

// A lock file or recovery claim; undefined when it was removed since it was listed or linked.
async function readOwner(file: string): Promise<HookLockOwner | null | undefined> {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) as HookLockOwner | null; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

// A lock of the whole task or operation whose owner has exited: the only kind that recovery may take. A record that
// cannot be verified never is one.
function hasDeadOwner(owner: HookLockOwner, taskId: string): boolean {
  return owner.taskId === taskId && owner.runId === null && Number.isInteger(owner.pid) && owner.pid > 0 && !recorderAlive(owner);
}

// Automatic recovery and hooks unlock serialize on this claim for one exact owner, so
// neither removes a lock the other has replaced. It holds the claimant's owner record.
function recoveryClaim(target: string, ownerId: string): string {
  return target + '.reap-' + crypto.createHash('sha256').update(ownerId).digest('hex');
}
async function linkClaim(staged: string, claim: string): Promise<boolean> {
  try { await fs.link(staged, claim); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
}
// Whether the claim still holds this claimant's record: hooks unlock may have taken it over.
async function holdsClaim(claim: string, claimantId: string): Promise<boolean> {
  return (await readOwner(claim))?.id === claimantId;
}

// A recovery takes milliseconds. A claim whose process has exited, or that is older
// than this (its PID may have been reused since), was left by an interrupted one.
export const STALE_RECOVERY_CLAIM_MS = 5 * 60 * 1000;
function claimInUse(claimant: HookLockOwner | null | undefined): boolean {
  return claimant ? recorderAlive(claimant) && Date.now() - Date.parse(claimant.createdAt) < STALE_RECOVERY_CLAIM_MS : false;
}

// Whether the same acquisition, tried again later, may get the lock that `holder` (as readOwner gives it) keeps now. A
// released lock is free and a live holder ends. A dead one is only taken by an acquisition that `recovers`, and not past
// the claim of an interrupted recovery (hooks unlock) or, for a teardown, past a run that has to be resolved first.
async function lockRetryable(root: string, target: string, taskId: string, holder: HookLockOwner | null | undefined, recovers: boolean): Promise<boolean> {
  if (!holder) return holder === undefined;
  if (isProcessAlive(holder.pid) && recorderAlive(holder)) return true;
  if (!recovers || !hasDeadOwner(holder, taskId)) return false;
  const claimant = await readOwner(recoveryClaim(target, holder.id));
  if (claimant !== undefined) return claimInUse(claimant);
  return taskId.startsWith('operation:') || (await unfinishedRuns(root, taskId)).every(runEndsByItself);
}

// hooks unlock takes over a stale claim by moving it aside under a name of its own:
// of two commands taking over one claim, only the one whose rename moved it goes
// on, and a claim another command took in between is put back.
async function takeOverStaleClaim(staged: string, claim: string, claimantId: string): Promise<boolean> {
  const holder = await readOwner(claim);
  if (claimInUse(holder)) return false;
  const aside = `${claim}.stale-${claimantId}`;
  try { await fs.rename(claim, aside); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return linkClaim(staged, claim); }
  const moved = await readOwner(aside);
  if (moved?.id !== holder?.id) await linkClaim(aside, claim);
  await fs.unlink(aside);
  return moved?.id === holder?.id && linkClaim(staged, claim);
}

// Operation ownership can be recovered after a dead owner. End, remove-repo and
// restore-repo additionally opt into workspace recovery, but only with no
// unfinished runs of any cwd. Returns true once the dead owner's lock is removed;
// a teardown recovery declined for unfinished runs returns that owner's ID and
// their IDs, and any other refusal false.
async function reapHookLock(root: string, target: string, taskId: string, claimant: { id: string; staged: string }, teardown: boolean): Promise<boolean | { ownerId: string; runIds: string[] }> {
  const previous = await readOwner(target);
  if (!previous || !hasDeadOwner(previous, taskId)) return false;
  const unfinished = teardown ? await unfinishedRuns(root, taskId) : [];
  if (unfinished.length) return { ownerId: previous.id, runIds: unfinished.map((run) => run.id) };
  // A crashed reaper leaves this claim for hooks unlock; it must never let a
  // delayed reaper remove a new lock.
  const recovery = recoveryClaim(target, previous.id);
  if (!await linkClaim(claimant.staged, recovery)) return false;
  try {
    const current = await readOwner(target);
    if (!current || current.id !== previous.id || recorderAlive(current)) return false;
    const rechecked = teardown ? await unfinishedRuns(root, taskId) : [];
    if (rechecked.length) return { ownerId: previous.id, runIds: rechecked.map((run) => run.id) };
    // hooks unlock takes over a claim older than five minutes, also from a reaper
    // suspended that long, and may then remove this lock and let a new owner take
    // it: check the claim before saving evidence and again before removing the lock.
    if (!await holdsClaim(recovery, claimant.id)) return false;
    await writeJson(path.join(hookStore(root), 'lock-resolutions', previous.id + '.json'), {
      dryRun: false, taskId, lockId: previous.id, owner: previous,
      note: teardown
        ? 'Automatically recovered teardown workspace lock after its owner process exited and no unfinished Hook runs remained.'
        : 'Automatically recovered operation ownership lock after its owner process exited.', removed: true
    });
    if (!await holdsClaim(recovery, claimant.id)) return false;
    await fs.unlink(target);
    return true;
  } finally {
    // Unlock can also take the claim over and remove it between this check and the
    // removal, so a claim that is gone by then is not an error.
    if (await holdsClaim(recovery, claimant.id)) await fs.rm(recovery, { force: true });
  }
}

// Queue publication and the entire teardown share this exclusive lock. Once a
// repo-cwd run is queued, its durable record protects the workspace until its
// outcome is terminal. Ordinary workspace and run acquisitions stay manual;
// only end, remove-repo and restore-repo opt into dead-owner recovery after
// checking every task run.
export async function acquireHookWorkspaceLock(root: string, taskId: string, taskRoot: string, runId: string | null = null, options: { recoverTeardown?: boolean } = {}): Promise<() => Promise<void>> {
  await assertDurableHookStore(root, taskRoot);
  await ensureHookStore(root);
  const target = lockPath(root, taskId, runId);
  const owner: HookLockOwner = { id: newHookId(), taskId, runId, pid: process.pid, processIdentity: processIdentity(process.pid), createdAt: new Date().toISOString() };
  const staged = path.join(hookStore(root), 'lock-claims', `${owner.id}.json`);
  await writeJson(staged, owner);
  await ensureDir(path.dirname(target));
  try {
    try { await fs.link(staged, target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const operationLock = taskId.startsWith('operation:');
      const recovers = runId === null && (operationLock || options.recoverTeardown === true);
      const held = async (holder: HookLockOwner | null | undefined) =>
        subcodeDetails(SUBCODES.lockHeld, await lockRetryable(root, target, taskId, holder, recovers));
      const recovered = recovers &&
        await reapHookLock(root, target, taskId, { id: owner.id, staged }, !operationLock);
      if (recovered === true) {
        try { await fs.link(staged, target); }
        catch (claimError) { if ((claimError as NodeJS.ErrnoException).code !== 'EEXIST') throw claimError;
          throw blockingError('Another process acquired the recovered Hook lock.', undefined, { taskId, ...await held(await readOwner(target)) }); }
      } else {
        // The holder may release between the failed link and this read.
        const holder = await readOwner(target);
        if (holder === undefined) throw blockingError('Workspace Hook lock was released while this command checked it.', 'Run the command again.', { owner: null, taskId, ...await held(holder) });
        // A dead owner's teardown lock that unfinished runs kept: name them, so the caller can finish or resolve them.
        // A lock another process took since then is reported as an ordinary lock with its own owner.
        if (typeof recovered === 'object' && holder?.id === recovered.ownerId) {
          throw blockingError('Workspace Hook execution or teardown is locked.',
            `Its owner exited, but automatic recovery waits for the unfinished Hook runs in details.recovery.runIds: inspect ${recovered.runIds.map((id) => `\`${cliName()} hooks status ${id} --json\``).join(', ')}, wait for each run or resolve it, then run this command again. Or inspect the workspace and run \`${cliName()} hooks unlock --task-id ${taskId} --lock-id ${recovered.ownerId} --note <text> --execute --json\` with this exact lock ID.`,
            { owner: holder, taskId, recovery: { declined: true, runIds: recovered.runIds }, ...await held(holder) });
        }
        throw blockingError('Workspace Hook execution or teardown is locked.',
          `Wait for the owner (\`${cliName()} hooks locks --json\` lists it). After a crash, inspect the workspace, then run \`${cliName()} hooks unlock --task-id <id> --lock-id <id> --note <text> --execute --json\` with the task ID and lock ID that hooks locks reports for this lock.`,
          { owner: holder, taskId, ...await held(holder) });
      }
    }
  } finally { await fs.unlink(staged); }
  return async () => { await fs.unlink(target); };
}

export async function unlockHookWorkspace(root: string, taskId: string, lockId: string, note: string, execute: boolean) {
  if (!note.trim()) throw validationError('Explain how you verified the interrupted operation and its processes.');
  const owner = (await listHookLocks(root)).find((item) => item.taskId === taskId && item.id === lockId);
  const target = owner ? lockPath(root, taskId, owner.runId) : '';
  if (!owner || owner.id !== lockId) throw blockingError('Workspace Hook lock does not match the inspected lock ID.', undefined, { owner, taskId });
  if (recorderAlive(owner)) throw blockingError('Workspace Hook lock owner is still alive.', undefined, { owner });
  const result = { dryRun: !execute, taskId, lockId, owner, note, removed: execute };
  if (execute) {
    // Recovery is explicit maintenance: callers must serialize unlock commands.
    // It takes the claim of automatic recovery and reads the lock again under it,
    // so a lock replaced since the query is kept. Save its evidence before
    // removing the lock; never kill or replay a process.
    const claimant: HookLockOwner = { id: newHookId(), taskId, runId: owner.runId, pid: process.pid, processIdentity: processIdentity(process.pid), createdAt: new Date().toISOString() };
    const staged = path.join(hookStore(root), 'lock-claims', `${claimant.id}.json`);
    const claim = recoveryClaim(target, owner.id);
    await writeJson(staged, claimant);
    try {
      if (!await linkClaim(staged, claim) && !await takeOverStaleClaim(staged, claim, claimant.id)) {
        throw blockingError('Another recovery of this Hook lock is in progress.',
          `Wait for it to finish, then run \`${cliName()} hooks locks --json\` again. A claim whose process exited, or that is older than five minutes, is taken over.`,
          { owner, taskId, claim });
      }
      try {
        const current = await readOwner(target);
        if (current?.id !== lockId) throw blockingError('Workspace Hook lock does not match the inspected lock ID.', undefined, { owner: current ?? null, taskId });
        await writeJson(path.join(hookStore(root), 'lock-resolutions', `${lockId}.json`), result);
        await fs.unlink(target);
      } finally { await fs.unlink(claim); }
    } finally { await fs.unlink(staged); }
  }
  return result;
}

export async function listHookLocks(root: string): Promise<HookLockOwner[]> {
  let files: string[];
  const directory = path.join(hookStore(root), 'workspace-locks');
  try { files = await fs.readdir(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const owners: HookLockOwner[] = [];
  for (const file of files.filter((item) => item.endsWith('.json')).sort()) {
    const owner = await readOwner(path.join(directory, file));
    if (owner) owners.push(owner);
  }
  return owners;
}
