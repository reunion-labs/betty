import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireHookWorkspaceLock, listHookLocks, unlockHookWorkspace } from './hooks-lock.js';
import { beginHookOperation } from './hooks-operation.js';
import { assertHookOperationAvailable, publishHookOperation, readHookOperation, saveHookOperation, type HookOperation } from './hooks-operation-store.js';
import { remainingHookProcesses } from './hooks-process.js';
import { assertNoLiveRepoHooks, hookStore, listHookRuns, newHookId, readRun, recordPath, saveRun, type HookRun } from './hooks-store.js';
import { prepareHookEvent } from './hooks.js';
import { processIdentity, type ProcessIdentity } from './process-identity.js';
import type { Manifest } from './types.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeTempDir } from './testing/index.js';

let base: string, root: string, taskRoot: string, manifest: Manifest;
beforeEach(async () => {
  base = await makeTempDir('betty-hook-recovery-');
  root = path.join(base, 'root'); taskRoot = path.join(root, 'tasks/fixture');
  await fs.mkdir(taskRoot, { recursive: true });
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  manifest = { schema_version: 3, task: { id: 'recovery-task', slug: 'fixture', workspace_name: null, created_at: new Date().toISOString() },
    defaults: { freshness_window_seconds: 300 }, repos: {} };
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(base, { recursive: true, force: true }); });

async function deadLock(taskId = 'operation:fixture', runId: string | null = null) {
  await acquireHookWorkspaceLock(root, taskId, taskRoot, runId);
  const directory = path.join(hookStore(root), 'workspace-locks');
  for (const file of await fs.readdir(directory)) {
    const target = path.join(directory, file), owner = JSON.parse(await fs.readFile(target, 'utf8'));
    if (owner.taskId !== taskId || owner.runId !== runId) continue;
    owner.pid = 2147483647; await fs.writeFile(target, JSON.stringify(owner)); return { target, owner };
  }
  throw new Error('Fixture lock not found');
}
async function interrupted(events: HookOperation['events'] = {}, status: HookOperation['status'] = 'running', pid = 2147483647) {
  const now = new Date().toISOString();
  const operation: HookOperation = { schemaVersion: 1, id: newHookId(), kind: 'create', taskRoot, manifest, input: {},
    status, phase: 'mutation', events, result: null, failure: null, pid, createdAt: now, updatedAt: now };
  await publishHookOperation(root, operation); return operation;
}

it.each(['lock', 'event'] as const)('creates the Hook store private and tightens a store created with the default mode (first writer: %s)', async (writer) => {
  const write = async () => {
    if (writer === 'lock') await (await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot))();
    else await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' });
  };
  await write();
  expect((await fs.stat(hookStore(root))).mode & 0o077).toBe(0);
  await fs.chmod(hookStore(root), 0o755);
  await write();
  expect((await fs.stat(hookStore(root))).mode & 0o077).toBe(0);
});

it.each(['lock', 'event'] as const)('leaves the mode of a Hook store another user owns as it is (first writer: %s)', async (writer) => {
  await (await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot))();
  await fs.chmod(hookStore(root), 0o755);
  // Only the owner may change the mode: chmod by anyone else fails with EPERM.
  vi.spyOn(process as { getuid(): number }, 'getuid').mockReturnValue((await fs.stat(hookStore(root))).uid + 1);
  const chmod = vi.spyOn(fs, 'chmod').mockRejectedValue(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
  if (writer === 'lock') await (await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot))();
  else await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' });
  expect(chmod).not.toHaveBeenCalled();
  expect((await fs.stat(hookStore(root))).mode & 0o777).toBe(0o755);
});

it('automatically takes only a dead operation lock and records the old owner before removal', async () => {
  const { owner } = await deadLock();
  const release = await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot);
  const locks = await listHookLocks(root); expect(locks).toHaveLength(1);
  expect(locks[0]).toMatchObject({ taskId: owner.taskId, pid: process.pid }); expect(locks[0].id).not.toBe(owner.id);
  const evidence = JSON.parse(await fs.readFile(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'), 'utf8'));
  expect(evidence.owner).toMatchObject(owner); expect(JSON.stringify(evidence)).toMatch(/auto/i);
  await release(); expect(await listHookLocks(root)).toEqual([]);
});

it.each([['recovery-task', null], ['recovery-task', 'run-id'], ['operation:fixture', 'run-id']] as const)('keeps ordinary dead workspace/run lock %s %s under manual recovery', async (taskId, runId) => {
  const { owner } = await deadLock(taskId, runId);
  await expect(acquireHookWorkspaceLock(root, taskId, taskRoot, runId)).rejects.toMatchObject({ code: 'BLOCKING_STATE', details: { subcode: 'lock-held', retryable: false } });
  expect((await listHookLocks(root))[0].id).toBe(owner.id);
  await expect(fs.stat(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('never takes over an operation lock whose owner PID is alive', async () => {
  const release = await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot);
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  await release();
});

it('allows one concurrent dead-operation-lock recovery and keeps its new owner lock intact', async () => {
  const { owner } = await deadLock();
  const results = await Promise.allSettled([acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot), acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)]);
  expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((item) => item.status === 'rejected')).toHaveLength(1);
  const locks = await listHookLocks(root); expect(locks).toHaveLength(1); expect(locks[0].id).not.toBe(owner.id);
  for (const result of results) if (result.status === 'fulfilled') await result.value();
});

it.each([false, true])('abandons a dead operation without prepared runs when empty events exist: %s', async (withEvent) => {
  const event = withEvent ? await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' }) : null;
  const old = await interrupted(event ? { 'workspace.create.before': event.id } : {});
  await expect(assertHookOperationAvailable(root, 'fixture')).rejects.toMatchObject({ code: 'BLOCKING_STATE', details: { subcode: 'lock-held' } });
  expect((await readHookOperation(root, old.id)).status).toBe('unknown');
  await deadLock(); let executed = 0;
  expect(await beginHookOperation(root, taskRoot, manifest, 'create', {}, async () => { executed++; return { recovered: true }; })).toEqual({ recovered: true });
  expect(executed).toBe(1);
  const resolved = await readHookOperation(root, old.id); expect(resolved.status).toBe('abandoned'); expect(resolved.resolution).toMatch(/auto/i);
  expect(await listHookLocks(root)).toEqual([]);
});

it.each(['running', 'unknown'] as const)('never abandons a %s operation owned by a live PID', async (status) => {
  const old = await interrupted({}, status, process.pid); const work = vi.fn(async () => ({}));
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, work)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect(work).not.toHaveBeenCalled(); expect((await readHookOperation(root, old.id)).status).toBe(status);
});

it.each(['prepared', 'disabled', 'succeeded'] as const)('requires explicit abandon when any event contains a %s Hook run', async (status) => {
  const event = await prepareHookEvent(root, taskRoot, manifest, 'workspace.create.before', { operation: 'create' });
  const old = await interrupted({ 'workspace.create.before': event.id });
  const id = newHookId(); await fs.writeFile(recordPath(root, event.id, 'events'), JSON.stringify({ ...event, runIds: [id] }));
  await saveRun(root, { id, status, operationId: old.id } as HookRun);
  const work = vi.fn(async () => ({}));
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, work)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect(work).not.toHaveBeenCalled(); expect((await readHookOperation(root, old.id)).status).toBe('unknown');
});

it('does not recover an operation whose run was saved before its event was published', async () => {
  const old = await interrupted();
  await saveRun(root, { id: newHookId(), status: 'prepared', operationId: old.id } as HookRun);
  const work = vi.fn(async () => ({}));
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, work)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect(work).not.toHaveBeenCalled(); expect((await readHookOperation(root, old.id)).status).toBe('unknown');
});

it('fails closed when an interrupted operation event is missing or malformed', async () => {
  const id = newHookId(), old = await interrupted({ 'workspace.create.before': id });
  const work = vi.fn(async () => ({}));
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, work)).rejects.toThrow();
  await fs.mkdir(path.dirname(recordPath(root, id, 'events')), { recursive: true });
  await fs.writeFile(recordPath(root, id, 'events'), '{broken');
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, work)).rejects.toThrow();
  expect(work).not.toHaveBeenCalled(); expect((await readHookOperation(root, old.id)).status).toBe('unknown');
});

it.each([null, { pid: 0 }, { pid: 1.5 }, { taskId: 'other' }, { runId: 'run' }])('does not reclaim a dead operation lock with unverifiable owner %j', async (changed) => {
  const { target, owner } = await deadLock();
  await fs.writeFile(target, JSON.stringify(changed === null ? null : { ...owner, ...changed }));
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({ code: 'BLOCKING_STATE', details: { subcode: 'lock-held', retryable: false } });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(changed === null ? null : { ...owner, ...changed });
});

it('retains a stale owner when writing automatic recovery evidence fails', async () => {
  const { target, owner } = await deadLock(), rename = fs.rename.bind(fs);
  vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
    if (String(args[1]).includes('/lock-resolutions/')) throw new Error('evidence denied');
    return rename(...args);
  });
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toThrow('evidence denied');
  expect(JSON.parse(await fs.readFile(target, 'utf8')).id).toBe(owner.id);
});

it.each(['missing', 'replaced', 'alive'])('rechecks the stale owner after claiming recovery when the owner becomes %s', async (change) => {
  const { target, owner } = await deadLock(), link = fs.link.bind(fs);
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    await link(...args);
    if (String(args[1]).includes('.reap-')) {
      if (change === 'missing') await fs.unlink(target);
      else await fs.writeFile(target, JSON.stringify({ ...owner, ...(change === 'replaced' ? { id: newHookId() } : { pid: process.pid }) }));
    }
  });
  // Whatever took its place, the next command gets the lock or recovers it.
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({ code: 'BLOCKING_STATE', details: { subcode: 'lock-held', retryable: true } });
  await expect(fs.stat(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('propagates a denied recovery claim without removing the dead owner', async () => {
  const { target, owner } = await deadLock(), link = fs.link.bind(fs);
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    if (String(args[1]).includes('.reap-')) throw Object.assign(new Error('claim denied'), { code: 'EACCES' });
    return link(...args);
  });
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toThrow('claim denied');
  expect(JSON.parse(await fs.readFile(target, 'utf8')).id).toBe(owner.id);
});

it.each(['EEXIST', 'EACCES'])('does not claim ownership after recovered lock publication fails with %s', async (code) => {
  const { target } = await deadLock(), link = fs.link.bind(fs); let attempts = 0;
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    if (String(args[1]) === target && ++attempts === 2) {
      if (code === 'EEXIST') await fs.writeFile(target, JSON.stringify({ id: 'another-owner', taskId: 'operation:fixture', runId: null, pid: process.pid }));
      throw Object.assign(new Error('publication denied'), { code });
    }
    return link(...args);
  });
  if (code === 'EEXIST') {
    await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
    expect(JSON.parse(await fs.readFile(target, 'utf8')).id).toBe('another-owner');
  } else await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toThrow('publication denied');
});

it('does not automatically abandon unknown operations whose PID is alive or unrelated saved runs', async () => {
  const alive = await interrupted({}, 'unknown', process.pid);
  await expect(beginHookOperation(root, taskRoot, manifest, 'create', {}, async () => ({}))).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect((await readHookOperation(root, alive.id)).status).toBe('unknown');
  const old = await interrupted();
  await saveRun(root, { id: newHookId(), status: 'prepared', operationId: newHookId() } as HookRun);
  expect(await beginHookOperation(root, taskRoot, manifest, 'create', {}, async () => ({ ok: true }))).toEqual({ ok: true });
  expect((await readHookOperation(root, old.id)).status).toBe('abandoned');
});

async function taskRun(status: string, taskId = manifest.task.id, cwd = 'snapshot') {
  const id = newHookId(), now = new Date().toISOString();
  const run = { id, taskId, status, createdAt: now, heartbeatAt: now, pid: process.pid, hook: { timeout_ms: 1000, cwd },
    context: { execution: { cwd: cwd === 'repo' ? taskRoot : path.join(hookStore(root), 'artifacts', id) } } } as HookRun;
  await saveRun(root, run); return run;
}

it.each(['empty', 'succeeded', 'failed', 'timed-out', 'disabled', 'abandoned', 'handed-off'])('recovers an explicitly requested teardown lock with %s task runs', async (status) => {
  if (status !== 'empty') await taskRun(status);
  const { owner } = await deadLock(manifest.task.id);
  const release = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true });
  const locks = await listHookLocks(root); expect(locks).toHaveLength(1);
  expect(locks[0]).toMatchObject({ taskId: manifest.task.id, pid: process.pid }); expect(locks[0].id).not.toBe(owner.id);
  const evidence = JSON.parse(await fs.readFile(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'), 'utf8'));
  expect(evidence.owner).toEqual(owner); expect(evidence.note).toMatch(/teardown.*no unfinished Hook runs/i);
  await release(); expect(await listHookLocks(root)).toEqual([]);
});

it.each(['prepared', 'queued', 'running', 'unknown', 'future-state'])('does not recover teardown with a %s snapshot run', async (status) => {
  await taskRun('succeeded'); const run = await taskRun(status);
  const { target, owner } = await deadLock(manifest.task.id);
  await expect(acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true })).rejects.toMatchObject({ code: 'BLOCKING_STATE',
    message: 'Workspace Hook execution or teardown is locked.', hint: expect.stringContaining(`inspect \`betty hooks status ${run.id} --json\`, wait for each run or resolve it, then run this command again. Or inspect the workspace and run \`betty hooks unlock --task-id ${manifest.task.id} --lock-id ${owner.id} --note <text> --execute --json\``),
    details: { owner, taskId: manifest.task.id, recovery: { declined: true, runIds: [run.id] }, subcode: 'lock-held', retryable: ['queued', 'running'].includes(status) } });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
  await expect(fs.stat(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([[['queued', 'running'], true], [['running', 'prepared'], false], [['queued', 'unknown'], false]] as const)('says whether a retry gets past a dead teardown lock that %j runs keep', async (statuses, retryable) => {
  const runs: HookRun[] = [];
  for (const status of statuses) runs.push(await taskRun(status));
  const { owner } = await deadLock(manifest.task.id);
  const acquire = () => acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true });
  const error = await acquire().then(() => { throw new Error('Expected a rejection'); }, (rejected) => rejected);
  expect(error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: 'Workspace Hook execution or teardown is locked.', details: { owner, subcode: 'lock-held', retryable } });
  expect([...error.details.recovery.runIds].sort()).toEqual(runs.map((run) => run.id).sort());
  // The workers end their runs; nothing else happens before the retry.
  for (const run of runs) if (run.status === 'queued' || run.status === 'running') await saveRun(root, { ...run, status: 'succeeded' });
  if (retryable) await (await acquire())();
  else await expect(acquire()).rejects.toMatchObject({ details: { subcode: 'lock-held', retryable: false } });
});

it.each([
  ['a live process', process.pid, 0, true],
  ['a process that exited', 2147483647, 0, false],
  ['a process whose PID was reused since', process.pid, 6 * 60 * 1000, false]
] as const)('says whether a retry gets past the recovery claim of %s', async (_label, pid, ageMs, retryable) => {
  const { target, owner } = await deadLock();
  await fs.writeFile(claimOf(target, owner.id), JSON.stringify({ id: newHookId(), taskId: owner.taskId, runId: null, pid, createdAt: new Date(Date.now() - ageMs).toISOString() }));
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({
    code: 'BLOCKING_STATE', message: 'Workspace Hook execution or teardown is locked.', details: { owner, subcode: 'lock-held', retryable }
  });
});

it('ignores unfinished runs belonging to another task during explicit teardown recovery', async () => {
  await taskRun('running', 'another-task', 'repo'); await taskRun('prepared', 'another-task');
  await deadLock(manifest.task.id);
  const release = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true });
  await release();
});

it('keeps run-specific and live-owner locks protected even with explicit teardown recovery', async () => {
  await taskRun('prepared');
  await deadLock(manifest.task.id, 'run-id');
  const refused = (runId: string | null) => acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, runId, { recoverTeardown: true }).then(() => { throw new Error('Expected a rejection'); }, (rejected) => rejected);
  // No recovery is attempted for these, so none is reported as declined even with an unfinished run.
  const runLock = await refused('run-id');
  expect(runLock).toMatchObject({ code: 'BLOCKING_STATE', hint: expect.stringContaining('Wait for the owner') }); expect(runLock.details).not.toHaveProperty('recovery');
  const release = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot);
  const live = await refused(null);
  expect(live).toMatchObject({ code: 'BLOCKING_STATE', hint: expect.stringContaining('Wait for the owner') }); expect(live.details).not.toHaveProperty('recovery');
  await release();
});

it('rechecks task runs after claiming a dead teardown owner and blocks a newly prepared snapshot run', async () => {
  const { target, owner } = await deadLock(manifest.task.id), link = fs.link.bind(fs);
  let prepared: HookRun | undefined;
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    await link(...args);
    if (String(args[1]).includes('.reap-')) prepared = await taskRun('prepared');
  });
  const error = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true }).then(() => { throw new Error('Expected a rejection'); }, (rejected) => rejected);
  expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { owner, recovery: { declined: true, runIds: [prepared!.id] } } });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
  await expect(fs.stat(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('retains the dead teardown lock if recovery evidence cannot be persisted', async () => {
  const { target, owner } = await deadLock(manifest.task.id), rename = fs.rename.bind(fs);
  vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
    if (String(args[1]).includes('/lock-resolutions/')) throw new Error('teardown evidence denied');
    return rename(...args);
  });
  await expect(acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true })).rejects.toThrow('teardown evidence denied');
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
});

it('allows only one concurrent teardown recovery to replace a dead owner', async () => {
  const { owner } = await deadLock(manifest.task.id);
  const results = await Promise.allSettled([1, 2].map(() => acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true })));
  expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((item) => item.status === 'rejected')).toHaveLength(1);
  const locks = await listHookLocks(root); expect(locks).toHaveLength(1); expect(locks[0].id).not.toBe(owner.id);
  for (const result of results) if (result.status === 'fulfilled') await result.value();
});

const claimOf = (target: string, ownerId: string) => target + '.reap-' + crypto.createHash('sha256').update(ownerId).digest('hex');
const evidenceOf = (ownerId: string) => path.join(hookStore(root), 'lock-resolutions', ownerId + '.json');

it('keeps automatic recovery out while hooks unlock removes the dead owner', async () => {
  const { owner } = await deadLock(), rename = fs.rename.bind(fs);
  let reaper: Promise<unknown> | undefined;
  vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
    if (!reaper && String(args[1]) === evidenceOf(owner.id)) { reaper = acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot); await reaper.catch(() => undefined); }
    return rename(...args);
  });
  expect(await unlockHookWorkspace(root, 'operation:fixture', owner.id, 'owner stopped', true)).toMatchObject({ removed: true });
  await expect(reaper).rejects.toMatchObject({ code: 'BLOCKING_STATE' });
  expect(await listHookLocks(root)).toEqual([]);
  expect(JSON.parse(await fs.readFile(evidenceOf(owner.id), 'utf8'))).toMatchObject({ note: 'owner stopped', removed: true });
  expect((await fs.readdir(path.join(hookStore(root), 'workspace-locks'))).filter((name) => name.includes('.reap-'))).toEqual([]);
});

it.each(['replaced', 'removed'] as const)('hooks unlock keeps a lock that automatic recovery %s after the query', async (change) => {
  const { target, owner } = await deadLock(), link = fs.link.bind(fs);
  let release: (() => Promise<void>) | undefined, once = false;
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    if (!once && String(args[1]) === claimOf(target, owner.id)) {
      once = true;
      if (change === 'replaced') release = await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot);
      else await fs.unlink(target);
    }
    return link(...args);
  });
  await expect(unlockHookWorkspace(root, 'operation:fixture', owner.id, 'owner stopped', true)).rejects.toMatchObject({
    code: 'BLOCKING_STATE', message: expect.stringContaining('does not match'),
    details: { owner: change === 'replaced' ? expect.objectContaining({ pid: process.pid }) : null }
  });
  expect((await listHookLocks(root)).map((lock) => lock.pid)).toEqual(change === 'replaced' ? [process.pid] : []);
  if (change === 'replaced') expect(JSON.parse(await fs.readFile(evidenceOf(owner.id), 'utf8')).note).toMatch(/auto/i);
  else await expect(fs.stat(evidenceOf(owner.id))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.stat(claimOf(target, owner.id))).rejects.toMatchObject({ code: 'ENOENT' });
  if (release) await release();
});

it.each(['live', 'dead', 'reused', 'vanished', 'retaken'] as const)('hooks unlock handles a %s recovery claim on the same owner', async (claim) => {
  const { target, owner } = await deadLock(), file = claimOf(target, owner.id);
  // reused: a crashed recovery's PID now belongs to a live process, but the claim is older than any recovery takes.
  const record = (pid: number, createdAt = new Date()) => JSON.stringify({ id: newHookId(), taskId: owner.taskId, runId: null, pid, createdAt: createdAt.toISOString() });
  if (claim === 'live') await fs.writeFile(file, record(process.pid));
  if (claim === 'reused') await fs.writeFile(file, record(process.pid, new Date(Date.now() - 6 * 60 * 1000)));
  if (claim === 'dead' || claim === 'retaken') await fs.writeFile(file, record(2147483647));
  if (claim === 'vanished') vi.spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 'EEXIST' }));
  if (claim === 'retaken') {
    // Another unlock takes the dead claim over between this one's read and its rename, which then moves the new claim.
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (...args) => { if (String(args[0]) === file) await fs.writeFile(file, record(process.pid)); return rename(...args); });
  }
  const unlock = unlockHookWorkspace(root, 'operation:fixture', owner.id, 'owner stopped', true);
  if (claim === 'live' || claim === 'retaken') {
    await expect(unlock).rejects.toMatchObject({ code: 'BLOCKING_STATE', message: expect.stringContaining('in progress'), hint: expect.stringContaining('five minutes'), details: { owner, taskId: owner.taskId, claim: file } });
    expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).pid).toBe(process.pid);
  } else {
    await expect(unlock).resolves.toMatchObject({ removed: true });
    expect(await listHookLocks(root)).toEqual([]);
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  }
  expect((await fs.readdir(path.dirname(file))).filter((name) => name.includes('.stale-'))).toEqual([]);
  expect(await fs.readdir(path.join(hookStore(root), 'lock-claims'))).toEqual([]);
});

it('keeps the lock and the stale claim when hooks unlock cannot move the claim aside', async () => {
  const { target, owner } = await deadLock(), file = claimOf(target, owner.id);
  await fs.writeFile(file, JSON.stringify({ id: newHookId(), taskId: owner.taskId, runId: null, pid: 2147483647, createdAt: new Date().toISOString() }));
  const rename = fs.rename.bind(fs);
  vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
    if (String(args[0]) === file) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return rename(...args);
  });
  await expect(unlockHookWorkspace(root, 'operation:fixture', owner.id, 'owner stopped', true)).rejects.toMatchObject({ code: 'EACCES' });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
  expect(JSON.parse(await fs.readFile(file, 'utf8')).pid).toBe(2147483647);
  expect(await fs.readdir(path.join(hookStore(root), 'lock-claims'))).toEqual([]);
});

it('reports no owner when the holder releases the lock while a contender reads it', async () => {
  vi.spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 'EEXIST' }));
  await expect(acquireHookWorkspaceLock(root, manifest.task.id, taskRoot)).rejects.toMatchObject({
    code: 'BLOCKING_STATE', message: expect.stringContaining('released'), hint: expect.stringContaining('again'), details: { owner: null, taskId: manifest.task.id, subcode: 'lock-held', retryable: true }
  });
  const release = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot);
  await expect(acquireHookWorkspaceLock(root, manifest.task.id, taskRoot)).rejects.toMatchObject({ message: expect.stringContaining('is locked'), details: { owner: expect.objectContaining({ pid: process.pid }), subcode: 'lock-held', retryable: true } });
  await release();
});

it.each([['a live process', process.pid], ['a process that exited at once', 2147483647]] as const)('names a recovered lock that %s took first, which the next command gets', async (_label, pid) => {
  const { target, owner } = await deadLock(), link = fs.link.bind(fs);
  let attempts = 0;
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    if (String(args[1]) === target && ++attempts === 2) await fs.writeFile(target, JSON.stringify({ ...owner, id: newHookId(), pid }));
    return link(...args);
  });
  const error = await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot).then(() => { throw new Error('Expected a rejection'); }, (rejected) => rejected);
  expect(error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: 'Another process acquired the recovered Hook lock.' });
  expect(error.details).toEqual({ taskId: 'operation:fixture', subcode: 'lock-held', retryable: true });
});

it.each([['a live', process.pid, true], ['an interrupted', 2147483647, false]] as const)('refuses a workspace that %s operation owns, and says whether waiting helps', async (_label, pid, retryable) => {
  const operation = await interrupted({}, 'running', pid);
  await expect(assertHookOperationAvailable(root, 'fixture')).rejects.toMatchObject({
    code: 'BLOCKING_STATE', exitCode: 2, message: 'A lifecycle operation still owns this workspace.',
    details: { operationId: operation.id, status: retryable ? 'running' : 'unknown', subcode: 'lock-held', retryable }
  });
});

it('fails closed on a lock file that cannot be read', async () => {
  await fs.mkdir(path.join(hookStore(root), 'workspace-locks', 'unreadable.json'), { recursive: true });
  await expect(listHookLocks(root)).rejects.toMatchObject({ code: 'EISDIR' });
});

it.each([
  [['running', 'unknown'], ['wait', 'resolve'], false],
  [['queued', 'running'], ['wait'], true],
  [['queued'], ['wait'], true],
  [['prepared'], ['resolve'], false]
] as const)('names every live repo-cwd run, its state and the next command when %j runs block reclamation', async (statuses, commands, retryable) => {
  const runs: HookRun[] = [];
  for (const status of statuses) {
    const run = { ...await taskRun(status, manifest.task.id, 'repo'), hookId: `install-${status}`, repo: { name: 'one' }, pid: status === 'queued' ? null : process.pid } as HookRun;
    await saveRun(root, run); runs.push(run);
  }
  await taskRun('running');
  runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const error = await assertNoLiveRepoHooks(root, manifest.task.id).then(() => { throw new Error('Expected a rejection'); }, (rejected) => rejected);
  expect(error).toMatchObject({ code: 'BLOCKING_STATE', message: 'Repo-cwd Hooks may still be using this workspace.', details: {
    runIds: runs.map((run) => run.id),
    runs: runs.map((run) => ({ id: run.id, hookId: run.hookId, repo: 'one', status: run.status, pid: run.pid, createdAt: run.createdAt, heartbeatAt: run.heartbeatAt })),
    subcode: 'hook-running', retryable
  } });
  expect(error.hint.includes('hooks wait')).toBe((commands as readonly string[]).includes('wait'));
  expect(error.hint.includes('hooks resolve')).toBe((commands as readonly string[]).includes('resolve'));
  for (const run of runs) expect(error.hint).toContain(run.id);
  await expect(assertNoLiveRepoHooks(root, manifest.task.id, ['another-repo'])).resolves.toBeUndefined();
});

it.each(['succeeded', 'failed', 'abandoned', 'running', 'unknown', 'missing', 'malformed', 'unreadable'] as const)('recovers teardown past a never-dispatched prepared run only when its operation ended: %s', async (status) => {
  const now = new Date().toISOString(), operationId = newHookId(), record = path.join(hookStore(root), 'operations', operationId + '.json');
  if (status === 'malformed') {
    await fs.mkdir(path.dirname(record), { recursive: true });
    await fs.writeFile(record, '{broken');
  } else if (status === 'unreadable') {
    await fs.mkdir(record, { recursive: true });
  } else if (status !== 'missing') {
    await saveHookOperation(root, { schemaVersion: 1, id: operationId, kind: 'destroy', taskRoot, manifest, input: {}, status: status === 'unknown' ? 'running' : status,
      phase: 'after', events: {}, result: null, failure: null, pid: status === 'running' ? process.pid : 2147483647, createdAt: now, updatedAt: now });
  }
  const run: HookRun = { ...await taskRun('prepared'), operationId };
  await saveRun(root, run);
  const { target, owner } = await deadLock(manifest.task.id);
  const acquire = acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true });
  if (status === 'succeeded' || status === 'failed' || status === 'abandoned') {
    await (await acquire)();
    expect(JSON.parse(await fs.readFile(evidenceOf(owner.id), 'utf8')).note).toMatch(/teardown/i);
    return;
  }
  // An operation record that cannot be read keeps the run unfinished: the ordinary declined-recovery error, not a parse error.
  await expect(acquire).rejects.toMatchObject({ code: 'BLOCKING_STATE', message: 'Workspace Hook execution or teardown is locked.',
    details: { owner, recovery: { declined: true, runIds: [run.id] } } });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
});

it("lets a crashed reaper's claim stop automatic recovery until hooks unlock takes it over", async () => {
  const { target, owner } = await deadLock(), claim = claimOf(target, owner.id);
  await fs.writeFile(claim, JSON.stringify({ id: newHookId(), taskId: owner.taskId, runId: null, pid: 2147483647, createdAt: new Date().toISOString() }));
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({
    code: 'BLOCKING_STATE', message: 'Workspace Hook execution or teardown is locked.', details: { owner, taskId: owner.taskId, subcode: 'lock-held', retryable: false }
  });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
  await expect(fs.stat(evidenceOf(owner.id))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await unlockHookWorkspace(root, 'operation:fixture', owner.id, 'reaper and owner exited', true)).toMatchObject({ removed: true, owner });
  await expect(fs.stat(claim)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readdir(path.join(hookStore(root), 'lock-claims'))).toEqual([]);
  await (await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot))();
  expect(await listHookLocks(root)).toEqual([]);
});

it('keeps the lock and releases its claim when hooks unlock cannot save its evidence', async () => {
  const { target, owner } = await deadLock(), rename = fs.rename.bind(fs);
  const denied = vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
    if (String(args[1]) === evidenceOf(owner.id)) throw new Error('unlock evidence denied');
    return rename(...args);
  });
  await expect(unlockHookWorkspace(root, 'operation:fixture', owner.id, 'owner stopped', true)).rejects.toThrow('unlock evidence denied');
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
  await expect(fs.stat(claimOf(target, owner.id))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readdir(path.join(hookStore(root), 'lock-claims'))).toEqual([]);
  denied.mockRestore();
  // No claim is left behind, so automatic recovery of the same owner still works.
  await (await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot))();
  expect(JSON.parse(await fs.readFile(evidenceOf(owner.id), 'utf8')).note).toMatch(/auto/i);
});

it.each([['operation:fixture', {}], ['recovery-task', { recoverTeardown: true }]] as const)('reports no owner when the %s lock is released before a recovering contender reads it', async (taskId, options) => {
  vi.spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 'EEXIST' }));
  await expect(acquireHookWorkspaceLock(root, taskId, taskRoot, null, options)).rejects.toMatchObject({
    code: 'BLOCKING_STATE', message: 'Workspace Hook lock was released while this command checked it.', hint: 'Run the command again.', details: { owner: null, taskId, subcode: 'lock-held', retryable: true }
  });
  expect(await listHookLocks(root)).toEqual([]);
  expect(await fs.readdir(path.join(hookStore(root), 'lock-claims'))).toEqual([]);
  await (await acquireHookWorkspaceLock(root, taskId, taskRoot, null, options))();
});

it('refuses teardown recovery while any prepared run belongs to an unfinished operation, also after one of an ended operation', async () => {
  const at = Date.now(), operation = async (status: HookOperation['status'], pid: number) => {
    const id = newHookId(), now = new Date().toISOString();
    await saveHookOperation(root, { schemaVersion: 1, id, kind: 'destroy', taskRoot, manifest, input: {}, status, phase: 'after', events: {},
      result: null, failure: null, pid, createdAt: now, updatedAt: now });
    return id;
  };
  const ended = await operation('succeeded', 2147483647), live = await operation('running', process.pid);
  // The run of the ended operation sorts first, so the check must go on past it.
  await saveRun(root, { ...await taskRun('prepared'), operationId: ended, createdAt: new Date(at - 2000).toISOString() });
  const blocking: HookRun = { ...await taskRun('prepared'), operationId: live, createdAt: new Date(at - 1000).toISOString() };
  await saveRun(root, blocking);
  const { target, owner } = await deadLock(manifest.task.id);
  const acquire = () => acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true });
  // Only the run of the live operation is reported as keeping the lock.
  await expect(acquire()).rejects.toMatchObject({ code: 'BLOCKING_STATE', details: { owner, recovery: { declined: true, runIds: [blocking.id] } } });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(owner);
  await expect(fs.stat(evidenceOf(owner.id))).rejects.toMatchObject({ code: 'ENOENT' });
  await saveHookOperation(root, { ...await readHookOperation(root, live), status: 'failed' });
  await (await acquire())();
  expect(JSON.parse(await fs.readFile(evidenceOf(owner.id), 'utf8')).note).toMatch(/teardown/i);
});

it('lists a repo-cwd run whose supervisor exited as unknown and points at hooks resolve rather than hooks wait', async () => {
  const run = { ...await taskRun('running', manifest.task.id, 'repo'), hookId: 'install-deps', repo: { name: 'one' }, pid: 2147483647 } as HookRun;
  await saveRun(root, run);
  const error = await assertNoLiveRepoHooks(root, manifest.task.id).then(() => { throw new Error('Expected a rejection'); }, (rejected) => rejected);
  expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { runIds: [run.id],
    runs: [{ id: run.id, hookId: 'install-deps', repo: 'one', status: 'unknown', pid: 2147483647, createdAt: run.createdAt, heartbeatAt: run.heartbeatAt }] } });
  expect(error.hint).toContain(`Inspect \`betty hooks status ${run.id} --json\``);
  expect(error.hint).toContain(`record that for each run with \`betty hooks resolve ${run.id} --note <evidence> --execute --json\``);
  expect(error.hint).not.toContain('hooks wait');
});

it.each([['before', 2], ['after', 3]] as const)('names unfinished runs only for the dead owner it declined to recover, not for a lock another process took %s the recovery claim', async (when, read) => {
  if (when === 'before') await taskRun('running');
  const { target, owner } = await deadLock(manifest.task.id), link = fs.link.bind(fs), readFile = fs.readFile.bind(fs);
  if (when === 'after') vi.spyOn(fs, 'link').mockImplementation(async (...args) => { await link(...args); if (String(args[1]).includes('.reap-')) await taskRun('running'); });
  // Between the declined recovery and the error, the runs finish, another process removes the dead owner's lock and a live owner takes it.
  const live = { ...owner, id: newHookId(), pid: process.pid };
  let reads = 0;
  vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
    if (String(args[0]) === target && ++reads === read) await fs.writeFile(target, JSON.stringify(live));
    return readFile(...args);
  });
  const error = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true }).then(() => { throw new Error('Expected a rejection'); }, (rejected) => rejected);
  expect(error).toMatchObject({ code: 'BLOCKING_STATE', message: 'Workspace Hook execution or teardown is locked.', hint: expect.stringContaining('Wait for the owner'), details: { owner: live, taskId: manifest.task.id } });
  expect(error.details).not.toHaveProperty('recovery');
  expect(JSON.parse(await readFile(target, 'utf8'))).toEqual(live);
});

it.each(['held', 'released', 'evidence'] as const)('removes no lock and no claim of another after hooks unlock took over a suspended reaper\'s claim (%s)', async (when) => {
  const { target, owner } = await deadLock(), claim = claimOf(target, owner.id), link = fs.link.bind(fs), rename = fs.rename.bind(fs);
  const live = { ...owner, id: newHookId(), pid: process.pid };
  const unlocker = JSON.stringify({ id: newHookId(), taskId: owner.taskId, runId: null, pid: process.pid, createdAt: new Date().toISOString() });
  // The reaper stopped for more than five minutes, so hooks unlock took its claim over. held: unlock still holds it. released and
  // evidence (while the reaper saved its evidence): unlock removed the dead owner's lock and its claim, and a live owner took the lock.
  const takeOver = async () => {
    await fs.unlink(claim);
    if (when === 'held') await fs.writeFile(claim, unlocker);
    else await fs.writeFile(target, JSON.stringify(live));
  };
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => { await link(...args); if (when !== 'evidence' && String(args[1]) === claim) await takeOver(); });
  vi.spyOn(fs, 'rename').mockImplementation(async (...args) => { if (when === 'evidence' && String(args[1]) === evidenceOf(owner.id)) await takeOver(); return rename(...args); });
  const kept = when === 'held' ? owner : live;
  await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({ code: 'BLOCKING_STATE',
    message: 'Workspace Hook execution or teardown is locked.', hint: expect.stringContaining('Wait for the owner'), details: { owner: kept, subcode: 'lock-held', retryable: true } });
  expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual(kept);
  if (when === 'held') {
    expect(await fs.readFile(claim, 'utf8')).toBe(unlocker);
    await expect(fs.stat(evidenceOf(owner.id))).rejects.toMatchObject({ code: 'ENOENT' });
  } else await expect(fs.stat(claim)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readdir(path.join(hookStore(root), 'lock-claims'))).toEqual([]);
});

it('keeps the recovered lock when hooks unlock removes the reaper\'s claim between its last check and its removal', async () => {
  const { target, owner } = await deadLock(), claim = claimOf(target, owner.id), readFile = fs.readFile.bind(fs);
  // The reaper removed the dead owner's lock and stopped as it checked its claim one last time; hooks unlock then took the
  // claim over, found the lock gone and removed the claim again. The reaper must not fail on the claim it no longer finds.
  vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
    const content = await readFile(...args);
    if (String(args[0]) === claim && await fs.stat(target).then(() => false, () => true)) await fs.unlink(claim);
    return content;
  });
  const release = await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot);
  expect(JSON.parse(await readFile(target, 'utf8'))).toMatchObject({ taskId: 'operation:fixture', pid: process.pid });
  expect(JSON.parse(await readFile(evidenceOf(owner.id), 'utf8'))).toMatchObject({ lockId: owner.id, removed: true });
  await expect(fs.stat(claim)).rejects.toMatchObject({ code: 'ENOENT' });
  await release();
  expect(await fs.readdir(path.join(hookStore(root), 'lock-claims'))).toEqual([]);
});

// A process that has the PID of a record now, but is not the one that wrote it. Linux only: elsewhere the PID alone counts.
describe.runIf(process.platform === 'linux')('a PID that another process has got since', () => {
  const own = (): ProcessIdentity => processIdentity(process.pid)!;
  const reused = (): ProcessIdentity => ({ ...own(), startTicks: '1' });

  // A lock that this live process holds, with another identity in its record.
  async function lockOf(identity: ProcessIdentity | undefined, taskId = 'operation:fixture') {
    const { target, owner } = await deadLock(taskId);
    const record = { ...owner, pid: process.pid, processIdentity: identity };
    await fs.writeFile(target, JSON.stringify(record));
    return record;
  }

  it('does not keep an operation lock: the next command recovers it', async () => {
    const owner = await lockOf(reused());
    const release = await acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot);
    expect((await listHookLocks(root)).map((lock) => [lock.id === owner.id, lock.processIdentity])).toEqual([[false, own()]]);
    const evidence = JSON.parse(await fs.readFile(path.join(hookStore(root), 'lock-resolutions', owner.id + '.json'), 'utf8'));
    expect(evidence.owner).toEqual(owner);
    await release();
  });

  it('does not keep a workspace lock from a teardown or from hooks unlock, and a plain acquisition says that waiting does not help', async () => {
    await lockOf(reused(), 'recovery-task');
    await expect(acquireHookWorkspaceLock(root, 'recovery-task', taskRoot)).rejects.toMatchObject({ code: 'BLOCKING_STATE', details: { subcode: 'lock-held', retryable: false } });
    await (await acquireHookWorkspaceLock(root, 'recovery-task', taskRoot, null, { recoverTeardown: true }))();
    const { id } = await lockOf(reused(), 'recovery-task');
    expect(await unlockHookWorkspace(root, 'recovery-task', id, 'the owner is gone', true)).toMatchObject({ removed: true });
    expect(await listHookLocks(root)).toEqual([]);
  });

  it.each<[string, () => ProcessIdentity | undefined]>([['the same process', own], ['another host', () => ({ ...reused(), host: 'other-host' })], ['another PID namespace', () => ({ ...reused(), pidNamespace: 'pid:[1]' })],
    ['an earlier version', () => undefined]])('keeps the lock of a live PID recorded by %s', async (_, identity) => {
    const { id } = await lockOf(identity());
    await expect(acquireHookWorkspaceLock(root, 'operation:fixture', taskRoot)).rejects.toMatchObject({ code: 'BLOCKING_STATE', details: { subcode: 'lock-held', retryable: true } });
    await expect(unlockHookWorkspace(root, 'operation:fixture', id, 'look', true)).rejects.toThrow('owner is still alive');
    expect((await listHookLocks(root))[0]!.id).toBe(id);
  });

  it('makes a running operation unknown, and one without Hook runs is abandoned by the next command', async () => {
    const old = await interrupted({}, 'running', process.pid);
    expect((await readHookOperation(root, old.id)).status).toBe('running');
    await saveHookOperation(root, { ...old, processIdentity: reused() });
    expect((await readHookOperation(root, old.id)).status).toBe('unknown');
    expect(await beginHookOperation(root, taskRoot, manifest, 'create', {}, async () => ({ done: true }))).toEqual({ done: true });
    expect((await readHookOperation(root, old.id)).status).toBe('abandoned');
  });

  it('makes a running Hook run unknown', async () => {
    const run = { id: newHookId(), taskId: 'recovery-task', status: 'running', pid: process.pid, processIdentity: own(), hook: { timeout_ms: 1000 }, createdAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() } as HookRun;
    await saveRun(root, run);
    expect((await readRun(root, run.id)).status).toBe('running');
    await saveRun(root, { ...run, processIdentity: reused() });
    const read = await readRun(root, run.id);
    expect(read).toMatchObject({ status: 'unknown', error: expect.stringMatching(/^Supervisor disappeared .* is required\.$/) });
    expect(await listHookRuns(root)).toEqual([read]);
  });

  it('is not called the Hook of an unknown run, and what cannot be told is said with care', async () => {
    // The Hook has a process group with a process of its own in it.
    const hook = spawn('/bin/sh', ['-c', 'sleep 60 & echo up; read line'], { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let left = true;
    try {
      await new Promise((resolve) => hook.stdout.once('data', resolve));
      const hookPid = hook.pid!, hookProcessIdentity = processIdentity(hookPid)!;
      const careful = ` Something of the Hook may still run: there is a process group ${hookPid}, which was its own. Check what is in it before you stop it.`;
      expect(remainingHookProcesses({ hookPid, hookProcessIdentity })).toBe(` The Hook still runs: its PID, which is also its process group, is ${hookPid}.`);
      expect(remainingHookProcesses({ hookPid })).toBe(careful);
      expect(remainingHookProcesses({ hookPid, hookProcessIdentity: { ...hookProcessIdentity, startTicks: '1' } })).toBe('');
      expect(remainingHookProcesses({ hookPid, hookProcessIdentity: { ...hookProcessIdentity, host: 'other-host' } })).toBe('');
      expect(remainingHookProcesses({})).toBe('');
      // The shell ends, and its sleep goes on.
      const ended = new Promise((resolve) => hook.once('exit', resolve));
      hook.stdin.end('\n');
      await ended;
      expect(remainingHookProcesses({ hookPid, hookProcessIdentity })).toBe(careful);
      process.kill(-hookPid, 'SIGKILL');
      await vi.waitFor(() => expect(remainingHookProcesses({ hookPid, hookProcessIdentity })).toBe(''), { timeout: externalTimeout(20_000) });
      left = false;
    } finally { if (left) { try { process.kill(-hook.pid!, 'SIGKILL'); } catch { /* the group is gone */ } } }
  });
});
