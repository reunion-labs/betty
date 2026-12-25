import fs from 'node:fs/promises';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { configError, gitError } from './errors.js';
import { resolvedGitPath } from './git-state.js';
import { rewrittenRemoteUrl } from './remote-url.js';
import { git, lastOutput, run, type RunResult } from './shell.js';

async function realpathOrSelf(value: string): Promise<string> {
  try {
    return await fs.realpath(value);
  } catch {
    return value;
  }
}

function readCommonDir(repoPath: string): RunResult {
  return git(['rev-parse', '--git-common-dir'], repoPath, true);
}

function commonDirFrom(repoPath: string, result: RunResult): string | null {
  return result.status === 0 && result.stdout.trim() ? resolvedGitPath(repoPath, result.stdout.trim()) : null;
}

// Doctor passes the `git rev-parse --git-common-dir` result it already has as
// `commonDir`, and the readWorktreeHooksPath and worktreeHooksPath results as
// `hooksPath` and `expected`; other callers let these helpers ask Git.
export async function repoCommonDir(repoPath: string, commonDir = readCommonDir(repoPath)): Promise<string | null> {
  const resolved = commonDirFrom(repoPath, commonDir);
  return resolved === null ? null : realpathOrSelf(resolved);
}

export async function worktreeCommonDirMatches(repoPath: string, expectedMirror: string): Promise<boolean> {
  return (await repoCommonDir(repoPath)) === (await realpathOrSelf(expectedMirror));
}

export function worktreeHooksPath(repoPath: string, commonDir = readCommonDir(repoPath)): string {
  return path.join(commonDirFrom(repoPath, commonDir) ?? path.join(repoPath, '.git'), 'hooks');
}

export function readWorktreeHooksPath(repoPath: string): RunResult {
  return git(['config', '--worktree', '--get', 'core.hooksPath'], repoPath, true);
}

export async function worktreeHooksPathMatches(
  repoPath: string,
  hooksPath = readWorktreeHooksPath(repoPath),
  expected?: string
): Promise<boolean> {
  if (hooksPath.status !== 0) {
    return false;
  }
  return (await realpathOrSelf(hooksPath.stdout.trim())) === (await realpathOrSelf(expected ?? worktreeHooksPath(repoPath)));
}

export function worktreeIsNotBare(repoPath: string): boolean {
  const bare = git(['rev-parse', '--is-bare-repository'], repoPath, true);
  return bare.status === 0 && bare.stdout.trim() === 'false';
}

// The config is only written while it is not set yet: a pool fill running in the
// background and a foreground start share the mirror's config file, and two
// writers collide on its lock file even when they write the same value.
export function prepareWorktreeMirror(mirror: string): void {
  const enabled = git(['--git-dir', mirror, 'config', '--get', 'extensions.worktreeConfig'], undefined, true);
  if (enabled.status !== 0 || enabled.stdout.trim() !== 'true') {
    git(['--git-dir', mirror, 'config', 'extensions.worktreeConfig', 'true']);
  }
  git(['--git-dir', mirror, 'worktree', 'prune']);
}

export function configureWorktreeRepo(repoName: string, repoPath: string, origin: string): void {
  git(['config', '--worktree', 'core.bare', 'false'], repoPath);
  git(['config', '--worktree', 'remote.origin.url', origin], repoPath);
  git(['config', '--worktree', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], repoPath);
  git(['config', '--worktree', 'remote.origin.mirror', 'false'], repoPath);
  // The mirror points Git LFS at its own remote for the checkout (cache.ts); once the worktree has an `origin`, later
  // LFS commands in it (`git lfs pull`, the smudge of a branch switch) go to that origin, as they did before.
  git(['config', '--worktree', 'remote.lfsdefault', 'origin'], repoPath);
  const hooksPath = worktreeHooksPath(repoPath);
  // The mirror's default hooks directory is created by Git's init template, but a
  // host configured with an empty `init.templateDir` produces a mirror without a
  // `hooks/` directory. Ensure it exists before pointing `core.hooksPath` at it so
  // the configured path always resolves to a real directory.
  mkdirSync(hooksPath, { recursive: true });
  git(['config', '--worktree', 'core.hooksPath', hooksPath], repoPath);
  const actualOrigin = git(['remote', 'get-url', 'origin'], repoPath).stdout.trim();
  if (actualOrigin !== rewrittenRemoteUrl(origin, repoPath)) {
    throw configError(`Origin mismatch after worktree checkout for ${repoName}`, undefined, {
      expected: origin,
      actual: actualOrigin
    });
  }
}

// Every worktree betty creates, a task's and a pool entry, is added with
// these arguments (addWorktreeAtCommit and addPoolWorktree below), so this is the
// one place that turns on Git parallel checkout. `worktree add` populates the
// tree with a `reset --hard` child process that inherits `-c` values;
// checkoutWorkers is always passed, 1 included, so a user-level
// `checkout.workers` in Git config never overrides the root config.
function worktreeAddArgs(mirror: string, checkoutWorkers: number): string[] {
  return ['-c', `checkout.workers=${checkoutWorkers}`, '--git-dir', mirror, 'worktree', 'add'];
}

export function addWorktreeAtCommit(options: {
  mirror: string;
  repoName: string;
  repoPath: string;
  taskBranch: string;
  sha: string;
  origin: string;
  resetBranch: boolean;
  checkoutWorkers: number;
}): void {
  prepareWorktreeMirror(options.mirror);
  const worktreeAdd = worktreeAddArgs(options.mirror, options.checkoutWorkers);
  if (options.resetBranch) {
    // `worktree add -B` creates the branch before it checks out the tree, and a
    // checkout that fails then (a smudge or LFS filter, a full disk) leaves the
    // branch without a worktree. A branch created here holds only the start
    // commit, so it is deleted again: the mirror keeps no trace of the checkout,
    // and end plans the repo as never created instead of blocking on it.
    const newBranch = git(['--git-dir', options.mirror, 'rev-parse', '--verify', '--quiet', `refs/heads/${options.taskBranch}`], undefined, true).status !== 0;
    try {
      git([...worktreeAdd, '-B', options.taskBranch, options.repoPath, options.sha]);
    } catch (error) {
      if (newBranch) {
        git(['--git-dir', options.mirror, 'branch', '-D', options.taskBranch], undefined, true);
      }
      throw error;
    }
  } else {
    git([...worktreeAdd, options.repoPath, options.taskBranch]);
  }
  configureWorktreeRepo(options.repoName, options.repoPath, options.origin);
}

// A pre-warmed pool entry: the same fully checked out and configured worktree as
// a task gets, but detached, because it has no task branch yet.
export function addPoolWorktree(options: {
  mirror: string;
  repoName: string;
  worktreePath: string;
  sha: string;
  origin: string;
  checkoutWorkers: number;
}): void {
  prepareWorktreeMirror(options.mirror);
  git([...worktreeAddArgs(options.mirror, options.checkoutWorkers), '--detach', options.worktreePath, options.sha]);
  configureWorktreeRepo(options.repoName, options.worktreePath, options.origin);
}

// Rewrites the index with fresh stat data. Right after a checkout most entries
// are racily clean, and the first `git status` would otherwise re-hash them.
export function refreshWorktreeIndex(worktreePath: string): void {
  git(['-c', 'core.fsmonitor=false', 'update-index', '-q', '--refresh'], worktreePath);
}

// Updates an existing worktree to another commit by rewriting only the files
// that differ; the head stays detached.
export function switchWorktreeDetached(worktreePath: string, sha: string, checkoutWorkers: number): void {
  git(['-c', `checkout.workers=${checkoutWorkers}`, '-c', 'core.fsmonitor=false', 'checkout', '-q', '--detach', sha], worktreePath);
}

export function switchWorktreeToBranch(worktreePath: string, branch: string, sha: string): void {
  git(['checkout', '-q', '-B', branch, sha], worktreePath);
}

// `git worktree move` renames the directory and then rewrites the worktree's
// gitdir file in the mirror. A `git worktree prune` that runs in between sees a
// worktree whose directory is gone and removes its administrative directory:
// with six prune loops running, 5 of 600 moved worktrees were lost that way.
// Prune skips locked worktrees, so the move runs under a lock, which also keeps
// a killed move repairable (`git worktree repair`). The lock reason says whose
// lock it is: a process killed before the unlock leaves the lock behind, and
// whoever finds it later can tell from the reason that the owner is gone.
// `beforeUnlock` runs once the worktree has moved, still under the lock.
export function moveWorktree(mirror: string, from: string, to: string, lockReason: string, beforeUnlock?: () => void): void {
  // Like mv, `git worktree move` moves into a directory that exists, which would be the wrong place.
  if (existsSync(to)) {
    throw gitError(`Cannot move a worktree onto a path that exists: ${to}`, undefined, { from, to });
  }
  git(['--git-dir', mirror, 'worktree', 'lock', '--reason', lockReason, from]);
  let at = from;
  try {
    git(['--git-dir', mirror, 'worktree', 'move', '-f', '-f', from, to]);
    at = to;
    beforeUnlock?.();
  } finally {
    unlockWorktree(mirror, at);
  }
}

export interface WorktreeSubmodules {
  /** Where Git keeps the submodule repositories of this worktree, `<mirror>/worktrees/<name>/modules`. */
  modules: string;
  /** The `git submodule status --recursive` lines of the submodules that are checked out. */
  checkedOut: string[];
  /** The gitlinks of the worktree's index that hold a repository, relative to the worktree; Git counts these. */
  gitlinks: string[];
}

// Git refuses to move (or remove) a linked worktree that holds submodule repositories, also with `-f -f`: it does
// when the worktree's own `modules/` directory exists, which `git submodule deinit` leaves behind, or else when a
// gitlink of its index holds a repository (`<path>/.git` is one, or a gitfile that names one), registered in
// .gitmodules or not. These are the same two checks, so that a caller can refuse before it starts a move that would
// fail. A rename and `git worktree repair` instead would break the relative paths that tie each submodule to its
// repository under `modules/`. Null when neither check finds anything.
export function worktreeSubmodules(worktreePath: string): WorktreeSubmodules | null {
  const modules = resolvedGitPath(worktreePath, git(['rev-parse', '--git-path', 'modules'], worktreePath).stdout.trim());
  const gitlinks = populatedGitlinks(worktreePath);
  if (!statSync(modules, { throwIfNoEntry: false })?.isDirectory() && gitlinks.length === 0) {
    return null;
  }
  // ' ' and '+' mark a checked-out submodule, '-' one that is not; 'U' marks a conflict whether or not the submodule is
  // checked out. `git submodule status` fails on a gitlink that .gitmodules does not register.
  const checkedOut = git(['submodule', 'status', '--recursive'], worktreePath, true)
    .stdout.split('\n')
    .filter((line) => /^[ +]/.test(line));
  return { modules, checkedOut, gitlinks };
}

// The index of a large repo is far beyond the default output limit.
const LS_FILES_ARGS = ['ls-files', '--stage', '-z'];
const LS_FILES_MAX_BUFFER_BYTES = 1024 * 1024 * 1024;

// The gitlinks of a worktree's index (relative paths) whose path holds a repository, registered in .gitmodules or not.
// A failure throws.
function populatedGitlinks(worktreePath: string): string[] {
  return gitlinksHoldingRepository(worktreePath, run('git', LS_FILES_ARGS, { cwd: worktreePath, maxBufferBytes: LS_FILES_MAX_BUFFER_BYTES }).stdout);
}

// The same gitlinks of a worktree or a clone for end's plan, which reports a failed `git ls-files` as a block instead
// of failing the plan: thrown from the final check after archival, the failure would leave the moved protected files
// in the staging directory.
export function listPopulatedGitlinks(checkoutPath: string): { gitlinks: string[]; error: Record<string, unknown> | null } {
  const result = run('git', LS_FILES_ARGS, { cwd: checkoutPath, maxBufferBytes: LS_FILES_MAX_BUFFER_BYTES, allowFailure: true });
  if (result.status !== 0) {
    // What a failed listing printed may be most of a large index.
    return {
      gitlinks: [],
      error: { command: `git ${LS_FILES_ARGS.join(' ')}`, status: result.status, stderr: lastOutput(result.stderr).text, stdout: lastOutput(result.stdout).text }
    };
  }
  return { gitlinks: gitlinksHoldingRepository(checkoutPath, result.stdout), error: null };
}

function gitlinksHoldingRepository(checkoutPath: string, index: string): string[] {
  // Every stage counts, as for Git: a conflicted gitlink has no stage 0.
  const gitlinks = new Set<string>();
  for (const record of index.split('\0')) {
    const gitlink = /^160000 [0-9a-f]+ \d\t(.*)$/s.exec(record);
    if (gitlink) {
      gitlinks.add(gitlink[1]);
    }
  }
  return [...gitlinks].filter((gitlink) => holdsRepository(checkoutPath, gitlink));
}

// Whether the path of a submodule, relative to the checkout, holds a repository as Git tests it: `<path>/.git` is a
// repository, or a gitfile that names one.
export function holdsRepository(checkoutPath: string, submodulePath: string): boolean {
  const dotGit = path.join(checkoutPath, submodulePath, '.git');
  return existsSync(dotGit) && git(['rev-parse', '--resolve-git-dir', dotGit], checkoutPath, true).status === 0;
}

export interface LockedWorktree {
  path: string;
  reason: string;
}

export interface WorktreeRecord {
  /** The worktree's administrative directory in the mirror, `<mirror>/worktrees/<name>`. */
  admin: string;
  /** Where Git has the worktree registered, which need not exist. */
  path: string;
  /** The reason of its lock, or null when it is not locked. */
  lock: string | null;
}

// Since Git 2.48 a linked worktree can be recorded with relative paths (`git worktree add --relative-paths`, or the
// configuration `worktree.useRelativePaths`), in two files: `worktrees/<name>/gitdir` holds the path of the worktree's
// `.git` file relative to `worktrees/<name>`, and the `gitdir:` line of the worktree's `.git` file holds the path of
// `worktrees/<name>` relative to the worktree (write_worktree_linking_files in Git's worktree.c; its documentation
// still says "absolute path" for the first and names no base for either). Git works the path out between the real
// paths of both directories, so it is resolved against the real path of the directory the file is in, which differs
// from the path the caller holds when a link on the way changes the depth. An absolute path stays as written.
function resolveLinkedPath(directory: string, recorded: string): string {
  if (path.isAbsolute(recorded)) {
    return recorded;
  }
  let real = directory;
  try {
    real = realpathSync(directory);
  } catch {
    // A directory that is gone has no real path; the lexical one is the best answer left.
  }
  return path.resolve(real, recorded);
}

/** The worktree directory a `worktrees/<name>/gitdir` record names (the content of the file, `<worktree>/.git`). */
export function recordedWorktreePath(admin: string, gitdir: string): string {
  return path.dirname(resolveLinkedPath(admin, gitdir.trim()));
}

/** The administrative directory the `gitdir:` line of a worktree's `.git` file names, or null when there is none. */
export function gitfileAdminDirectory(worktree: string, gitfile: string): string | null {
  const recorded = /^gitdir: (.*)$/m.exec(gitfile)?.[1];
  return recorded === undefined ? null : resolveLinkedPath(worktree, recorded);
}

// The worktrees a mirror has registered, read from its administrative
// directories (`worktrees/<name>/gitdir` holds the path of the worktree's `.git`
// file, `worktrees/<name>/locked` the reason of a lock). Git prints lock reasons
// in `worktree list --porcelain` only from 2.31.
export function worktreeRecords(mirror: string): WorktreeRecord[] {
  const administrative = path.join(mirror, 'worktrees');
  const records: WorktreeRecord[] = [];
  for (const name of safeReaddir(administrative)) {
    const gitdir = safeRead(path.join(administrative, name, 'gitdir'));
    if (gitdir !== null) {
      const admin = path.join(administrative, name);
      records.push({ admin, path: recordedWorktreePath(admin, gitdir), lock: safeRead(path.join(administrative, name, 'locked'))?.trim() ?? null });
    }
  }
  return records;
}

// The worktrees of a mirror that carry a lock, with the reason each was locked for.
export function lockedWorktrees(mirror: string): LockedWorktree[] {
  return worktreeRecords(mirror).flatMap((record) => (record.lock === null ? [] : [{ path: record.path, reason: record.lock }]));
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function safeRead(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// A failure to unlock (the worktree is gone, or was not locked) changes nothing for the caller.
export function unlockWorktree(mirror: string, worktreePath: string): void {
  git(['--git-dir', mirror, 'worktree', 'unlock', worktreePath], undefined, true);
}

export interface WorktreeHead {
  commit: string | null;
  branch: string | null;
}

export function worktreeHead(worktreePath: string): WorktreeHead {
  const commit = git(['rev-parse', '--verify', '-q', 'HEAD'], worktreePath, true);
  const branch = git(['branch', '--show-current'], worktreePath, true);
  return {
    commit: commit.status === 0 ? commit.stdout.trim() : null,
    branch: branch.status === 0 && branch.stdout.trim() ? branch.stdout.trim() : null
  };
}

// Same listing as the end plan: tracked changes, untracked files and ignored
// files all count, because a task worktree must start without any.
export function worktreeCleanliness(worktreePath: string): 'clean' | 'dirty' | 'status-failed' {
  // No file system monitor: one started for a pool tree would watch a path that is about to move.
  const status = git(['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal'], worktreePath, true);
  if (status.status !== 0) {
    return 'status-failed';
  }
  return status.stdout.length === 0 ? 'clean' : 'dirty';
}

export interface TreeStats {
  files: number;
  bytes: number;
}

// Entries and apparent size (summed blob sizes) of a commit's tree, read from
// the object database alone, so it needs no checkout.
export function commitTreeStats(mirror: string, commit: string): TreeStats {
  // The listing of a repo with a million files is far beyond the default output limit.
  const listing = run('git', ['--git-dir', mirror, 'ls-tree', '-r', '-l', '-z', commit], { maxBufferBytes: 1024 * 1024 * 1024 }).stdout;
  let files = 0;
  let bytes = 0;
  for (const record of listing.split('\0')) {
    const size = /^\d+ \w+ [0-9a-f]+ +(\d+|-)\t/.exec(record);
    if (size) {
      files += 1;
      bytes += size[1] === '-' ? 0 : Number(size[1]);
    }
  }
  return { files, bytes };
}

// Number of paths that differ between two commits, which is what an in-place
// switch pays for. Stops reading at `limit` paths: Infinity means more than
// that, or a commit that the mirror does not have.
export function changedPathCount(mirror: string, from: string, to: string, limit: number): number {
  const diff = run('git', ['--git-dir', mirror, 'diff-tree', '-r', '--name-only', '--no-renames', '-z', from, to], {
    allowFailure: true,
    maxBufferBytes: Math.max(4096, (limit + 1) * 1024)
  });
  if (diff.status !== 0 || diff.outputLimitExceeded) {
    return Number.POSITIVE_INFINITY;
  }
  const count = diff.stdout.split('\0').length - 1;
  return count > limit ? Number.POSITIVE_INFINITY : count;
}
