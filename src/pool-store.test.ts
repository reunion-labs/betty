import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STALE_RECOVERY_CLAIM_MS } from './hooks-lock.js';
import { git } from './shell.js';
import { lockedWorktrees } from './worktree.js';
import {
  POOL_CLAIM_STALE_MS,
  POOL_LOCK_STALE_MS,
  acquirePoolLock,
  applyPoolCleanup,
  claimReady,
  discardClaim,
  discardTree,
  emptyPoolState,
  isStaleClaim,
  listPool,
  newEntryId,
  planPoolCleanup,
  poolClaimLocks,
  poolLockLive,
  poolLockReason,
  poolPaths,
  publishEntry,
  purgePool,
  readPoolLockOwner,
  readPoolState,
  releaseClaim,
  unlockAbandonedClaims,
  writePoolState,
  type PoolClaimLock,
  type PoolEntryMeta,
  type PoolPaths
} from './pool-store.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeTempDir } from './testing/index.js';

const COMMIT = 'a'.repeat(40);
let base = '';
let paths: PoolPaths;

function meta(id: string, overrides: Partial<PoolEntryMeta> = {}): PoolEntryMeta {
  return {
    schemaVersion: 1,
    id,
    commit: COMMIT,
    baseRef: 'main',
    builtAt: '2026-10-31T00:00:00.000Z',
    advancedAt: null,
    trackedFiles: 10,
    bytes: 100,
    ...overrides
  };
}

// The pid of a process that has exited.
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '0']).pid;
}

async function makeWorktreeDir(id: string): Promise<string> {
  const dir = path.join(paths.worktrees, id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'file.txt'), 'x\n');
  return dir;
}

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(() => true, () => false);
}

async function waitUntilGone(file: string): Promise<void> {
  await vi.waitFor(async () => expect(await exists(file)).toBe(false), { timeout: externalTimeout(10_000) });
}

beforeEach(async () => {
  base = await makeTempDir('betty-pool-store-');
  paths = poolPaths(base, 'alpha');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(base, { recursive: true, force: true });
});

describe('layout and listing', () => {
  it('keeps one repo under cache/pool/<repo> and makes ids of 8 hex digits', () => {
    expect(paths.dir).toBe(path.join(base, 'cache', 'pool', 'alpha'));
    expect(paths.worktrees).toBe(path.join(paths.dir, 'worktrees'));
    expect(paths.lock).toBe(path.join(paths.dir, 'fill.lock'));
    expect(newEntryId()).toMatch(/^[0-9a-f]{8}$/);
    expect(newEntryId()).not.toBe(newEntryId());
  });

  it('lists nothing for a pool that does not exist yet', async () => {
    expect(await listPool(paths)).toEqual({ ready: [], corrupt: [], claimed: [], worktrees: [], trash: [] });
  });

  it('lists ready entries, unreadable entries, claims, worktrees and trash', async () => {
    await publishEntry(paths, meta('aaaa0001'));
    await publishEntry(paths, meta('aaaa0002', { advancedAt: '2026-10-31T01:00:00.000Z' }));
    await fs.writeFile(path.join(paths.ready, 'bbbb0001.json'), '{ not json');
    await fs.writeFile(path.join(paths.ready, 'bbbb0002.json'), JSON.stringify({ ...meta('bbbb0002'), schemaVersion: 2 }));
    await fs.writeFile(path.join(paths.ready, 'cccc0001.json'), JSON.stringify(meta('cccc0002')));
    await fs.writeFile(path.join(paths.ready, 'notes.txt'), 'ignored');
    await fs.mkdir(paths.claimed, { recursive: true });
    await fs.writeFile(path.join(paths.claimed, 'dddd0001.4242.1700000000000.json'), '{}');
    await fs.writeFile(path.join(paths.claimed, 'dddd0001.4242.json'), '{}');
    await fs.writeFile(path.join(paths.claimed, 'README'), '');
    await makeWorktreeDir('aaaa0002');
    await makeWorktreeDir('aaaa0001');
    await fs.mkdir(path.join(paths.trash, 'x.terminating-1-2'), { recursive: true });

    const listing = await listPool(paths);
    expect(listing.ready.map((entry) => entry.id)).toEqual(['aaaa0001', 'aaaa0002']);
    expect(listing.ready[1]).toMatchObject({
      meta: { advancedAt: '2026-10-31T01:00:00.000Z' },
      metaPath: path.join(paths.ready, 'aaaa0002.json'),
      worktree: path.join(paths.worktrees, 'aaaa0002')
    });
    expect(listing.corrupt.map((entry) => entry.id)).toEqual(['bbbb0001', 'bbbb0002', 'cccc0001']);
    expect(listing.claimed).toEqual([
      {
        id: 'dddd0001',
        pid: 4242,
        claimedAt: 1_700_000_000_000,
        claimPath: path.join(paths.claimed, 'dddd0001.4242.1700000000000.json'),
        worktree: path.join(paths.worktrees, 'dddd0001')
      }
    ]);
    expect(listing.worktrees).toEqual(['aaaa0001', 'aaaa0002']);
    expect(listing.trash).toEqual(['x.terminating-1-2']);
  });

  it('rethrows a listing error other than a missing directory', async () => {
    await fs.mkdir(paths.dir, { recursive: true });
    await fs.writeFile(paths.ready, 'a file where the ready directory belongs');
    await expect(listPool(paths)).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});

describe('claiming', () => {
  it('lets exactly one claim win and records its pid and time in the file name', async () => {
    await publishEntry(paths, meta('aaaa0001'));
    const claim = await claimReady(paths, 'aaaa0001', 1_700_000_000_123);
    expect(claim).toEqual({
      id: 'aaaa0001',
      pid: process.pid,
      claimedAt: 1_700_000_000_123,
      claimPath: path.join(paths.claimed, `aaaa0001.${process.pid}.1700000000123.json`),
      worktree: path.join(paths.worktrees, 'aaaa0001')
    });
    expect(await claimReady(paths, 'aaaa0001')).toBeNull();
    expect(await claimReady(paths, 'ffffffff')).toBeNull();
    expect((await listPool(paths)).ready).toEqual([]);
    expect((await listPool(paths)).claimed).toHaveLength(1);
  });

  it('does not hide a failure other than a lost race', async () => {
    await publishEntry(paths, meta('aaaa0001'));
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    await expect(claimReady(paths, 'aaaa0001')).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('puts a claim back as a ready entry with the new metadata', async () => {
    await publishEntry(paths, meta('aaaa0001'));
    const claim = await claimReady(paths, 'aaaa0001');
    const advanced = meta('aaaa0001', { commit: 'b'.repeat(40), advancedAt: '2026-10-31T02:00:00.000Z', bytes: 250 });
    await releaseClaim(paths, claim!, advanced);
    const listing = await listPool(paths);
    expect(listing.claimed).toEqual([]);
    expect(listing.ready.map((entry) => entry.meta)).toEqual([advanced]);
  });

  it('calls a claim stale when its process is gone or it is too old', () => {
    const claim = (pid: number, claimedAt: number) => ({ id: 'aaaa0001', pid, claimedAt, claimPath: '', worktree: '' });
    const now = 1_800_000_000_000;
    expect(isStaleClaim(claim(process.pid, now - 1000), now)).toBe(false);
    expect(isStaleClaim(claim(deadPid(), now - 1000), now)).toBe(true);
    expect(isStaleClaim(claim(process.pid, now - POOL_CLAIM_STALE_MS - 1), now)).toBe(true);
    expect(isStaleClaim(claim(process.pid, Date.now() - 1000))).toBe(false);
  });
});

describe('discarding', () => {
  it('does nothing for a worktree that is not there', async () => {
    await expect(discardTree(paths, path.join(base, 'no-mirror.git'), path.join(paths.worktrees, 'gone'), 'sync')).resolves.toBeUndefined();
    expect(await exists(paths.trash)).toBe(false);
  });

  it('renames the tree into the trash, unregisters it and deletes it', async () => {
    const mirror = path.join(base, 'mirror.git');
    const source = path.join(base, 'source');
    await fs.mkdir(source);
    git(['init', '-q', '-b', 'main'], source);
    await fs.writeFile(path.join(source, 'a.txt'), 'a\n');
    git(['add', '-A'], source);
    git(['-c', 'user.name=F', '-c', 'user.email=f@e.l', 'commit', '-q', '-m', 'init'], source);
    git(['clone', '-q', '--mirror', source, mirror]);
    const tree = path.join(paths.worktrees, 'aaaa0001');
    await fs.mkdir(paths.worktrees, { recursive: true });
    git(['--git-dir', mirror, 'worktree', 'add', '-q', '--detach', tree, 'main']);
    expect(git(['--git-dir', mirror, 'worktree', 'list']).stdout).toContain('aaaa0001');

    await discardTree(paths, mirror, tree, 'sync');
    expect(await exists(tree)).toBe(false);
    expect(await fs.readdir(paths.trash)).toEqual([]);
    expect(git(['--git-dir', mirror, 'worktree', 'list']).stdout).not.toContain('aaaa0001');
  });

  it('can leave the deletion to a background process', async () => {
    const tree = await makeWorktreeDir('aaaa0001');
    await discardTree(paths, path.join(base, 'no-mirror.git'), tree, 'background');
    expect(await exists(tree)).toBe(false);
    await vi.waitFor(async () => expect(await fs.readdir(paths.trash)).toEqual([]), { timeout: externalTimeout(10_000) });
  });

  it('discards a claim: the tree and the claim file', async () => {
    await publishEntry(paths, meta('aaaa0001'));
    const tree = await makeWorktreeDir('aaaa0001');
    const claim = await claimReady(paths, 'aaaa0001');
    await discardClaim(paths, path.join(base, 'no-mirror.git'), claim!, 'sync');
    expect(await exists(tree)).toBe(false);
    expect(await exists(claim!.claimPath)).toBe(false);
    // Claim files of entries without a tree are removed as well.
    await publishEntry(paths, meta('aaaa0002'));
    const treeless = await claimReady(paths, 'aaaa0002');
    await discardClaim(paths, path.join(base, 'no-mirror.git'), treeless!, 'sync');
    expect(await exists(treeless!.claimPath)).toBe(false);
  });

  it('purges every entry in every state', async () => {
    await publishEntry(paths, meta('aaaa0001'));
    await publishEntry(paths, meta('aaaa0002'));
    await makeWorktreeDir('aaaa0001');
    await makeWorktreeDir('aaaa0002');
    await makeWorktreeDir('aaaa0003');
    await claimReady(paths, 'aaaa0002');
    await purgePool(paths, path.join(base, 'no-mirror.git'));
    const listing = await listPool(paths);
    expect(listing.ready).toEqual([]);
    expect(listing.claimed).toEqual([]);
    expect(listing.worktrees).toEqual([]);
    await purgePool(poolPaths(base, 'never-had-a-pool'), path.join(base, 'no-mirror.git'));
    await Promise.all(listing.trash.map((name) => waitUntilGone(path.join(paths.trash, name))));
  });
});

describe('cleanup of leftovers', () => {
  it('plans each kind of leftover and leaves live work alone', async () => {
    const now = Date.now();
    // a claim whose process is gone, with its tree
    await publishEntry(paths, meta('aaaa0001'));
    await makeWorktreeDir('aaaa0001');
    await fs.mkdir(paths.claimed, { recursive: true });
    await fs.rename(path.join(paths.ready, 'aaaa0001.json'), path.join(paths.claimed, `aaaa0001.${deadPid()}.${now}.json`));
    // a claim of a live process
    await publishEntry(paths, meta('aaaa0002'));
    await makeWorktreeDir('aaaa0002');
    await claimReady(paths, 'aaaa0002');
    // a healthy entry
    await publishEntry(paths, meta('aaaa0003'));
    await makeWorktreeDir('aaaa0003');
    // a worktree nobody knows, one that is being built, and one whose builder died
    await makeWorktreeDir('bbbb0001');
    await makeWorktreeDir('bbbb0002');
    await makeWorktreeDir('bbbb0003');
    // an entry without a tree, and unreadable ones
    await publishEntry(paths, meta('cccc0001', { bytes: 777 }));
    await fs.writeFile(path.join(paths.ready, 'cccc0002.json'), 'garbage');
    await fs.mkdir(path.join(paths.trash, 'old.terminating-1-2'), { recursive: true });

    // the lock of a claimer that died on a task's checkout, and one of a live process on a pool tree
    const locks: PoolClaimLock[] = [
      { path: '/tasks/task-one/repos/alpha', repo: 'alpha', id: 'aaaa0001', pid: deadPid(), claimedAt: now },
      { path: path.join(paths.worktrees, 'aaaa0002'), repo: 'alpha', id: 'aaaa0002', pid: process.pid, claimedAt: now }
    ];

    const state = emptyPoolState();
    state.building = { id: 'bbbb0002', pid: process.pid, startedAt: new Date(now).toISOString() };
    const cleanup = planPoolCleanup(paths, await listPool(paths), state, locks, now);
    expect(cleanup.map(({ kind, id }) => `${kind} ${id}`).sort()).toEqual(
      [
        'stale-lock aaaa0001',
        'stale-claim aaaa0001',
        'orphan-worktree bbbb0001',
        'orphan-worktree bbbb0003',
        'orphan-entry cccc0001',
        'orphan-entry cccc0002',
        'trash old.terminating-1-2'
      ].sort()
    );
    // The locks go first: a locked worktree cannot be unregistered when its tree is discarded.
    expect(cleanup[0]).toEqual({ kind: 'stale-lock', id: 'aaaa0001', path: '/tasks/task-one/repos/alpha', bytes: 0, reason: 'claimer-gone' });
    expect(cleanup.find((item) => item.id === 'cccc0001')).toMatchObject({ bytes: 777, reason: 'worktree-missing' });
    expect(cleanup.find((item) => item.id === 'cccc0002')).toMatchObject({ bytes: 0, reason: 'unreadable' });

    // The builder of bbbb0002 is dead: its tree is a leftover too.
    state.building = { id: 'bbbb0002', pid: deadPid(), startedAt: new Date(now).toISOString() };
    expect(planPoolCleanup(paths, await listPool(paths), state, locks, now).map((item) => item.id)).toContain('bbbb0002');
  });

  it('applies the plan', async () => {
    const mirror = path.join(base, 'no-mirror.git');
    await publishEntry(paths, meta('aaaa0001'));
    await makeWorktreeDir('aaaa0001');
    await fs.mkdir(paths.claimed, { recursive: true });
    const stale = path.join(paths.claimed, `aaaa0001.${deadPid()}.${Date.now()}.json`);
    await fs.rename(path.join(paths.ready, 'aaaa0001.json'), stale);
    await makeWorktreeDir('bbbb0001');
    await publishEntry(paths, meta('cccc0001'));
    await fs.writeFile(path.join(paths.ready, 'cccc0002.json'), 'garbage');
    const trash = path.join(paths.trash, 'old.terminating-1-2');
    await fs.mkdir(trash, { recursive: true });

    await applyPoolCleanup(paths, mirror, planPoolCleanup(paths, await listPool(paths), emptyPoolState(), []), 'sync');
    const listing = await listPool(paths);
    expect(listing).toEqual({ ready: [], corrupt: [], claimed: [], worktrees: [], trash: [] });
    expect(await exists(stale)).toBe(false);
  });

  it('can leave the trash to the background', async () => {
    const trash = path.join(paths.trash, 'old.terminating-1-2');
    await fs.mkdir(trash, { recursive: true });
    await applyPoolCleanup(paths, path.join(base, 'no-mirror.git'), planPoolCleanup(paths, await listPool(paths), emptyPoolState(), []), 'background');
    await waitUntilGone(trash);
  });
});

// A mirror with one linked worktree under the pool of `alpha` for each id.
async function mirrorWithTrees(ids: string[]): Promise<{ mirror: string; trees: Record<string, string> }> {
  const mirror = path.join(base, 'mirror.git');
  const source = path.join(base, 'source');
  await fs.mkdir(source);
  git(['init', '-q', '-b', 'main'], source);
  await fs.writeFile(path.join(source, 'a.txt'), 'a\n');
  git(['add', '-A'], source);
  git(['-c', 'user.name=F', '-c', 'user.email=f@e.l', 'commit', '-q', '-m', 'init'], source);
  git(['clone', '-q', '--mirror', source, mirror]);
  await fs.mkdir(paths.worktrees, { recursive: true });
  const trees: Record<string, string> = {};
  for (const id of ids) {
    trees[id] = path.join(paths.worktrees, id);
    git(['--git-dir', mirror, 'worktree', 'add', '-q', '--detach', trees[id], 'main']);
  }
  return { mirror, trees };
}

function lockTree(mirror: string, tree: string, reason?: string): void {
  git(['--git-dir', mirror, 'worktree', 'lock', ...(reason === undefined ? [] : ['--reason', reason]), tree]);
}

describe('locks that a claim takes while it moves its worktree', () => {
  it('names the claim in the reason, and recognizes only such reasons', async () => {
    const claim = { id: 'aaaa0001', pid: 4242, claimedAt: 1_700_000_000_000 };
    expect(poolLockReason('alpha', claim)).toBe('betty pool alpha/aaaa0001 pid 4242 at 1700000000000');
    const { mirror, trees } = await mirrorWithTrees(['aaaa0001', 'bbbb0001', 'cccc0001', 'dddd0001', 'eeee0001', 'ffff0001']);
    lockTree(mirror, trees.aaaa0001, poolLockReason('alpha', claim));
    lockTree(mirror, trees.bbbb0001, 'on a portable drive');
    lockTree(mirror, trees.cccc0001, 'betty pool alpha/cccc0001 pid x at y');
    lockTree(mirror, trees.dddd0001, 'betty pool alpha/dddd0001 pid 7 at 8 and more');
    lockTree(mirror, trees.eeee0001);

    // Git lists the real path of the worktree (/private/var on macOS).
    expect(poolClaimLocks(mirror)).toEqual([{ path: await fs.realpath(trees.aaaa0001), repo: 'alpha', id: 'aaaa0001', pid: 4242, claimedAt: 1_700_000_000_000 }]);
    expect(poolClaimLocks(path.join(base, 'no-mirror.git'))).toEqual([]);
  });

  it('judges a lock by the process and the time in its reason, and unlocks only abandoned ones', async () => {
    const { mirror, trees } = await mirrorWithTrees(['aaaa0001', 'aaaa0002', 'aaaa0003', 'aaaa0004']);
    const now = Date.now();
    lockTree(mirror, trees.aaaa0001, poolLockReason('alpha', { id: 'aaaa0001', pid: deadPid(), claimedAt: now }));
    lockTree(mirror, trees.aaaa0002, poolLockReason('alpha', { id: 'aaaa0002', pid: process.pid, claimedAt: now }));
    // a pid that was recycled by a live process: too old to be the claimer
    lockTree(mirror, trees.aaaa0003, poolLockReason('alpha', { id: 'aaaa0003', pid: process.pid, claimedAt: now - POOL_CLAIM_STALE_MS - 1000 }));
    lockTree(mirror, trees.aaaa0004, 'held by a person');

    expect(unlockAbandonedClaims(mirror).map((lock) => lock.id).sort()).toEqual(['aaaa0001', 'aaaa0003']);
    expect(lockedWorktrees(mirror).map((lock) => lock.reason).sort()).toEqual(['held by a person', poolLockReason('alpha', { id: 'aaaa0002', pid: process.pid, claimedAt: now })].sort());
    expect(unlockAbandonedClaims(mirror)).toEqual([]);
    // the same claim, judged an hour later
    expect(unlockAbandonedClaims(mirror, now + POOL_CLAIM_STALE_MS + 60_000).map((lock) => lock.id)).toEqual(['aaaa0002']);
    expect(lockedWorktrees(mirror).map((lock) => lock.reason)).toEqual(['held by a person']);
  });

  it('unlocks what a dead claimer left, keeps the checkout of a task and discards the pool tree with its claim', async () => {
    const { mirror, trees } = await mirrorWithTrees(['aaaa0001', 'cccc0001']);
    // aaaa0001: the claimer died before the move, so the tree is still in the pool, with its claim file.
    // bbbb0001: it died after the move, so the tree is a task's checkout. cccc0001: that task has ended since.
    const task = path.join(base, 'tasks', 'task-one', 'repos', 'alpha');
    await fs.mkdir(path.dirname(task), { recursive: true });
    git(['--git-dir', mirror, 'worktree', 'add', '-q', '--detach', task, 'main']);
    const dead = deadPid();
    const claimedAt = Date.now();
    lockTree(mirror, trees.aaaa0001, poolLockReason('alpha', { id: 'aaaa0001', pid: dead, claimedAt }));
    lockTree(mirror, task, poolLockReason('alpha', { id: 'bbbb0001', pid: dead, claimedAt }));
    lockTree(mirror, trees.cccc0001, poolLockReason('alpha', { id: 'cccc0001', pid: dead, claimedAt }));
    await fs.rm(trees.cccc0001, { recursive: true });
    for (const id of ['aaaa0001', 'bbbb0001']) {
      await publishEntry(paths, meta(id));
      await fs.mkdir(paths.claimed, { recursive: true });
      await fs.rename(path.join(paths.ready, `${id}.json`), path.join(paths.claimed, `${id}.${dead}.${claimedAt}.json`));
    }

    const cleanup = planPoolCleanup(paths, await listPool(paths), emptyPoolState(), poolClaimLocks(mirror));
    const kinds = cleanup.map((item) => item.kind);
    expect(kinds.slice(0, 3)).toEqual(['stale-lock', 'stale-lock', 'stale-lock']);
    expect(kinds.slice(3).sort()).toEqual(['stale-claim', 'stale-claim']);
    await applyPoolCleanup(paths, mirror, cleanup, 'sync');

    expect(lockedWorktrees(mirror)).toEqual([]);
    expect(await exists(trees.aaaa0001)).toBe(false);
    expect(await exists(task)).toBe(true);
    // The pool tree went with its claim. The prune that discarding it runs also took the registration of the vanished checkout, which was
    // unlocked first; the task's checkout is registered as before.
    expect(await fs.readdir(path.join(mirror, 'worktrees'))).toEqual(['alpha']);
    expect(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout).toContain(`worktree ${await fs.realpath(task)}`);
    expect(await listPool(paths)).toEqual({ ready: [], corrupt: [], claimed: [], worktrees: [], trash: [] });
  });
});

describe('state file', () => {
  it('starts empty and survives a round trip', async () => {
    expect(await readPoolState(paths)).toEqual(emptyPoolState());
    const state = emptyPoolState();
    state.followed = { baseRef: 'main', sha: COMMIT, resolvedAt: '2026-10-31T00:00:00.000Z' };
    state.lastFill = { at: '2026-10-31T00:00:00.000Z', status: 'failed', built: 0, advanced: 1, discarded: 2, degraded: 'disk-cap', error: 'boom' };
    await writePoolState(paths, state);
    expect(await readPoolState(paths)).toEqual(state);
  });

  it('treats a file that is not valid state as no state', async () => {
    await fs.mkdir(paths.dir, { recursive: true });
    await fs.writeFile(paths.state, '{ broken');
    expect(await readPoolState(paths)).toEqual(emptyPoolState());
    await fs.writeFile(paths.state, JSON.stringify({ schemaVersion: 1, followed: 'main' }));
    expect(await readPoolState(paths)).toEqual(emptyPoolState());
  });
});

describe('fill lock', () => {
  it('is held by one process at a time and released by its owner', async () => {
    const first = await acquirePoolLock(paths);
    expect(first).not.toBeNull();
    const owner = await readPoolLockOwner(paths);
    expect(owner).toMatchObject({ pid: process.pid });
    expect(poolLockLive(owner)).toBe(true);
    expect(await acquirePoolLock(paths)).toBeNull();
    await first!.release();
    expect(await exists(paths.lock)).toBe(false);
    expect(poolLockLive(await readPoolLockOwner(paths))).toBe(false);

    const second = await acquirePoolLock(paths);
    expect(second).not.toBeNull();
    await second!.release();
    // No staged file is left behind.
    expect(await fs.readdir(paths.dir)).toEqual([]);
  });

  it('is renewed by its owner, so that a long fill is not taken over while it works', async () => {
    const lock = (await acquirePoolLock(paths))!;
    const acquired = (await readPoolLockOwner(paths))!;
    expect(acquired).not.toHaveProperty('renewedAt');
    const later = Date.parse(acquired.startedAt) + POOL_LOCK_STALE_MS + 1000;
    expect(poolLockLive(acquired, later)).toBe(false);
    expect(await lock.held()).toBe(true);
    expect(await lock.renew()).toBe(true);
    const renewed = (await readPoolLockOwner(paths))!;
    // The acquisition time and the identity stay; only the renewal moves.
    expect(renewed).toMatchObject({ pid: acquired.pid, startedAt: acquired.startedAt, nonce: acquired.nonce, renewedAt: expect.any(String) });
    expect(poolLockLive({ ...renewed, renewedAt: new Date(later - 1000).toISOString() }, later)).toBe(true);
    expect(poolLockLive({ ...renewed, renewedAt: new Date(later - POOL_LOCK_STALE_MS - 1).toISOString() }, later)).toBe(false);
    // A renewal that is not a string (another writer) counts as none.
    expect(poolLockLive({ ...renewed, renewedAt: 5 } as never, later)).toBe(false);
    expect(await acquirePoolLock(paths)).toBeNull();
    // A lock that another process took over meanwhile is not renewed, and the owner learns that it lost it.
    await fs.writeFile(paths.lock, JSON.stringify({ pid: process.pid, startedAt: acquired.startedAt, nonce: 'someone-else' }));
    expect(await lock.held()).toBe(false);
    expect(await lock.renew()).toBe(false);
    expect(await readPoolLockOwner(paths)).toEqual({ pid: process.pid, startedAt: acquired.startedAt, nonce: 'someone-else' });
    await lock.release();
    expect(await exists(paths.lock)).toBe(true);
    expect((await fs.readdir(paths.dir)).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('leaves a lock its live owner renewed recently, however long ago it was taken, and takes over one renewed too long ago', async () => {
    await fs.mkdir(paths.dir, { recursive: true });
    const longAgo = new Date(Date.now() - POOL_LOCK_STALE_MS - 60_000).toISOString();
    const renewed = { pid: process.pid, startedAt: longAgo, nonce: 'long-fill', renewedAt: new Date().toISOString() };
    await fs.writeFile(paths.lock, JSON.stringify(renewed));
    expect(await acquirePoolLock(paths)).toBeNull();
    expect(await readPoolLockOwner(paths)).toEqual(renewed);
    // The same fill, silent for longer than the limit: probably a recycled pid, as for an unrenewed lock.
    await fs.writeFile(paths.lock, JSON.stringify({ ...renewed, renewedAt: longAgo }));
    const lock = (await acquirePoolLock(paths))!;
    expect(lock).not.toBeNull();
    expect(await readPoolLockOwner(paths)).toMatchObject({ pid: process.pid });
    expect((await readPoolLockOwner(paths))?.nonce).not.toBe('long-fill');
    await lock.release();
    expect(await exists(paths.lock)).toBe(false);
  });

  it('has no holder that is known when there is something in its place that cannot be read, which is left alone', async () => {
    await fs.mkdir(paths.lock, { recursive: true });
    expect(await readPoolLockOwner(paths)).toBeNull();
    await expect(acquirePoolLock(paths)).rejects.toThrow(/directory/);
    expect(await fs.readdir(paths.dir)).toEqual(['fill.lock']);
  });

  it('does not remove a lock that another process took over meanwhile', async () => {
    const first = await acquirePoolLock(paths);
    await fs.writeFile(paths.lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: 'someone-else' }));
    await first!.release();
    expect((await readPoolLockOwner(paths))?.nonce).toBe('someone-else');
  });

  it.each([
    ['whose process is gone', () => JSON.stringify({ pid: deadPid(), startedAt: new Date().toISOString(), nonce: 'n' })],
    ['that is not valid JSON', () => '{ broken'],
    ['without an owner', () => JSON.stringify({ pid: 'x' })],
    ['older than the lock limit', () => JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - POOL_LOCK_STALE_MS - 1000).toISOString(), nonce: 'n' })]
  ])('takes over a lock %s', async (_label, content) => {
    await fs.mkdir(paths.dir, { recursive: true });
    await fs.writeFile(paths.lock, content());
    const lock = await acquirePoolLock(paths);
    expect(lock).not.toBeNull();
    expect((await readPoolLockOwner(paths))?.pid).toBe(process.pid);
    await lock!.release();
  });

  describe('taking over a dead lock', () => {
    async function deadLock(nonce = 'dead-owner'): Promise<void> {
      await fs.mkdir(paths.dir, { recursive: true });
      await fs.writeFile(paths.lock, JSON.stringify({ pid: deadPid(), startedAt: new Date().toISOString(), nonce }));
    }

    it('lets only one of two contenders remove it, so that nobody removes a lock that was just taken', async () => {
      await deadLock();
      const results = await Promise.all([acquirePoolLock(paths), acquirePoolLock(paths)]);
      expect(results.filter((lock) => lock !== null)).toHaveLength(1);
      const owner = await readPoolLockOwner(paths);
      expect(owner?.pid).toBe(process.pid);
      expect(await fs.readdir(paths.dir)).toEqual(['fill.lock']);
      await results.find((lock) => lock)!.release();
    });

    const taker = (pid: number, ageMs: number) => ({ pid, startedAt: new Date(Date.now() - ageMs).toISOString(), nonce: 'taker' });
    const marker = (turn = 0, nonce = 'dead-owner') => `${paths.lock}.reap-${nonce}${turn === 0 ? '' : `.${turn}`}`;
    const leave = (content: unknown, turn = 0) => fs.writeFile(marker(turn), JSON.stringify(content));
    const files = async () => (await fs.readdir(paths.dir)).sort();
    const suspend = (ms: number) => vi.setSystemTime(Date.now() + ms);
    // Runs `then` after the process has read `file` for the nth time.
    function afterRead(file: string, nth: number, then: () => Promise<unknown> | unknown): () => number {
      const readFile = fs.readFile.bind(fs);
      let looks = 0;
      vi.spyOn(fs, 'readFile').mockImplementation((async (target: string, encoding: BufferEncoding) => {
        const content = await readFile(target, encoding);
        if (target === file && (looks += 1) === nth) await then();
        return content;
      }) as never);
      return () => looks;
    }

    it.each([
      ['a live process', () => taker(process.pid, 0)],
      ['a live process that is nearly too old', () => taker(process.pid, STALE_RECOVERY_CLAIM_MS - 60_000)]
    ])('is refused while %s takes it over', async (_label, content) => {
      await deadLock();
      await leave(content());
      expect(await acquirePoolLock(paths)).toBeNull();
      expect((await readPoolLockOwner(paths))?.nonce).toBe('dead-owner');
      expect((await fs.readdir(paths.dir)).sort()).toEqual(['fill.lock', 'fill.lock.reap-dead-owner']);
      // The same after a takeover that was killed: the live one has the next turn.
      await leave(taker(deadPid(), 0));
      await leave(content(), 1);
      expect(await acquirePoolLock(paths)).toBeNull();
      expect((await readPoolLockOwner(paths))?.nonce).toBe('dead-owner');
      expect((await fs.readdir(paths.dir)).sort()).toEqual(['fill.lock', 'fill.lock.reap-dead-owner', 'fill.lock.reap-dead-owner.1']);
    });

    it.each([
      ['was killed', () => taker(deadPid(), 0)],
      ['was killed and whose PID another process has now', () => taker(process.pid, STALE_RECOVERY_CLAIM_MS + 1000)],
      ['left a marker without a time that can be read', () => ({ ...taker(process.pid, 0), startedAt: 'now' })],
      ['left a damaged marker', () => 'damaged']
    ])('goes on after a takeover that %s, however often that happened, and removes what it left', async (_label, content) => {
      for (const killed of [1, 3]) {
        await deadLock();
        for (let turn = 0; turn < killed; turn += 1) await leave(content(), turn);
        const lock = await acquirePoolLock(paths);
        expect(lock, String(killed)).not.toBeNull();
        expect(await lock!.held()).toBe(true);
        expect(await fs.readdir(paths.dir)).toEqual(['fill.lock']);
        await lock!.release();
      }
    });

    it('goes on after a killed takeover of a lock that cannot be read', async () => {
      await fs.mkdir(paths.dir, { recursive: true });
      await fs.writeFile(paths.lock, '{ broken');
      await fs.writeFile(marker(0, 'unreadable'), JSON.stringify(taker(deadPid(), 0)));
      expect(await acquirePoolLock(paths)).not.toBeNull();
      expect(await fs.readdir(paths.dir)).toEqual(['fill.lock']);
    });

    // Without the marker below it, the one that is left used to stop every later takeover.
    describe.each([
      ['a dead lock', 'dead-owner', () => deadLock()],
      ['a lock that cannot be read', 'unreadable', async () => {
        await fs.mkdir(paths.dir, { recursive: true });
        await fs.writeFile(paths.lock, '{ broken');
      }]
    ])('with a gap in the numbers of the markers, for %s', (_label, nonce, lockThere) => {
      it.each([
        [[1], []], [[0, 2], []], [[1, 3], []], [[1, 2, 5], [5]],
        // The first free number has no marker after it, so it is the turn, and nobody looks further.
        [[2], [2]]
      ])('goes on after the markers %j, and leaves %j', async (turns, left) => {
        // The markers that stay do not stop the next takeover either.
        for (const round of [1, 2]) {
          await lockThere();
          for (const turn of turns) await fs.writeFile(marker(turn, nonce), JSON.stringify(taker(deadPid(), 0)));
          const lock = await acquirePoolLock(paths);
          expect(lock, String(round)).not.toBeNull();
          expect(await files()).toEqual(['fill.lock', ...left.map((turn) => path.basename(marker(turn, nonce)))]);
          await lock!.release();
        }
      });

      it('is refused while a live process has the turn after the gap', async () => {
        await lockThere();
        await fs.writeFile(marker(1, nonce), JSON.stringify(taker(process.pid, 0)));
        const before = await fs.readFile(paths.lock, 'utf8');
        expect(await acquirePoolLock(paths)).toBeNull();
        expect(await fs.readFile(paths.lock, 'utf8')).toBe(before);
        // The gap is filled now, so that the turns stay in their order.
        expect(await files()).toEqual(['fill.lock', path.basename(marker(0, nonce)), path.basename(marker(1, nonce))]);
      });
    });

    it.each([
      ['and gets the next one', false],
      ['which another process has already followed', true]
    ])('removes the marker with which it filled a gap when it loses its turn to a takeover that removes the lock, %s', async (_label, followed) => {
      await deadLock();
      await leave(taker(process.pid, 0), 1);
      afterRead(marker(1), 1, async () => {
        await fs.rm(paths.lock);
        if (followed) await fs.writeFile(paths.lock, JSON.stringify({ ...taker(process.pid, 0), nonce: 'newcomer' }));
      });
      const lock = await acquirePoolLock(paths);
      expect(lock === null).toBe(followed);
      // The marker of the other takeover is for that one to remove.
      expect(await files()).toEqual(['fill.lock', 'fill.lock.reap-dead-owner.1']);
    });

    it('takes the turn of a takeover that ended just now without removing the lock', async () => {
      await deadLock();
      await leave(taker(process.pid, 0));
      const readFile = fs.readFile.bind(fs);
      let gone = false;
      vi.spyOn(fs, 'readFile').mockImplementation((async (target: string, encoding: BufferEncoding) => {
        if (target === marker() && !gone) {
          gone = true;
          await fs.rm(target);
        }
        return readFile(target, encoding);
      }) as never);
      const lock = await acquirePoolLock(paths);
      expect(gone).toBe(true);
      expect(await lock?.held()).toBe(true);
      expect(await files()).toEqual(['fill.lock']);
    });

    it('leaves no marker when it cannot remove the lock, so that the next try is the same', async () => {
      await deadLock();
      const rm = fs.rm.bind(fs);
      vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (target === paths.lock) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        await rm(target, options);
      });
      for (let tries = 0; tries < 2; tries += 1) {
        await expect(acquirePoolLock(paths)).rejects.toMatchObject({ code: 'EBUSY' });
        expect(await files()).toEqual(['fill.lock']);
      }
      vi.mocked(fs.rm).mockRestore();
      expect(await acquirePoolLock(paths)).not.toBeNull();
    });

    it('fails when it cannot tell whose the marker is', async () => {
      await deadLock();
      await fs.mkdir(marker());
      await expect(acquirePoolLock(paths)).rejects.toMatchObject({ code: 'EISDIR' });
      expect((await fs.readdir(paths.dir)).sort()).toEqual(['fill.lock', 'fill.lock.reap-dead-owner']);
    });

    // A lock that is gone must not pass for a damaged one: another process may link its own before it would be removed.
    it.each([
      ['before it is looked at', 1, true], ['before it is looked at', 1, false],
      ['under the marker of the takeover', 2, true], ['under the marker of the takeover', 2, false]
    ])('goes on with a new lock when the dead one is gone %s (look %i, another process is faster: %s)', async (_label, look, faster) => {
      await deadLock();
      const readFile = fs.readFile.bind(fs);
      let looks = 0;
      vi.spyOn(fs, 'readFile').mockImplementation((async (target: string, encoding: BufferEncoding) => {
        if (target !== paths.lock || (looks += 1) !== look) return readFile(target, encoding);
        await fs.rm(paths.lock);
        try {
          return await readFile(target, encoding);
        } finally {
          if (faster) await fs.writeFile(paths.lock, JSON.stringify({ ...taker(process.pid, 0), nonce: 'newcomer' }));
        }
      }) as never);
      const lock = await acquirePoolLock(paths);
      vi.mocked(fs.readFile).mockRestore();
      expect(await lock?.held()).toBe(faster ? undefined : true);
      expect((await readPoolLockOwner(paths))?.nonce === 'newcomer').toBe(faster);
      expect(await fs.readdir(paths.dir)).toEqual(['fill.lock']);
    });

    describe('by a process that was suspended for so long that others count its marker as left behind', () => {
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      const own = 'fill.lock.reap-dead-owner';
      it.each([
        ['is at work', async () => { await leave(taker(process.pid, 0), 1); }, 'dead-owner', ['fill.lock', own, `${own}.1`]],
        ['was killed as well', async () => { await leave(taker(deadPid(), 0), 1); }, 'dead-owner', ['fill.lock', own, `${own}.1`]],
        ['has the lock', async () => { await fs.rm(marker()); await fs.writeFile(paths.lock, JSON.stringify({ ...taker(process.pid, 0), nonce: 'newcomer' })); }, 'newcomer', ['fill.lock']],
        ['has not come yet', () => undefined, 'dead-owner', ['fill.lock', own]]
      ])('gives up when the next takeover %s, and leaves the markers as they are', async (_label, others, holder, left) => {
        await deadLock();
        // The second look at the lock is the one under the marker.
        const looks = afterRead(paths.lock, 2, async () => {
          suspend(STALE_RECOVERY_CLAIM_MS);
          await others();
        });
        expect(await acquirePoolLock(paths)).toBeNull();
        expect(looks()).toBe(2);
        vi.mocked(fs.readFile).mockRestore();
        expect((await readPoolLockOwner(paths))?.nonce).toBe(holder);
        expect(await files()).toEqual(left);

        // Without its own marker there would be a gap below the other one. Later commands get the lock, and clean up.
        if (holder === 'newcomer') return;
        suspend(STALE_RECOVERY_CLAIM_MS);
        const next = await acquirePoolLock(paths);
        expect(await next?.held()).toBe(true);
        expect(await files()).toEqual(['fill.lock']);
      });

      it('gives up without a marker when that happened before it linked one', async () => {
        await deadLock();
        await leave(taker(deadPid(), 0));
        const looks = afterRead(paths.lock, 1, () => suspend(STALE_RECOVERY_CLAIM_MS));
        expect(await acquirePoolLock(paths)).toBeNull();
        expect(looks()).toBe(2);
        expect((await readPoolLockOwner(paths))?.nonce).toBe('dead-owner');
        expect(await files()).toEqual(['fill.lock', own]);
      });
    });

    // Real processes that start together, round after round, on a dead lock with the markers of killed takeovers.
    it('goes to exactly one of several processes that come at the same time', async () => {
      const [processes, rounds] = [6, 60];
      const gone = deadPid();
      const pools = Array.from({ length: rounds }, (_, round) => poolPaths(path.join(base, `round-${round}`), 'alpha'));
      for (const [round, pool] of pools.entries()) {
        await fs.mkdir(pool.dir, { recursive: true });
        // Every third lock is one that cannot be read, there are no, one or two leftover markers, and some have a gap.
        const unreadable = round % 3 === 0;
        await fs.writeFile(pool.lock, unreadable ? '{ broken' : JSON.stringify({ ...taker(gone, 0), nonce: 'dead-owner' }));
        for (let turn = round % 5 === 4 ? 1 : 0; turn < round % 4 % 3; turn += 1) {
          await fs.writeFile(`${pool.lock}.reap-${unreadable ? 'unreadable' : 'dead-owner'}${turn === 0 ? '' : `.${turn}`}`, JSON.stringify(taker(gone, 0)));
        }
      }
      const [go, stop] = [path.join(base, 'go'), path.join(base, 'stop')];
      const script = `
        import fs from 'node:fs';
        const [url, pools, ready, go, stop] = process.argv.slice(1);
        const { acquirePoolLock } = await import(url);
        const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        fs.writeFileSync(ready, '');
        while (!fs.existsSync(go)) await pause(2);
        const start = Number(fs.readFileSync(go, 'utf8'));
        const won = [];
        for (const [round, pool] of JSON.parse(pools).entries()) {
          while (Date.now() < start + round * 15) { /* all start in the same moment */ }
          if (await acquirePoolLock(pool)) won.push(round);
        }
        console.log(JSON.stringify(won));
        // The locks stay those of a live process until every other one is done.
        while (!fs.existsSync(stop)) await pause(5);
      `;
      const tsx = createRequire(import.meta.url).resolve('tsx');
      const children: ChildProcess[] = [];
      try {
        const results = Array.from({ length: processes }, (_, index) => new Promise<number[]>((resolve, reject) => {
          const child = spawn(process.execPath, ['--import', tsx, '--input-type=module', '-e', script, '--',
            new URL('./pool-store.ts', import.meta.url).href, JSON.stringify(pools), path.join(base, `ready-${index}`), go, stop], { stdio: ['ignore', 'pipe', 'pipe'] });
          children.push(child);
          let stderr = '';
          child.stderr!.on('data', (chunk) => (stderr += chunk));
          child.stdout!.once('data', (chunk) => resolve(JSON.parse(String(chunk))));
          child.on('close', (code) => reject(new Error(`exit ${code}: ${stderr}`)));
        }));
        await vi.waitFor(async () => expect((await fs.readdir(base)).filter((name) => name.startsWith('ready-'))).toHaveLength(processes), { timeout: externalTimeout(60_000), interval: 20 });
        await fs.writeFile(`${go}.tmp`, String(Date.now() + 50));
        await fs.rename(`${go}.tmp`, go);
        const winners = (await Promise.all(results)).flat().sort((left, right) => left - right);
        expect(winners).toEqual(pools.map((_, round) => round));
        for (const pool of pools) expect(await fs.readdir(pool.dir)).toEqual(['fill.lock']);
      } finally {
        await fs.writeFile(stop, '');
        for (const child of children) if (child.exitCode === null) await new Promise((resolve) => child.once('close', resolve));
      }
    }, externalTimeout(90_000));

    it('does not remove a lock that another process took over after it was read', async () => {
      await deadLock();
      const link = fs.link.bind(fs);
      vi.spyOn(fs, 'link').mockImplementation(async (source, target) => {
        await link(source, target);
        if (String(target).includes('.reap-')) {
          // Another process wins the race to take the lock over.
          await fs.writeFile(paths.lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: 'newcomer' }));
        }
      });
      expect(await acquirePoolLock(paths)).toBeNull();
      expect((await readPoolLockOwner(paths))?.nonce).toBe('newcomer');
      expect((await fs.readdir(paths.dir)).filter((name) => name.includes('.reap-'))).toEqual([]);
    });

    it('does not remove the lock of an owner that turned out to be alive', async () => {
      await deadLock();
      const link = fs.link.bind(fs);
      vi.spyOn(fs, 'link').mockImplementation(async (source, target) => {
        await link(source, target);
        if (String(target).includes('.reap-')) {
          // The same owner, but the pid now belongs to a live process.
          await fs.writeFile(paths.lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: 'dead-owner' }));
        }
      });
      expect(await acquirePoolLock(paths)).toBeNull();
      expect(poolLockLive(await readPoolLockOwner(paths))).toBe(true);
      expect(await files()).toEqual(['fill.lock', 'fill.lock.reap-dead-owner']);
    });

    it('gives up when someone else keeps winning the takeover', async () => {
      await deadLock();
      const link = fs.link.bind(fs);
      const attempts: string[] = [];
      vi.spyOn(fs, 'link').mockImplementation(async (source, target) => {
        attempts.push(path.basename(String(target)));
        if (String(target) === paths.lock) {
          throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        }
        await link(source, target);
      });
      expect(await acquirePoolLock(paths)).toBeNull();
      // The takeover removed the dead lock, so there is nothing left to take over.
      expect(attempts).toEqual(['fill.lock', 'fill.lock.reap-dead-owner', 'fill.lock']);
      expect((await fs.readdir(paths.dir)).filter((name) => name.endsWith('.tmp') || name.includes('.reap-'))).toEqual([]);
    });

    it('passes on an error that is not a lost race', async () => {
      await deadLock();
      const link = fs.link.bind(fs);
      vi.spyOn(fs, 'link').mockImplementation(async (source, target) => {
        if (String(target).includes('.reap-')) {
          throw Object.assign(new Error('denied'), { code: 'EPERM' });
        }
        await link(source, target);
      });
      await expect(acquirePoolLock(paths)).rejects.toMatchObject({ code: 'EPERM' });
    });
  });

  it('passes on an error that is not a lost race when linking the lock', async () => {
    await fs.mkdir(paths.dir, { recursive: true });
    vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EPERM' }));
    await expect(acquirePoolLock(paths)).rejects.toMatchObject({ code: 'EPERM' });
    expect((await fs.readdir(paths.dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
