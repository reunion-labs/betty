import fs from 'node:fs/promises';
import path from 'node:path';
import { SUBCODES, subcodeDetails } from './error-subcodes.js';
import { configError, gitError, validationError } from './errors.js';
import { acquireDirLock, dirSize, ensureDir, exists, isProcessAlive, isWritableDirectory, readJson, readLockOwner, removeLockIfOwner, removePath, writeJson, type LockOwner } from './fsutil.js';
import { canonicalHookPath } from './hooks-store.js';
import { rootPaths } from './paths.js';
import { acquirePoolLock, poolLockRetryable, poolPaths, purgePool } from './pool-store.js';
import { currentRepoSource, resolveRepoSource } from './registry.js';
import { repoUsesMirror } from './materialization.js';
import { rewrittenRemoteUrl } from './remote-url.js';
import { git, shellWord } from './shell.js';
import type { RepoRegistryEntry, ResolvedRepoSource } from './types.js';
import { cliName, currentNames } from './distribution.js';
import { recordedWorktreePath } from './worktree.js';

interface LastFetchEntry {
  last_fetch_at: string;
  last_fetch_status: string;
  canonical: string;
  source: string;
  source_type: string;
}

type LastFetch = Record<string, LastFetchEntry>;

const LOCK_TIMEOUT_MS = 60_000;
// The mirror lock is held across `git clone --mirror` and `git fetch`, which take minutes for a large repository, so a
// live holder keeps it this long; past that, its pid is taken to be a reused one (as for the pool's fill lock).
const LOCK_STALE_TTL_MS = 6 * 60 * 60 * 1000;

// The mirror's own fetch remote has a private name (`<slug>-source`, fixed per
// agent root by its storage slug). `origin` is deliberately left unused inside the
// mirror so worktrees can own it cleanly (see normalizeMirrorRemote).

// The timeout of the mirror lock. A holder that is still running is cloning, fetching, rebuilding or maintaining
// (`cache gc --execute`) the mirror, which can take minutes: the command can be run again once it ends, and forcing the
// lock would break the holder. A holder that is gone or unknown (it died, or released the lock, after the wait began)
// needs nothing either: the next command reclaims the lock with its first attempt. `cache unlock` is for a lock that
// stays all the same. Only in a directory that this user cannot write can no command take or reclaim the lock.
// Exported for its tests: a wait does not end on a lock that its first attempt can reclaim.
export function lockTimeoutError(dir: string, owner: LockOwner | null): Error {
  const ownerAlive = owner !== null && isProcessAlive(owner.pid);
  const directory = path.dirname(dir);
  const retryable = isWritableDirectory(directory);
  let hint = `The holder of this lock is gone or unknown. Run the command again: it reclaims the lock when it starts. Only if it times out on this lock again, run \`${cliName()} cache unlock ${path.basename(dir, '.lock')}\`; the Skill reference on locks (skills/${currentNames().skillName}/references/hooks.md) says when --force is needed.`;
  if (!retryable) {
    hint = `This user cannot write ${directory}, so the lock can neither be reclaimed nor taken. Make the directory writable, then run the command again.`;
  } else if (ownerAlive) {
    hint = `Another ${cliName()} command (pid ${owner.pid}, since ${owner.at}) holds this lock while it clones, fetches, rebuilds or maintains (cache gc --execute) the mirror, which can take minutes. Run the command again once that command ends; the lock is released then. Do not force the lock while it is running.`;
  }
  return gitError(`Timed out waiting for lock: ${dir}`, hint, { lockDir: dir, owner, ownerAlive, ...subcodeDetails(SUBCODES.lockHeld, retryable) });
}

async function acquireLock(lockDir: string): Promise<() => Promise<void>> {
  return acquireDirLock(lockDir, {
    timeoutMs: LOCK_TIMEOUT_MS,
    pollMs: 250,
    staleTtlMs: LOCK_STALE_TTL_MS,
    timeoutError: lockTimeoutError
  });
}

export function mirrorPath(root: string, repoName: string): string {
  return path.join(rootPaths(root).mirrors, `${repoName}.git`);
}

// The bare mirror is created by `git clone --mirror`, which leaves a remote
// named `origin` carrying remote.origin.mirror=true and the destructive
// remote.origin.fetch=+refs/*:refs/*. The worktree backend adds task worktrees
// off this bare repo, and every worktree inherits the mirror's shared remote
// config. git cannot remove a lower-scope multivar (remote.origin.url,
// remote.origin.fetch) from a higher scope, so a per-worktree override merges
// with -- rather than replaces -- the inherited value. Left as-is, a worktree's
// `origin` gets two URLs (the shared local source plus the per-worktree git_url):
// `git push` fans out to BOTH, silently pushing task work back into the user's
// local source, and `git remote get-url origin` reports the wrong one. The
// inherited +refs/*:refs/* refspec additionally makes `git fetch --prune` fight
// the checked-out task branch.
//
// Renaming the mirror's own remote to a private name frees `origin` so each
// worktree owns a single-URL `origin` (pointing at git_url) at worktree scope,
// exactly like an ordinary checkout. The private remote keeps safe, non-mirror
// semantics so the maintenance `git fetch --prune` only prunes
// refs/remotes/<private>/* -- never the product's own refs/heads/task/* task
// branches or refs/<slug>/* base refs. The mirror stays a valid object cache
// for task worktrees. The migration is idempotent:
// mirrors created before this change are renamed on the next ensureMirror call,
// and the function converges from every remote-name state (only origin, only
// <slug>-source, both, or neither).
//
// It runs on every ensureMirror, also for a fresh mirror, so it reads the remote
// settings once and writes only those that differ: a normalized mirror gets no
// write at all. Other writers take the mirror's config.lock too (worktree setup,
// `git branch -D` at end, a task's `git push -u`), and `git config` fails at once
// on a held lock (see prepareWorktreeMirror).
function normalizeMirrorRemote(mirror: string, mirrorRemote: string): void {
  let config = remoteConfig(mirror);
  if (config.has('remote.origin.url')) {
    if (config.has(`remote.${mirrorRemote}.url`)) {
      // Unreachable from normal flows, but a mirror could carry BOTH remotes
      // (e.g. an interrupted migration or manual edit). <slug>-source is the
      // canonical one, so drop the stray origin instead of renaming onto it --
      // `git remote rename origin <slug>-source` would fail ("remote already
      // exists"). This keeps the function idempotent from the both-remotes state.
      git(['-C', mirror, 'remote', 'remove', 'origin']);
    } else {
      // Reset the mirror clone's destructive `+refs/*:refs/*` refspec to the
      // standard remote-tracking form before renaming so `git remote rename`
      // rewrites it in place instead of emitting the harmless but noisy
      // "warning: Not updating non-default fetch refspec +refs/*:refs/*". The
      // resulting config is unchanged: rename yields
      // `+refs/heads/*:refs/remotes/<slug>-source/*`, which is asserted below anyway.
      git(['-C', mirror, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
      git(['-C', mirror, 'remote', 'rename', 'origin', mirrorRemote]);
    }
    config = remoteConfig(mirror);
  }
  // Only (re)assert safe semantics on a mirror that actually carries our remote.
  // A url-less bare dir is a corrupt state that the source-check surfaces; do not
  // fabricate a partial remote for it here.
  if (!config.has(`remote.${mirrorRemote}.url`)) {
    return;
  }
  // `--replace-all` keys count as set only with exactly the one value: it also collapses duplicates.
  const settled = (key: string, value: string) => {
    const values = config.get(key);
    return values?.length === 1 && values[0] === value;
  };
  if (!settled(`remote.${mirrorRemote}.mirror`, 'false')) {
    git(['-C', mirror, 'config', `remote.${mirrorRemote}.mirror`, 'false']);
  }
  if (!settled(`remote.${mirrorRemote}.fetch`, `+refs/heads/*:refs/remotes/${mirrorRemote}/*`)) {
    git(['-C', mirror, 'config', '--replace-all', `remote.${mirrorRemote}.fetch`, `+refs/heads/*:refs/remotes/${mirrorRemote}/*`]);
  }
  // Git LFS derives its endpoint from `origin` unless told otherwise, and the mirror has no `origin` any more: a task
  // worktree is checked out (and its LFS files smudged) before it gets an `origin` of its own, so without this the
  // checkout of an LFS repository fails with `batch request: missing protocol: "origin.git/info/lfs"`.
  if (!settled('remote.lfsdefault', mirrorRemote)) {
    git(['-C', mirror, 'config', '--replace-all', 'remote.lfsdefault', mirrorRemote]);
  }
}

// The mirror's own `remote.*` settings, every value of each key, in one Git process. Only the mirror's config file
// counts (`--local`): that is where the settings are written. Git prints a key with its section and variable name in
// lower case and its subsection (the remote name) as written; `-z` ends each entry with NUL and puts a newline between
// the key and the value, and a key written without `=` (an implicit `true`) has no newline. Exit status 1: no key.
function remoteConfig(mirror: string): Map<string, string[]> {
  const listed = git(['-C', mirror, 'config', '--local', '-z', '--get-regexp', '^remote\\.'], undefined, true);
  const config = new Map<string, string[]>();
  if (listed.status !== 0) {
    return config;
  }
  for (const entry of listed.stdout.split('\0').filter(Boolean)) {
    const newline = entry.indexOf('\n');
    const [key, value] = newline === -1 ? [entry, 'true'] : [entry.slice(0, newline), entry.slice(newline + 1)];
    config.set(key, [...(config.get(key) ?? []), value]);
  }
  return config;
}

// A damaged file reads as empty: it only says when each mirror was fetched last, so the worst a lost entry costs is
// one more fetch, and the next record writes a good file.
export async function readLastFetch(root: string): Promise<LastFetch> {
  const parsed = await readJson<unknown>(rootPaths(root).lastFetch, {}).catch(() => null);
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as LastFetch) : {};
}

// The file holds the entry of every repo, while an ensureMirror holds only the lock of its own repo, so each record is a
// read-modify-write of one entry under the file's own lock `last-fetch.json.lock` (beside the file: the names in
// cache/locks/ are repo names), held for milliseconds, with the registry lock's settings. Lock order: the mirror lock,
// then this one. A record that cannot get the lock in time is skipped; the fetch itself succeeded.
const LAST_FETCH_LOCK = { timeoutMs: 10_000, pollMs: 25, ownerlessGraceMs: 2_000, staleTtlMs: 30_000 };

async function recordLastFetch(root: string, repoName: string, entry: LastFetchEntry): Promise<void> {
  const file = rootPaths(root).lastFetch;
  const busy = new Error('last-fetch.json is locked');
  const release = await acquireDirLock(`${file}.lock`, { ...LAST_FETCH_LOCK, timeoutError: () => busy }).catch((error: unknown) => {
    if (error === busy) {
      return null;
    }
    throw error;
  });
  if (release === null) {
    return;
  }
  try {
    const metadata = await readLastFetch(root);
    metadata[repoName] = entry;
    await writeJson(file, metadata);
  } finally {
    await release();
  }
}

/** What `--seed-path` did for one repository. `reason` is set when `used` is false. */
export interface SeedReport {
  path: string;
  used: boolean;
  reason?: 'mirror-exists' | 'path-missing' | 'not-a-git-repo' | 'shallow' | 'partial' | 'clone-failed' | 'not-mirror-backed';
}

export interface EnsureMirrorOptions {
  /**
   * A local Git repository (a bare mirror or an ordinary clone) whose objects seed a mirror that does not exist yet.
   * It only saves transfer: the mirror still fetches from the registered source. Ignored when the mirror exists.
   */
  seedPath?: string;
}

export type EnsureMirrorResult = {
  mirror: string;
  lastFetchAt: string | null;
  status: string;
  /** Only with `options.seedPath`: whether the mirror was seeded, and why not when it was not. */
  seeded?: boolean;
  seed?: SeedReport;
};

// What `--reference` can borrow from a seed directory: the repository to name, or why the directory cannot seed a
// clone. A directory that passes can still fail the clone (a subdirectory of a repository, damaged objects); the
// caller falls back to a plain clone for that.
async function inspectSeed(seedDir: string): Promise<{ reference: string } | { reason: NonNullable<SeedReport['reason']> }> {
  if (!(await exists(seedDir))) {
    return { reason: 'path-missing' };
  }
  const dirs = git(['-C', seedDir, 'rev-parse', '--git-dir', '--git-common-dir'], undefined, true);
  if (dirs.status !== 0) {
    return { reason: 'not-a-git-repo' };
  }
  // A shallow repository lacks history a reference clone would then have to fetch again, one object at a time.
  if (git(['-C', seedDir, 'rev-parse', '--is-shallow-repository'], undefined, true).stdout.trim() === 'true') {
    return { reason: 'shallow' };
  }
  // A partial clone (a promisor remote, or `extensions.partialClone`) lacks the objects its filter left out; borrowing from it makes the clone fetch them one by one.
  const promisor = git(['-C', seedDir, 'config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$'], undefined, true);
  if (/^extensions\.partialclone |^remote\..*\.promisor true$/m.test(promisor.stdout)) {
    return { reason: 'partial' };
  }
  // A linked worktree keeps its objects in the repository it was added to: that one is the reference.
  const [gitDir, commonDir] = dirs.stdout.trim().split('\n').map((dir) => path.resolve(seedDir, dir));
  return { reference: gitDir === commonDir ? seedDir : commonDir };
}

// `git clone --mirror`, with the objects of `seedPath` borrowed first when it is a usable repository. --dissociate
// copies what the mirror needs and leaves no alternates behind, so the mirror never depends on the seed. A seeded clone
// that fails is removed and redone as a plain clone; only a failing plain clone is an error.
async function cloneMirror(source: ResolvedRepoSource, mirror: string, seedPath: string | undefined): Promise<SeedReport | undefined> {
  if (seedPath === undefined) {
    git(['clone', '--mirror', source.value, mirror]);
    return undefined;
  }
  const seedDir = path.resolve(seedPath);
  const seed = await inspectSeed(seedDir);
  let report: SeedReport = { path: seedDir, used: false, ...('reason' in seed ? { reason: seed.reason } : {}) };
  if ('reference' in seed) {
    const seeded = git(['clone', '--mirror', '--reference', seed.reference, '--dissociate', source.value, mirror], undefined, true);
    if (seeded.status === 0) {
      return { path: seedDir, used: true };
    }
    await removePath(mirror);
    report = { path: seedDir, used: false, reason: 'clone-failed' };
  }
  git(['clone', '--mirror', source.value, mirror]);
  return report;
}

// Runs `work` while holding `cache/locks/<repo>.lock`, the lock of everything that creates, fetches or deletes the
// mirror. The lock is not reentrant: `work` calls the unlocked functions (ensureMirrorLocked), never ensureMirror.
async function withMirrorLock<T>(root: string, repoName: string, work: () => Promise<T>): Promise<T> {
  const paths = rootPaths(root);
  await ensureDir(paths.mirrors);
  await ensureDir(paths.locks);
  await ensureDir(paths.metadata);
  const release = await acquireLock(path.join(paths.locks, `${repoName}.lock`));
  try {
    return await work();
  } finally {
    await release();
  }
}

export async function ensureMirror(
  root: string,
  repoName: string,
  source: ResolvedRepoSource,
  freshnessWindowSeconds = 300,
  options: EnsureMirrorOptions = {}
): Promise<EnsureMirrorResult> {
  return withMirrorLock(root, repoName, () => ensureMirrorLocked(root, repoName, source, freshnessWindowSeconds, options));
}

async function ensureMirrorLocked(
  root: string,
  repoName: string,
  requested: ResolvedRepoSource,
  freshnessWindowSeconds: number,
  options: EnsureMirrorOptions
): Promise<EnsureMirrorResult> {
  const mirrorRemote = rootPaths(root).storage.mirrorRemote;
  const mirror = mirrorPath(root, repoName);
  // resume and restore-repo pass the source the task recorded: its local clone may be gone since, or back.
  const source = await currentRepoSource(requested);
  // Read without the file's lock: only this repo's entry matters, and only the holder of this repo's mirror lock
  // writes it.
  const last = (await readLastFetch(root))[repoName];
  const isFresh =
    last?.last_fetch_status === 'ok' &&
    last.source === source.value &&
    Date.now() - Date.parse(last.last_fetch_at) < freshnessWindowSeconds * 1000;

  if (await exists(mirror)) {
    const bare = git(['-C', mirror, 'rev-parse', '--is-bare-repository'], undefined, true);
    if (bare.status !== 0 || bare.stdout.trim() !== 'true') {
      throw gitError(`Mirror exists but is not a bare repository: ${mirror}`);
    }
    normalizeMirrorRemote(mirror, mirrorRemote);
    const remote = git(['-C', mirror, 'remote', 'get-url', mirrorRemote], undefined, true);
    const actual = remote.status === 0 ? remote.stdout.trim() : null;
    const fromValue = actual !== null && actual === rewrittenRemoteUrl(source.value, mirror);
    // The registry entry's git_url and local_path name one repository, and local-first resolves to either, depending on
    // whether the local clone is there. A mirror cloned from the other one is the same mirror. Its remote moves only
    // towards the git_url, the identity every task of the entry shares. A remote on the local clone is pointed at the
    // git_url once that is resolved: Git LFS takes its endpoint from the remote when a worktree is checked out, so a
    // remote left on a clone that is gone fails the checkout of every new LFS file. A local clone resolved while the
    // remote is the git_url is fetched by its path, and the remote stays: tasks that recorded different clones of one
    // git_url would otherwise repoint the mirror for each other, and the next resume of one would refuse it. Pointing
    // the remote at the git_url is the one config write of a mirror in use, and it happens once.
    const fromOther =
      !fromValue &&
      actual !== null &&
      [source.git_url, source.local_path].some((other) => other !== null && other !== source.value && actual === rewrittenRemoteUrl(other, mirror));
    // The other source is then the local clone.
    const toGitUrl = fromOther && source.value === source.git_url;
    if (toGitUrl) {
      git(['-C', mirror, 'remote', 'set-url', mirrorRemote, source.value]);
    } else if (!fromValue && !fromOther) {
      throw gitError(
        'Mirror source does not match registry entry.',
        `End the tasks that use this mirror (\`${cliName()} cache inspect --json\` lists them under activeTasks) and run \`${cliName()} cache rebuild ${repoName} --execute\`, or point the mirror at the registered source with \`git -C ${shellWord(mirror)} remote set-url ${shellWord(mirrorRemote)} ${shellWord(source.git_url ?? source.value)}\`, and rerun the command (Skill reference: skills/${currentNames().skillName}/references/task-creation.md, origin checks).`,
        {
          repo: repoName,
          mirror,
          expected: source.value,
          actual: actual || null
        }
      );
    }
    const existingSeed: Pick<EnsureMirrorResult, 'seeded' | 'seed'> =
      options.seedPath === undefined
        ? {}
        : { seeded: false, seed: { path: path.resolve(options.seedPath), used: false, reason: 'mirror-exists' } };
    if (isFresh) {
      return { mirror, lastFetchAt: last.last_fetch_at, status: 'fresh', ...existingSeed };
    }
    const fetch =
      fromValue || toGitUrl
        ? git(['-C', mirror, 'fetch', '--quiet', '--prune', mirrorRemote], undefined, true)
        : git(['-C', mirror, 'fetch', '--quiet', '--prune', source.value, `+refs/heads/*:refs/remotes/${mirrorRemote}/*`], undefined, true);
    const now = new Date().toISOString();
    await recordLastFetch(root, repoName, {
      last_fetch_at: now,
      last_fetch_status: fetch.status === 0 ? 'ok' : 'failed',
      canonical: source.canonical,
      source: source.value,
      source_type: source.type
    });
    if (fetch.status !== 0) {
      return { mirror, lastFetchAt: now, status: 'stale-fetch-failed', ...existingSeed };
    }
    return { mirror, lastFetchAt: now, status: 'fetched', ...existingSeed };
  }

  const seed = await cloneMirror(source, mirror, options.seedPath);
  git(['-C', mirror, 'config', 'gc.auto', '0']);
  git(['-C', mirror, 'config', 'maintenance.auto', 'false']);
  git(['-C', mirror, 'config', 'gc.pruneExpire', 'never']);
  normalizeMirrorRemote(mirror, mirrorRemote);
  const now = new Date().toISOString();
  await recordLastFetch(root, repoName, {
    last_fetch_at: now,
    last_fetch_status: 'ok',
    canonical: source.canonical,
    source: source.value,
    source_type: source.type
  });
  return { mirror, lastFetchAt: now, status: 'initialized', ...(seed ? { seeded: seed.used, seed } : {}) };
}

export async function inspectCache(root: string): Promise<Array<Record<string, unknown>>> {
  const paths = rootPaths(root);
  const lastFetch = await readLastFetch(root);
  const active = await canonicalReferences(await activeMirrorReferences(root), reportedPath);
  if (!(await exists(paths.mirrors))) {
    return [];
  }
  const result: Array<Record<string, unknown>> = [];
  for (const entry of await fs.readdir(paths.mirrors, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.git')) {
      continue;
    }
    const repo = entry.name.replace(/\.git$/, '');
    const mirror = path.join(paths.mirrors, entry.name);
    result.push({
      repo,
      mirror,
      bytes: await dirSize(mirror),
      lastFetch: lastFetch[repo] || null,
      activeTasks: active.get(await reportedPath(mirror)) || []
    });
  }
  return result;
}

// The path with every symlink resolved, so two spellings of one directory compare equal (on a machine where /home is
// a symlink to /srv/home, a manifest written through one and a command run through the other). A path that does not
// exist is resolved through its nearest existing parent. Any other error (no permission, a symlink loop) is a refusal:
// a path left half resolved could hide a reference, and cache rebuild must then stop rather than delete.
async function canonicalPath(target: string): Promise<string> {
  try {
    return await canonicalHookPath(path.resolve(target));
  } catch (error) {
    throw unresolvablePath(target, error);
  }
}

// Making the path resolvable is the only fix offered: moving the task that records it out of tasks/ would also hide
// that task's worktrees, which still use the mirror, from the next rebuild.
function unresolvablePath(target: string, error: unknown): Error {
  return validationError(
    `Cannot resolve a path that cache rebuild has to compare: ${target}`,
    'A path that cannot be resolved might name the mirror. Fix the permission or the symlink that stops it (details.code), then retry.',
    { path: target, code: (error as NodeJS.ErrnoException).code }
  );
}

// cache inspect only reports, so a path it cannot resolve is compared as it is spelled.
async function reportedPath(target: string): Promise<string> {
  return canonicalPath(target).catch(() => path.resolve(target));
}

interface MirrorReferenceScan {
  /** Mirror path, as the manifest spells it, to the active tasks whose manifest names it. */
  refs: Record<string, string[]>;
  /** Active tasks whose manifest cannot be read: they may reference any mirror. */
  unreadableTasks: string[];
}

async function scanMirrorReferences(root: string): Promise<MirrorReferenceScan> {
  const { readManifest } = await import('./manifest.js');
  const paths = rootPaths(root);
  const scan: MirrorReferenceScan = { refs: {}, unreadableTasks: [] };
  if (!(await exists(paths.tasks))) {
    return scan;
  }
  for (const entry of await fs.readdir(paths.tasks, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.includes('.terminating-')) {
      continue;
    }
    const taskRoot = path.join(paths.tasks, entry.name);
    if (!(await exists(path.join(taskRoot, 'context', 'manifest.yaml')))) {
      continue;
    }
    let manifest;
    try {
      manifest = await readManifest(taskRoot);
    } catch {
      // cache inspect skips a corrupted manifest so the rest of the workspace is still reported (doctor and status
      // repair the task); cache rebuild refuses, because the task may use the mirror it would delete.
      scan.unreadableTasks.push(taskRoot);
      continue;
    }
    for (const repo of Object.values(manifest.repos)) {
      if (!repoUsesMirror(repo)) {
        continue;
      }
      scan.refs[repo.cache] = [...(scan.refs[repo.cache] || []), taskRoot];
    }
  }
  return scan;
}

export async function activeMirrorReferences(root: string): Promise<Record<string, string[]>> {
  return (await scanMirrorReferences(root)).refs;
}

// The referencing tasks per mirror, keyed by the mirror's path as `resolve` makes it canonical.
async function canonicalReferences(refs: Record<string, string[]>, resolve: (target: string) => Promise<string>): Promise<Map<string, string[]>> {
  const byMirror = new Map<string, string[]>();
  for (const [cache, tasks] of Object.entries(refs)) {
    const key = await resolve(cache);
    byMirror.set(key, [...(byMirror.get(key) ?? []), ...tasks]);
  }
  return byMirror;
}

// Worktrees Git has registered in the mirror that still exist on disk, other than the entries of the repo's own pool,
// which cache rebuild removes with the mirror. A registration whose directory is gone is one `git worktree prune`
// drops. `opened` is false when Git cannot open the mirror (a damaged HEAD or config): the registrations are then read
// from the files Git keeps for them (recordedWorktrees).
async function registeredWorktrees(root: string, repoName: string, mirror: string): Promise<{ worktrees: string[]; opened: boolean }> {
  if (!(await exists(mirror))) {
    return { worktrees: [], opened: true };
  }
  const listed = git(['--git-dir', mirror, 'worktree', 'list', '--porcelain'], undefined, true);
  const candidates =
    listed.status === 0
      ? listed.stdout
          .split('\n')
          .filter((line) => line.startsWith('worktree '))
          .map((line) => line.slice('worktree '.length))
          // The first entry is the mirror itself.
          .slice(1)
      : await recordedWorktrees(mirror);
  const pool = `${await canonicalPath(poolPaths(root, repoName).dir)}${path.sep}`;
  const worktrees: string[] = [];
  for (const candidate of candidates) {
    if ((await worktreeExists(candidate)) && !(await canonicalPath(candidate)).startsWith(pool)) {
      worktrees.push(candidate);
    }
  }
  return { worktrees, opened: listed.status === 0 };
}

// Only a worktree that is missing is gone. Any other error (a directory this user cannot enter, a symlink loop) leaves
// open whether it is still there and still needs the mirror, so the rebuild stops on it as canonicalPath does.
async function worktreeExists(candidate: string): Promise<boolean> {
  try {
    await fs.stat(candidate);
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code as string)) {
      return false;
    }
    throw unresolvablePath(candidate, error);
  }
}

// Each registration `worktrees/<name>` of a mirror keeps the path of its worktree's `.git` file in `gitdir` (absolute,
// or relative to the registration). A registration without a readable `gitdir` stands for itself: nothing says where
// its worktree is.
async function recordedWorktrees(mirror: string): Promise<string[]> {
  const registrations = path.join(mirror, 'worktrees');
  const worktrees: string[] = [];
  for (const name of await fs.readdir(registrations).catch(() => [] as string[])) {
    const registration = path.join(registrations, name);
    const gitdir = (await fs.readFile(path.join(registration, 'gitdir'), 'utf8').catch(() => '')).trim();
    worktrees.push(gitdir === '' ? registration : recordedWorktreePath(registration, gitdir));
  }
  return worktrees;
}

interface RestorePointReference {
  taskRoot: string;
  repo: string;
  id: string;
  state: string;
}

// A worktree restore point bundles only the commits that no remote-tracking ref has and leaves the task branch and
// the rest in the mirror, so every point that can still be restored (removed, or caught in removing or restoring;
// `--restore-point` can name an older one) keeps its mirror in use. A standalone clone's point is self-contained, and a
// point that cannot be read cannot be restored either.
async function restorePointReferences(root: string, repoName: string, mirror: string): Promise<RestorePointReference[]> {
  const { isRestorePointId, readRestorePoint, restorePointsRoot } = await import('./restore-points.js');
  const paths = rootPaths(root);
  const target = await canonicalPath(mirror);
  const references: RestorePointReference[] = [];
  if (!(await exists(paths.tasks))) {
    return references;
  }
  for (const entry of await fs.readdir(paths.tasks, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.includes('.terminating-')) {
      continue;
    }
    const taskRoot = path.join(paths.tasks, entry.name);
    const ids = (await fs.readdir(path.join(restorePointsRoot(taskRoot), repoName)).catch(() => [] as string[])).filter(isRestorePointId).sort();
    for (const id of ids) {
      const point = await readRestorePoint(taskRoot, repoName, id).catch(() => null);
      if (
        point?.backend === 'worktree' &&
        ['removed', 'removing', 'restoring'].includes(point.state) &&
        (await canonicalPath(point.manifestEntry.cache)) === target
      ) {
        references.push({ taskRoot, repo: repoName, id, state: point.state });
      }
    }
  }
  return references;
}

// Everything that still needs the mirror: cache rebuild deletes it only when every list is empty, and every refusal
// carries all of them.
async function assertMirrorUnused(root: string, repoName: string, mirror: string): Promise<void> {
  const scan = await scanMirrorReferences(root);
  const registered = await registeredWorktrees(root, repoName, mirror);
  const users = {
    activeTasks: (await canonicalReferences(scan.refs, canonicalPath)).get(await canonicalPath(mirror)) ?? [],
    unreadableTasks: scan.unreadableTasks,
    restorePoints: await restorePointReferences(root, repoName, mirror),
    worktrees: registered.worktrees
  };
  if (users.activeTasks.length > 0) {
    throw validationError(`Mirror is still referenced by active tasks: ${repoName}`, `End the tasks in details.activeTasks first (\`${cliName()} cache inspect --json\` lists them).`, users);
  }
  if (users.unreadableTasks.length > 0) {
    throw validationError(
      `Cannot tell whether these tasks use the mirror of ${repoName}: their manifests cannot be read.`,
      `Repair the manifest of each task in details.unreadableTasks (\`${cliName()} status <task> --json\` and \`${cliName()} doctor <task> --json\` name the error), then retry. Keep each task in tasks/ until then: its worktrees may use this mirror, and the rebuild cannot see a task taken out of tasks/.`,
      users
    );
  }
  if (users.restorePoints.length > 0) {
    throw validationError(
      `Mirror is still needed by restore points of removed repositories: ${repoName}`,
      `Each restore point in details.restorePoints keeps its task branch in this mirror. Restore the repository (\`${cliName()} restore-repo <task> --repo ${repoName} --json\`) or end the task, then retry.`,
      users
    );
  }
  if (users.worktrees.length > 0) {
    throw validationError(
      `Mirror still has worktrees: ${repoName}`,
      registered.opened
        ? `Each path in details.worktrees is a worktree of this mirror that no active task names; deleting the mirror would break it. Remove the ones you no longer need (\`git --git-dir ${shellWord(mirror)} worktree remove <path>\`), then retry.`
        : `Git cannot open this mirror, so git worktree remove cannot either. Each path in details.worktrees is a worktree of the mirror that no active task names, or, inside ${path.join(mirror, 'worktrees')}, a registration whose worktree is unknown. Delete the ones you no longer need by hand, then retry.`,
      users
    );
  }
}

export async function unlockCache(
  root: string,
  repoName: string,
  options: { force?: boolean } = {}
): Promise<Record<string, unknown>> {
  const paths = rootPaths(root);
  const lockDir = path.join(paths.locks, `${repoName}.lock`);
  if (!(await exists(lockDir))) {
    return { repo: repoName, lockDir, removed: false, reason: 'no-lock' };
  }
  const owner = await readLockOwner(lockDir);
  const alive = owner ? isProcessAlive(owner.pid) : false;
  if (alive && !options.force) {
    throw validationError(
      `Cache lock owner is still alive: ${repoName}`,
      'Pass --force after confirming the owner process is gone, or wait for the owner to release the lock.',
      { repo: repoName, lockDir, owner }
    );
  }
  if (options.force) {
    await fs.rm(lockDir, { recursive: true, force: true });
    return { repo: repoName, lockDir, removed: true, owner, forced: true };
  }
  // The owner was judged gone; remove the lock only while that owner still holds it (see removeLockIfOwner): the
  // next command may have reclaimed it and be working under it now.
  if (!(await removeLockIfOwner(lockDir, owner))) {
    return { repo: repoName, lockDir, removed: false, reason: 'owner-changed', owner: await readLockOwner(lockDir), forced: false };
  }
  return { repo: repoName, lockDir, removed: true, owner, forced: false };
}

export async function rebuildCache(
  root: string,
  repoName: string,
  entry: RepoRegistryEntry,
  execute: boolean
): Promise<Record<string, unknown>> {
  const mirror = mirrorPath(root, repoName);
  const source = await resolveRepoSource(repoName, entry);
  if (!execute) {
    await assertMirrorUnused(root, repoName, mirror);
    return { repo: repoName, mirror, source, dryRun: true };
  }
  // The check and the deletion happen under the mirror lock. A start writes its manifest before it asks for the
  // mirror: one that has not written it yet waits for this lock and then gets the new mirror, one that has is named
  // by its manifest and makes the check refuse.
  return withMirrorLock(root, repoName, async () => {
    await assertMirrorUnused(root, repoName, mirror);
    // A pool fill fetches into the mirror and adds worktrees to it under the pool's own lock, not the mirror lock, so
    // that lock is held too while the mirror is replaced. The first fill of a repo makes its pool directory, so a repo
    // without one is no exception; the directory the lock makes for it is removed again afterwards (below).
    const pool = poolPaths(root, repoName);
    const hadPool = await exists(pool.dir);
    const fill = await acquirePoolLock(pool);
    if (fill === null) {
      const retryable = await poolLockRetryable(pool);
      throw validationError(
        `A pool fill of ${repoName} is running.`,
        retryable
          ? `Wait until it ends (\`${cliName()} pool status ${repoName} --json\` shows fill.running), then retry.`
          : `The fill that held the lock is gone, and an interrupted takeover of its lock blocks every later one. Check that no fill runs (\`${cliName()} pool status ${repoName} --json\` shows fill.running), delete ${pool.lock}, then retry.`,
        { repo: repoName, pool: pool.dir, ...subcodeDetails(SUBCODES.lockHeld, retryable) }
      );
    }
    try {
      // Pool entries are worktrees of this mirror and cannot outlive it.
      await purgePool(pool, mirror);
      await removePath(mirror);
      const fetched = await ensureMirrorLocked(root, repoName, source, 0, {});
      return { repo: repoName, mirror, dryRun: false, fetched };
    } finally {
      await fill.release();
      if (!hadPool) {
        // Only while it is empty: a fill that started once the lock was released keeps its directory.
        await fs.rmdir(pool.dir).catch(() => undefined);
      }
    }
  });
}

// `cache gc --execute` runs these two tasks of `git maintenance run` on a mirror, twice. Neither drops an object:
// loose-objects first deletes the loose copies of objects that are already in a pack (`git prune-packed`), then packs
// the loose objects, reachable or not, into a new pack; incremental-repack writes a multi-pack-index, deletes only the
// packs whose every object is in a newer pack, and repacks small packs into a larger one. Each task completes on its
// next run what its run prepared (the loose copies of the objects it packed, the packs it repacked), hence two runs.
// Nothing prunes, and the mirror's gc.auto=0, maintenance.auto=false and gc.pruneExpire=never stay as they are.
const MAINTENANCE_TASKS = ['loose-objects', 'incremental-repack'];
const MAINTENANCE_RUNS = 2;
// The Git these tasks need, as major * 1000 + minor.
const MAINTENANCE_MIN_GIT = 2030;
// `git maintenance run` holds objects/maintenance.lock, and while another holds it, it exits 0 without doing anything.
// Without --quiet it says so in a warning that names the lock as <objects directory>/maintenance, in every language.
const MAINTENANCE_LOCK_WARNING = /\/objects\/maintenance\b/;

/** `git count-objects -v` of a mirror, sizes in bytes, and whether it has a multi-pack-index. */
export interface MirrorObjects {
  looseObjects: number;
  looseBytes: number;
  packedObjects: number;
  packs: number;
  packBytes: number;
  prunePackable: number;
  garbage: number;
  garbageBytes: number;
  multiPackIndex: boolean;
}

export type MirrorMaintenance =
  | { status: 'done'; after: MirrorObjects | null }
  | { status: 'skipped'; reason: 'mirror-locked'; owner: LockOwner | null }
  | { status: 'skipped'; reason: 'fill-running' }
  | { status: 'skipped'; reason: 'maintenance-running'; lock: string }
  | { status: 'failed'; exitCode: number; error: string };

// Null when Git cannot read the directory as a repository. Git prints every field, in KiB for the sizes.
async function countObjects(mirror: string): Promise<MirrorObjects | null> {
  const counted = git(['--git-dir', mirror, 'count-objects', '-v'], undefined, true);
  if (counted.status !== 0) {
    return null;
  }
  const field = Object.fromEntries(counted.stdout.split('\n').map((line) => line.split(': ')));
  const count = (name: string) => Number(field[name]);
  return {
    looseObjects: count('count'),
    looseBytes: count('size') * 1024,
    packedObjects: count('in-pack'),
    packs: count('packs'),
    packBytes: count('size-pack') * 1024,
    prunePackable: count('prune-packable'),
    garbage: count('garbage'),
    garbageBytes: count('size-garbage') * 1024,
    multiPackIndex: await exists(path.join(mirror, 'objects', 'pack', 'multi-pack-index'))
  };
}

// The Git on PATH, as `git version` names it, and whether it has the maintenance tasks; null when it prints no version.
function maintenanceGit(): { gitVersion: string | null; supported: boolean } {
  const version = /^git version (\d+)\.(\d+)\S*/.exec(git(['version'], undefined, true).stdout);
  if (version === null) {
    return { gitVersion: null, supported: false };
  }
  return { gitVersion: version[0].slice('git version '.length), supported: Number(version[1]) * 1000 + Number(version[2]) >= MAINTENANCE_MIN_GIT };
}

// Maintenance of one mirror under its lock, which every clone, fetch and rebuild of the repo takes. It does not wait for
// another holder: a mirror whose lock is held is skipped, as is one whose pool is being filled (a fill fetches into the
// mirror under the pool's lock, which is held too while maintenance runs, as cache rebuild --execute does).
async function maintainMirror(root: string, repoName: string, mirror: string): Promise<MirrorMaintenance> {
  const busy = new Error('mirror locked');
  let holder: LockOwner | null = null;
  const release = await acquireDirLock(path.join(rootPaths(root).locks, `${repoName}.lock`), {
    timeoutMs: 0,
    pollMs: 50,
    staleTtlMs: LOCK_STALE_TTL_MS,
    timeoutError: (_dir, owner) => {
      holder = owner;
      return busy;
    }
  }).catch((error: unknown) => {
    if (error === busy) {
      return null;
    }
    throw error;
  });
  if (release === null) {
    return { status: 'skipped', reason: 'mirror-locked', owner: holder };
  }
  try {
    const pool = poolPaths(root, repoName);
    const hadPool = await exists(pool.dir);
    const fill = await acquirePoolLock(pool);
    if (fill === null) {
      return { status: 'skipped', reason: 'fill-running' };
    }
    try {
      // A mirror whose objects/maintenance.lock is held is skipped, not reported done: another git maintenance runs on
      // it, or one that was killed left the lock (the git child of a killed cache gc --execute goes on running). It is
      // looked for before each run, and in the warning of a run that found it taken meanwhile. core.multiPackIndex=true
      // because incremental-repack skips itself, with exit 0, when a config turns the multi-pack-index off.
      const lock = path.join(mirror, 'objects', 'maintenance.lock');
      // One `git maintenance run` of these tasks: null when it ran, else why the mirror is not maintained.
      const maintain = async (tasks: string[]): Promise<MirrorMaintenance | null> => {
        if (await exists(lock)) {
          return { status: 'skipped', reason: 'maintenance-running', lock };
        }
        const ran = git(['--git-dir', mirror, '-c', 'core.multiPackIndex=true', 'maintenance', 'run', '--no-quiet', ...tasks.map((task) => `--task=${task}`)], undefined, true);
        if (ran.status !== 0) {
          return { status: 'failed', exitCode: ran.status, error: ran.stderr.trim() };
        }
        return MAINTENANCE_LOCK_WARNING.test(ran.stderr) ? { status: 'skipped', reason: 'maintenance-running', lock } : null;
      };
      // incremental-repack fails on a mirror that has no pack file ("no pack files to index"), and Git 2.47 runs the
      // tasks of one run in the reverse of the order of --task, so it comes before loose-objects here. A mirror has no
      // pack when it was cloned from a local source whose objects are all loose (a repository made on this machine and
      // never packed) or from an empty repository. So such a mirror gets loose-objects alone first, which packs its
      // loose objects; one that still has no pack then has no object of its own, and nothing is left to maintain.
      if ((await countObjects(mirror))?.packs === 0) {
        const stopped = await maintain(['loose-objects']);
        if (stopped !== null) {
          return stopped;
        }
        const packed = await countObjects(mirror);
        if (packed?.packs === 0) {
          return { status: 'done', after: packed };
        }
      }
      for (let run = 0; run < MAINTENANCE_RUNS; run += 1) {
        const stopped = await maintain(MAINTENANCE_TASKS);
        if (stopped !== null) {
          return stopped;
        }
      }
      return { status: 'done', after: await countObjects(mirror) };
    } finally {
      await fill.release();
      if (!hadPool) {
        // Only while it is empty, as after cache rebuild --execute.
        await fs.rmdir(pool.dir).catch(() => undefined);
      }
    }
  } finally {
    await release();
  }
}

// What to do about each kind of mirror `cache gc --execute` did not maintain, in the order the hint gives them.
const MAINTENANCE_ADVICE: Array<[string, string]> = [
  ['mirror-locked', 'Another command holds the lock of a mirror-locked mirror: wait for it to end.'],
  ['fill-running', 'A pool fill runs for a fill-running mirror: wait for it to end.'],
  [
    'maintenance-running',
    'A maintenance-running mirror has the Git lock file its maintenance.lock names: another git maintenance holds it, or one that was killed left it; once no git maintenance process runs on that mirror, remove the file.'
  ],
  ['failed', "A failed mirror has Git's stderr in its maintenance.error: fix what it reports."]
];

// The message of `cache gc --execute`, counted from the outcome of each mirror, and a hint that names the mirrors left
// in the command to run again (null when every mirror was maintained).
function maintenanceSummary(maintained: Array<{ repo: string; maintenance: MirrorMaintenance }>): { message: string; hint: string | null } {
  const done = maintained.filter((entry) => entry.maintenance.status === 'done').length;
  const failed = maintained.filter((entry) => entry.maintenance.status === 'failed').length;
  const message = `Maintained ${done} of ${maintained.length} mirror${maintained.length === 1 ? '' : 's'} without pruning any Git object (${maintained.length - done - failed} skipped, ${failed} failed); mirrors[].maintenance has the outcome of each.`;
  const left = maintained.filter((entry) => entry.maintenance.status !== 'done');
  if (left.length === 0) {
    return { message, hint: null };
  }
  const reasons = new Set<string>(left.map(({ maintenance }) => (maintenance.status === 'skipped' ? maintenance.reason : maintenance.status)));
  const advice = MAINTENANCE_ADVICE.filter(([reason]) => reasons.has(reason)).map(([, text]) => text);
  const names = left.map((entry) => shellWord(entry.repo)).join(' ');
  return { message, hint: `${advice.join(' ')} Then run \`${cliName()} cache gc ${names} --execute --json\`.` };
}

// `cache gc [<repo>...]`: each mirror's loose objects and packs; with `execute`, non-destructive maintenance of each,
// one at a time. The fields `destructivePrune`, `mirrors` (the entries of cache inspect) and `message` are kept, and
// without `execute` the message is the one cache gc always printed; what `--execute` would do is in `hint`.
export async function cacheGc(root: string, options: { execute?: boolean; repos?: string[] } = {}): Promise<Record<string, unknown>> {
  const execute = options.execute === true;
  const repos = [...new Set(options.repos ?? [])];
  const inspected = await inspectCache(root);
  const missing = repos.filter((repo) => !inspected.some((entry) => entry.repo === repo));
  if (missing.length > 0) {
    throw validationError(`No mirror in the cache for: ${missing.join(', ')}`, `\`${cliName()} cache inspect --json\` lists the mirrors.`, {
      missing,
      mirrors: inspected.map((entry) => entry.repo)
    });
  }
  const support = maintenanceGit();
  const gitName = support.gitVersion ?? 'unknown';
  const named = repos.map((repo) => ` ${shellWord(repo)}`).join('');
  if (execute && !support.supported) {
    throw gitError(
      `cache gc --execute needs Git 2.30 or later for git maintenance; the Git on PATH is ${gitName}.`,
      `Put Git 2.30 or later first on PATH, then run \`${cliName()} cache gc${named} --execute --json\`.`,
      { gitVersion: support.gitVersion }
    );
  }
  const mirrors: Array<Record<string, unknown>> = [];
  const maintained: Array<{ repo: string; maintenance: MirrorMaintenance }> = [];
  for (const entry of repos.length > 0 ? inspected.filter((item) => repos.includes(item.repo as string)) : inspected) {
    const objects = await countObjects(entry.mirror as string);
    if (!execute) {
      mirrors.push({ ...entry, objects });
      continue;
    }
    const maintenance = await maintainMirror(root, entry.repo as string, entry.mirror as string);
    maintained.push({ repo: entry.repo as string, maintenance });
    mirrors.push({ ...entry, objects, maintenance });
  }
  const { message, hint } = execute
    ? maintenanceSummary(maintained)
    : {
        message: 'Phase 1 cache gc is conservative and does not prune Git objects.',
        hint: support.supported
          ? `\`${cliName()} cache gc${named} --execute --json\` packs the loose objects and repacks the small packs of each mirror listed, under its mirror lock; it never prunes a Git object.`
          : `cache gc --execute needs Git 2.30 or later; the Git on PATH is ${gitName}. Put Git 2.30 or later first on PATH, then run \`${cliName()} cache gc${named} --execute --json\`.`
      };
  const result = {
    destructivePrune: false,
    dryRun: !execute,
    mirrors,
    maintenance: { tasks: [...MAINTENANCE_TASKS], runs: MAINTENANCE_RUNS, ...support },
    message,
    hint
  };
  // Once every mirror was attempted, a failed maintenance fails the command (a skipped one does not), as a failed Git
  // operation on a mirror does elsewhere; the result it would have returned is the error's details.
  const failed = maintained.filter((entry) => entry.maintenance.status === 'failed').map((entry) => entry.repo);
  if (failed.length > 0) {
    throw gitError(
      `cache gc --execute: the maintenance of ${failed.length} of ${maintained.length} mirror${maintained.length === 1 ? '' : 's'} failed (${failed.join(', ')}); error.details holds the whole result, mirrors[].maintenance the outcome of each.`,
      // Not null: a failed mirror is one of those the hint names.
      hint as string,
      result
    );
  }
  return result;
}

export async function fetchRegisteredCache(
  root: string,
  repoName: string,
  entry: RepoRegistryEntry
): Promise<Record<string, unknown>> {
  if (!entry) {
    throw configError(`Repo not registered: ${repoName}`);
  }
  return ensureMirror(root, repoName, await resolveRepoSource(repoName, entry), 0);
}
