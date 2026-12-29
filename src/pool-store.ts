import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { atomicWrite, ensureDir, exists, readJson, removeTree } from './fsutil.js';
import { STALE_RECOVERY_CLAIM_MS } from './hooks-lock.js';
import { processAlive } from './hooks-process.js';
import { rootPaths } from './paths.js';
import { TERMINATING_INFIX, spawnBackgroundReclaim } from './reclaim.js';
import { git } from './shell.js';
import { lockedWorktrees, unlockWorktree } from './worktree.js';
import { cliName, currentNames } from './distribution.js';
import { storageNames } from './identity.js';

// On-disk layout of one repo's pool, <agent-root>/cache/pool/<repo>/:
//
//   worktrees/<id>/            the pre-warmed worktrees (linked worktrees of the repo's mirror)
//   ready/<id>.json            an entry that can be claimed; written last, after the worktree is complete
//   claimed/<id>.<pid>.<ms>.json   the same file after a process claimed the entry (pid and time in the name)
//   trash/<id>.terminating-*/  discarded worktrees waiting for `rm -rf`
//   state.json                 followed base, running build, outcome of the last fill
//   fill.lock                  held by the one process that fills this repo
//
// Moving ready/<id>.json to claimed/<id>.<pid>.<ms>.json is the only way to take
// an entry: rename is atomic, so exactly one process wins and the others see
// ENOENT. Whoever holds the claim owns the worktree until it moves it into a task
// (the claim file is then deleted), puts it back (advance) or discards it.
//
// While a claim moves its worktree, the worktree carries a Git lock (see
// poolLockReason). A claimer killed in that moment leaves the lock behind, on a
// worktree in the pool or already in a task directory; the sweeper, a resumed
// start and `end` unlock it once the claimer is known to be gone.

// A claim whose process is gone or older than this is abandoned. The age guards
// against a recycled pid; real claims take seconds.
export const POOL_CLAIM_STALE_MS = 30 * 60 * 1000;
// The same for a fill lock, counted from its last renewal: a fill renews its
// lock after each entry, and one entry of a very large repo takes an hour or two.
export const POOL_LOCK_STALE_MS = 6 * 60 * 60 * 1000;

const SHA = /^[0-9a-f]{40,64}$/;

const entryMetaSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(/^[0-9a-f]{8}$/),
    commit: z.string().regex(SHA),
    baseRef: z.string().min(1),
    builtAt: z.string().min(1),
    advancedAt: z.string().min(1).nullable(),
    trackedFiles: z.number().int().min(0),
    bytes: z.number().int().min(0)
  })
  .strict();

export type PoolEntryMeta = z.infer<typeof entryMetaSchema>;

const stateSchema = z
  .object({
    schemaVersion: z.literal(1),
    followed: z.object({ baseRef: z.string(), sha: z.string().regex(SHA), resolvedAt: z.string() }).strict().nullable(),
    building: z.object({ id: z.string(), pid: z.number().int(), startedAt: z.string() }).strict().nullable(),
    lastFill: z
      .object({
        at: z.string(),
        status: z.enum(['ok', 'failed']),
        built: z.number().int(),
        advanced: z.number().int(),
        discarded: z.number().int(),
        degraded: z.enum(['disk-cap']).nullable(),
        error: z.string().nullable()
      })
      .strict()
      .nullable()
  })
  .strict();

export type PoolState = z.infer<typeof stateSchema>;

export interface PoolPaths {
  dir: string;
  worktrees: string;
  ready: string;
  claimed: string;
  trash: string;
  state: string;
  lock: string;
}

export function poolPaths(root: string, repo: string): PoolPaths {
  const dir = path.join(rootPaths(root).pool, repo);
  return {
    dir,
    worktrees: path.join(dir, 'worktrees'),
    ready: path.join(dir, 'ready'),
    claimed: path.join(dir, 'claimed'),
    trash: path.join(dir, 'trash'),
    state: path.join(dir, 'state.json'),
    lock: path.join(dir, 'fill.lock')
  };
}

export function newEntryId(): string {
  return crypto.randomBytes(4).toString('hex');
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

export interface ReadyEntry {
  id: string;
  meta: PoolEntryMeta;
  metaPath: string;
  worktree: string;
}

export interface ClaimedEntry {
  id: string;
  pid: number;
  claimedAt: number;
  claimPath: string;
  worktree: string;
}

export interface PoolListing {
  ready: ReadyEntry[];
  // ready/*.json files that do not parse, or name another id than their file
  corrupt: Array<{ id: string; metaPath: string }>;
  claimed: ClaimedEntry[];
  // ids of the directories under worktrees/
  worktrees: string[];
  trash: string[];
}

const CLAIM_FILE = /^([0-9a-f]{8})\.(\d+)\.(\d+)\.json$/;

// The metadata of entry `id` in a ready or claim file; null when the file does
// not parse or names another id.
async function readEntryMeta(file: string, id: string): Promise<PoolEntryMeta | null> {
  try {
    const parsed = entryMetaSchema.safeParse(JSON.parse(await fs.readFile(file, 'utf8')));
    return parsed.success && parsed.data.id === id ? parsed.data : null;
  } catch {
    return null;
  }
}

// What an entry was when this process claimed it. A listing made before the
// claim can be older: a fill may have advanced the entry in between.
export async function readClaimedMeta(claim: Pick<ClaimedEntry, 'id' | 'claimPath'>): Promise<PoolEntryMeta | null> {
  return readEntryMeta(claim.claimPath, claim.id);
}

export async function listPool(paths: PoolPaths): Promise<PoolListing> {
  const ready: ReadyEntry[] = [];
  const corrupt: PoolListing['corrupt'] = [];
  for (const name of (await listDir(paths.ready)).filter((file) => file.endsWith('.json')).sort()) {
    const id = name.slice(0, -'.json'.length);
    const metaPath = path.join(paths.ready, name);
    const meta = await readEntryMeta(metaPath, id);
    if (meta) {
      ready.push({ id, meta, metaPath, worktree: path.join(paths.worktrees, id) });
    } else {
      corrupt.push({ id, metaPath });
    }
  }
  const claimed: ClaimedEntry[] = [];
  for (const name of (await listDir(paths.claimed)).sort()) {
    const match = CLAIM_FILE.exec(name);
    if (match) {
      claimed.push({
        id: match[1],
        pid: Number(match[2]),
        claimedAt: Number(match[3]),
        claimPath: path.join(paths.claimed, name),
        worktree: path.join(paths.worktrees, match[1])
      });
    }
  }
  return { ready, corrupt, claimed, worktrees: (await listDir(paths.worktrees)).sort(), trash: (await listDir(paths.trash)).sort() };
}

// Publishing the file is what makes an entry claimable, so it comes last.
export async function publishEntry(paths: PoolPaths, meta: PoolEntryMeta): Promise<void> {
  await ensureDir(paths.ready);
  await atomicWrite(path.join(paths.ready, `${meta.id}.json`), `${JSON.stringify(meta, null, 2)}\n`);
}

// Takes a ready entry for this process. Null means another process was first,
// or the entry is gone.
export async function claimReady(paths: PoolPaths, id: string, now = Date.now()): Promise<ClaimedEntry | null> {
  const claimPath = path.join(paths.claimed, `${id}.${process.pid}.${now}.json`);
  await ensureDir(paths.claimed);
  try {
    await fs.rename(path.join(paths.ready, `${id}.json`), claimPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  return { id, pid: process.pid, claimedAt: now, claimPath, worktree: path.join(paths.worktrees, id) };
}

// Puts a claimed entry back as ready, with its (possibly advanced) metadata.
export async function releaseClaim(paths: PoolPaths, claim: ClaimedEntry, meta: PoolEntryMeta): Promise<void> {
  await atomicWrite(claim.claimPath, `${JSON.stringify(meta, null, 2)}\n`);
  await fs.rename(claim.claimPath, path.join(paths.ready, `${claim.id}.json`));
}

export function isStaleClaim(claim: Pick<ClaimedEntry, 'pid' | 'claimedAt'>, now = Date.now()): boolean {
  return !processAlive(claim.pid) || now - claim.claimedAt > POOL_CLAIM_STALE_MS;
}

// The reason a claim gives the lock it takes on its worktree while it moves it:
// whose claim it is (repo, entry, process and time of the claim, as in the name
// of the claim file), so that the lock can be judged without the claim file.
// `reasonPrefix` is the storage-slug prefix of the agent root (`<slug> pool`); a
// reader accepts the prefix of every slug the product answers to (lockReason()).
export function poolLockReason(repo: string, claim: Pick<ClaimedEntry, 'id' | 'pid' | 'claimedAt'>, reasonPrefix = storageNames(cliName()).lockReasonPrefix): string {
  return `${reasonPrefix} ${repo}/${claim.id} pid ${claim.pid} at ${claim.claimedAt}`;
}

function lockReason(): RegExp {
  const prefixes = currentNames().slugs.map((slug) => storageNames(slug).lockReasonPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^(?:${prefixes.join('|')}) ([A-Za-z0-9._-]+)/([0-9a-f]{8}) pid (\\d+) at (\\d+)$`);
}

export interface PoolClaimLock {
  // The locked worktree: in the pool, or in a task directory once the move is done.
  path: string;
  repo: string;
  id: string;
  pid: number;
  claimedAt: number;
}

// The locks in a mirror that a pool claim took. A lock with any other reason
// belongs to someone else and is not listed.
export function poolClaimLocks(mirror: string): PoolClaimLock[] {
  const locks: PoolClaimLock[] = [];
  const pattern = lockReason();
  for (const locked of lockedWorktrees(mirror)) {
    const match = pattern.exec(locked.reason);
    if (match) {
      locks.push({ path: locked.path, repo: match[1], id: match[2], pid: Number(match[3]), claimedAt: Number(match[4]) });
    }
  }
  return locks;
}

// Unlocks the pool claim locks whose claimer is gone and returns them. Without
// the unlock the worktree can neither be moved (a resumed start quarantines an
// unfinished checkout) nor be unregistered by `git worktree prune` (once its
// task is gone), so its administrative directory would stay in the mirror.
export function unlockAbandonedClaims(mirror: string, now = Date.now()): PoolClaimLock[] {
  const abandoned = poolClaimLocks(mirror).filter((lock) => isStaleClaim(lock, now));
  for (const lock of abandoned) {
    unlockWorktree(mirror, lock.path);
  }
  return abandoned;
}

// Takes a worktree out of the pool in one rename, so that nothing can see it
// half deleted, and unregisters it from the mirror. Deleting the tree is slow, so
// a task start leaves that to a background `rm -rf` and a pool worker waits for it.
export async function discardTree(paths: PoolPaths, mirror: string, worktree: string, mode: 'sync' | 'background', now = Date.now()): Promise<void> {
  if (!(await exists(worktree))) {
    return;
  }
  const sentinel = path.join(paths.trash, `${path.basename(worktree)}${TERMINATING_INFIX}${now}-${newEntryId()}`);
  await ensureDir(paths.trash);
  // A tree whose checkout was interrupted stays locked ("initializing"), and prune skips locked worktrees.
  unlockWorktree(mirror, worktree);
  await fs.rename(worktree, sentinel);
  git(['--git-dir', mirror, 'worktree', 'prune'], undefined, true);
  await reclaimTrash(sentinel, mode);
}

export async function reclaimTrash(sentinel: string, mode: 'sync' | 'background'): Promise<void> {
  if (mode === 'sync') {
    await removeTree(sentinel);
  } else {
    spawnBackgroundReclaim(sentinel);
  }
}

// Discards a claimed entry for good: its worktree goes to the trash and the claim
// file disappears.
export async function discardClaim(paths: PoolPaths, mirror: string, claim: ClaimedEntry, mode: 'sync' | 'background'): Promise<void> {
  await discardTree(paths, mirror, claim.worktree, mode);
  await fs.rm(claim.claimPath, { force: true });
}

// Removes every entry of a repo's pool, whatever state it is in; the trees go to
// the trash and are deleted in the background.
export async function purgePool(paths: PoolPaths, mirror: string): Promise<void> {
  for (const id of (await listPool(paths)).worktrees) {
    await discardTree(paths, mirror, path.join(paths.worktrees, id), 'background');
  }
  await fs.rm(paths.ready, { recursive: true, force: true });
  await fs.rm(paths.claimed, { recursive: true, force: true });
}

export type PoolCleanupKind = 'stale-lock' | 'stale-claim' | 'orphan-worktree' | 'orphan-entry' | 'trash';

export interface PoolCleanup {
  kind: PoolCleanupKind;
  id: string;
  path: string;
  bytes: number;
  reason: string;
}

// Leftovers that no process is working on: locks that a dead claimer left, claims
// whose process is gone, worktrees without an entry, entries without a worktree,
// unreadable entries and the trash. `locks` are the pool claim locks of the repo's
// mirror (poolClaimLocks).
export function planPoolCleanup(paths: PoolPaths, listing: PoolListing, state: PoolState, locks: PoolClaimLock[], now = Date.now()): PoolCleanup[] {
  const known = new Set([...listing.ready.map((entry) => entry.id), ...listing.claimed.map((claim) => claim.id)]);
  const building = state.building && processAlive(state.building.pid) ? state.building.id : null;
  const cleanup: PoolCleanup[] = [];
  // The locks come first: a worktree that is still locked cannot be unregistered when its tree is discarded.
  for (const lock of locks.filter((candidate) => isStaleClaim(candidate, now))) {
    cleanup.push({ kind: 'stale-lock', id: lock.id, path: lock.path, bytes: 0, reason: 'claimer-gone' });
  }
  for (const claim of listing.claimed.filter((candidate) => isStaleClaim(candidate, now))) {
    cleanup.push({ kind: 'stale-claim', id: claim.id, path: claim.claimPath, bytes: 0, reason: 'claimer-gone' });
  }
  for (const id of listing.worktrees.filter((candidate) => !known.has(candidate) && candidate !== building)) {
    cleanup.push({ kind: 'orphan-worktree', id, path: path.join(paths.worktrees, id), bytes: 0, reason: 'no-entry' });
  }
  for (const entry of listing.ready.filter((candidate) => !listing.worktrees.includes(candidate.id))) {
    cleanup.push({ kind: 'orphan-entry', id: entry.id, path: entry.metaPath, bytes: entry.meta.bytes, reason: 'worktree-missing' });
  }
  for (const entry of listing.corrupt) {
    cleanup.push({ kind: 'orphan-entry', id: entry.id, path: entry.metaPath, bytes: 0, reason: 'unreadable' });
  }
  for (const name of listing.trash) {
    cleanup.push({ kind: 'trash', id: name, path: path.join(paths.trash, name), bytes: 0, reason: 'discarded' });
  }
  return cleanup;
}

export async function applyPoolCleanup(paths: PoolPaths, mirror: string, cleanup: PoolCleanup[], mode: 'sync' | 'background'): Promise<void> {
  for (const item of cleanup) {
    if (item.kind === 'stale-lock') {
      // Only the lock goes. The tree is a task's checkout, or a pool tree that the stale claim below discards, which also unregisters it.
      unlockWorktree(mirror, item.path);
    } else if (item.kind === 'stale-claim') {
      await discardTree(paths, mirror, path.join(paths.worktrees, item.id), mode);
      await fs.rm(item.path, { force: true });
    } else if (item.kind === 'orphan-worktree') {
      await discardTree(paths, mirror, item.path, mode);
    } else if (item.kind === 'orphan-entry') {
      await fs.rm(item.path, { force: true });
    } else {
      await reclaimTrash(item.path, mode);
    }
  }
}

export function emptyPoolState(): PoolState {
  return { schemaVersion: 1, followed: null, building: null, lastFill: null };
}

export async function readPoolState(paths: PoolPaths): Promise<PoolState> {
  try {
    const parsed = stateSchema.safeParse(await readJson<unknown>(paths.state, null));
    return parsed.success ? parsed.data : emptyPoolState();
  } catch {
    return emptyPoolState();
  }
}

export async function writePoolState(paths: PoolPaths, state: PoolState): Promise<void> {
  await atomicWrite(paths.state, `${JSON.stringify(state, null, 2)}\n`);
}

export interface PoolLockOwner {
  pid: number;
  startedAt: string;
  nonce: string;
  // When the fill last renewed the lock; absent before its first renewal, and in
  // the locks of earlier releases, which never renew.
  renewedAt?: string;
}

export async function readPoolLockOwner(paths: PoolPaths): Promise<PoolLockOwner | null> {
  return (await readLock(paths)) ?? null;
}

// The holder of the fill lock: null when the file cannot be read, undefined when there is no lock. A takeover has to
// tell the two apart: it removes a damaged lock, but one that is gone may be a new one by the time it is removed.
function readLock(paths: PoolPaths): Promise<PoolLockOwner | null | undefined> {
  return readLockRecord(paths.lock).catch(() => null);
}

// The record in a lock or marker file: null when it is damaged, undefined when the file is gone.
async function readLockRecord(file: string): Promise<PoolLockOwner | null | undefined> {
  try {
    return parseLockRecord(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function parseLockRecord(content: string): PoolLockOwner | null {
  try {
    const owner = JSON.parse(content) as Partial<PoolLockOwner>;
    return typeof owner.pid === 'number' && typeof owner.startedAt === 'string' && typeof owner.nonce === 'string' ? (owner as PoolLockOwner) : null;
  } catch {
    return null;
  }
}

export function poolLockLive(owner: PoolLockOwner | null, now = Date.now()): owner is PoolLockOwner {
  if (owner === null || !processAlive(owner.pid)) {
    return false;
  }
  const renewed = typeof owner.renewedAt === 'string' ? owner.renewedAt : owner.startedAt;
  return now - Date.parse(renewed) < POOL_LOCK_STALE_MS;
}

// The marker a takeover links while it removes the lock of `dead`. It holds the owner record of the process taking over.
// `turn` counts the takeovers of this one lock that were killed before, each of which left its marker.
function takeoverMarker(paths: PoolPaths, dead: PoolLockOwner | null, turn = 0): string {
  return `${paths.lock}.reap-${dead?.nonce ?? 'unreadable'}${turn === 0 ? '' : `.${turn}`}`;
}

// Whether the record of a takeover is so new that its marker counts. A takeover takes milliseconds, so one as old as a
// stale recovery claim of a Hook lock has been killed or suspended, also when its pid runs: another process may have it
// now. A time that cannot be read makes the comparison false.
function isRecent(taker: PoolLockOwner): boolean {
  return Date.now() - Date.parse(taker.startedAt) < STALE_RECOVERY_CLAIM_MS;
}

async function linkMarker(staged: string, marker: string): Promise<boolean> {
  try {
    await fs.link(staged, marker);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

// Links the first marker that no earlier takeover has: that turn is claimed. Not claimed while another process is at
// work, and `turn` is then the first number that this process has not passed. A marker that a killed takeover left stays
// where it is and the next turn follows it; so does a damaged one, because markers are linked complete. Moving it out of
// the way instead would leave a moment without a marker, in which a second process could start: a turn is linked at most
// once, so there is one winner.
//
// A free number below one that is taken is no turn: a takeover that was killed while it removed its markers left it, or
// somebody removed the file by hand. It is filled and the walk goes on, so that a gap cannot stop every later takeover.
//
// A process that was suspended so long that its own markers count as leftovers gives up. Two of them would otherwise
// pass each other for ever, and one that goes on is not seen by the others.
async function claimTakeover(paths: PoolPaths, dead: PoolLockOwner | null, staged: string, owner: PoolLockOwner): Promise<{ turn: number; claimed: boolean }> {
  let turn = 0;
  while (isRecent(owner)) {
    const marker = takeoverMarker(paths, dead, turn);
    if (await linkMarker(staged, marker)) {
      if (!(await exists(takeoverMarker(paths, dead, turn + 1)))) {
        return { turn, claimed: true };
      }
      turn += 1;
      continue;
    }
    const taker = await readLockRecord(marker);
    if (taker === undefined) {
      // Its takeover has ended since, and removes its markers: this number is free now.
      continue;
    }
    if (taker !== null && processAlive(taker.pid) && isRecent(taker)) {
      break;
    }
    turn += 1;
  }
  return { turn, claimed: false };
}

// A lock whose process is gone, or older than POOL_LOCK_STALE_MS, is taken over;
// of several processes that find it dead, the first to link a marker named after
// the dead owner removes it, and only if it is still that owner's file, so that
// nobody removes the lock of a process that took over a moment earlier. True once
// the dead lock is out of the way, whoever removed it: the next link decides who
// gets the new one.
//
// Markers go only once the lock they are for is gone, and then every process removes those that it passed, also one
// that did not get a turn. A process that gives up before that leaves its own, so that the numbers keep no gap: the next
// takeover finds every turn that was taken, and passes this one once it is a leftover.
async function takeOverDeadLock(paths: PoolPaths, dead: PoolLockOwner | null, staged: string, owner: PoolLockOwner): Promise<boolean> {
  const { turn, claimed } = await claimTakeover(paths, dead, staged, owner);
  const marker = takeoverMarker(paths, dead, turn);
  const current = await readLock(paths);
  const isDeadLock = current !== undefined && takeoverMarker(paths, current) === takeoverMarker(paths, dead);
  if (isDeadLock) {
    if (!claimed || poolLockLive(current)) {
      return false;
    }
    // A process that was suspended here may have been followed by another turn, or outlived it. That turn removes the
    // markers in their order, its own last, so they are looked at in reverse. The time is looked at last. This leaves one
    // gap: a process is suspended between this line and the removal, and goes on after five minutes, while another takeover
    // is under way or has ended. One of the two, this one or the other, can then remove a lock that was just taken.
    if ((await exists(takeoverMarker(paths, dead, turn + 1))) || (await readLockRecord(marker))?.nonce !== owner.nonce || !isRecent(owner)) {
      return false;
    }
    try {
      await fs.rm(paths.lock, { force: true });
    } catch (error) {
      // Nobody can have followed yet, so this leaves no gap, and repeated failures do not pile up markers.
      await fs.rm(marker, { force: true });
      throw error;
    }
  }
  for (let passed = 0; passed < turn; passed += 1) {
    await fs.rm(takeoverMarker(paths, dead, passed), { force: true });
  }
  if (claimed) {
    await fs.rm(marker, { force: true });
  }
  return isDeadLock || current === undefined;
}

// At most one process fills a repo's pool. The lock file is created complete
// (linked from a staged file), so a contender never reads a half written owner.
// Returns null when a live process holds it. `renew` tells contenders that the
// owner is still working (see POOL_LOCK_STALE_MS) and `held` says whether the
// lock is still this owner's; `renew` and `release` leave a lock that another
// process has taken over alone, and `renew` then returns false.
export interface PoolLock {
  release: () => Promise<void>;
  renew: () => Promise<boolean>;
  held: () => Promise<boolean>;
}

export async function acquirePoolLock(paths: PoolPaths): Promise<PoolLock | null> {
  const owner: PoolLockOwner = { pid: process.pid, startedAt: new Date().toISOString(), nonce: crypto.randomBytes(8).toString('hex') };
  const staged = `${paths.lock}.${owner.nonce}.tmp`;
  await ensureDir(paths.dir);
  await fs.writeFile(staged, JSON.stringify(owner));
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await fs.link(staged, paths.lock);
        const held = async () => (await readPoolLockOwner(paths))?.nonce === owner.nonce;
        return {
          held,
          release: async () => {
            if (await held()) {
              await fs.rm(paths.lock, { force: true });
            }
          },
          renew: async () => {
            if (!(await held())) {
              return false;
            }
            // A rename over the lock: it never disappears, and no reader sees half of it.
            await atomicWrite(paths.lock, JSON.stringify({ ...owner, renewedAt: new Date().toISOString() }));
            return true;
          }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
      }
      const holder = await readLock(paths);
      if (holder === undefined) {
        // Released, or removed by a takeover, since the link above failed.
        continue;
      }
      if (poolLockLive(holder) || !(await takeOverDeadLock(paths, holder, staged, owner))) {
        return null;
      }
    }
    return null;
  } finally {
    await fs.rm(staged, { force: true });
  }
}
