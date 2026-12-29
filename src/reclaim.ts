import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cliName } from './distribution.js';
import { exists, removeTree } from './fsutil.js';
import { rootPaths } from './paths.js';

// Infix stamped into a directory name to mark it as a torn-down sentinel.
// `end --execute` renames the task root and archive staging to `*.terminating-*`
// as the atomic commit point of teardown; once renamed, the entry is logically
// gone and every command (ls, resolveTask, findTaskRootsBySlug,
// activeMirrorReferences) ignores it. The slow recursive unlink that frees the
// disk is decoupled from that rename.
export const TERMINATING_INFIX = '.terminating-';

// `archive prune --execute` renames an archive to `<task-id>.terminating-prune-*` before it deletes it. The rest of the
// name tells what an interrupted one leaves from the staging directory of an `end`.
export const PRUNED_ARCHIVE_INFIX = `${TERMINATING_INFIX}prune-`;

export type ReclaimMode = 'background' | 'sync';

export function isTerminatingName(name: string): boolean {
  return name.includes(TERMINATING_INFIX);
}

// Reclaim a sentinel directory's disk in a detached background process so the
// foreground command returns as soon as the task is logically gone. The child is
// detached and unref'd so it outlives this process; its stdio is discarded. An
// interrupted reclaim (machine sleep, kill, missing `sh`) leaves the sentinel
// behind for `reapTerminating` to clean up on the next `gc`.
//
// `rm` cannot unlink the entries of a directory without write permission. When it
// fails, the directories of the tree get the permissions of their owner back and it
// runs again, as `removeTree` does. `find` follows no symbolic link and lists a
// directory before it reads it, so one that could not be read is opened in time.
// Only directories are changed: a file may be a hard link to one outside the tree.
const RECLAIM_SCRIPT = 'rm -rf -- "$1" || { find "$1" -type d ! -perm -700 -exec chmod u+rwx {} \\; ; rm -rf -- "$1"; }';

export function spawnBackgroundReclaim(target: string): number | null {
  const child = spawn('sh', ['-c', RECLAIM_SCRIPT, 'sh', target], { detached: true, stdio: 'ignore' });
  /* c8 ignore next 3 -- 'error' fires only when `sh` is missing from PATH; the gc reaper and --reclaim-sync fallback both recover the lingering sentinel, so this path is not reproducible in userland tests. */
  child.on('error', () => undefined);
  child.unref();
  /* c8 ignore next -- Node assigns a pid for a successfully spawned detached child; the null fallback guards a spawn that failed synchronously. */
  return child.pid ?? null;
}

// The sentinels under tasks/ and archive/, in the order gc removes them: a task root
// renamed at the commit point of `end --execute`, the archive staging directory
// `<task-id>.terminating-*` that a run left before it could rename it into place, and
// what an `archive prune --execute` left of an archive that it was deleting.
async function terminatingEntries(root: string): Promise<Array<{ target: string; entry: string; kind: TerminatingSentinel['kind'] }>> {
  const { tasks, archive } = rootPaths(root);
  const found: Array<{ target: string; entry: string; kind: TerminatingSentinel['kind'] }> = [];
  for (const [dir, kind] of [[tasks, 'task'], [archive, 'archive-staging']] as const) {
    if (!(await exists(dir))) {
      continue;
    }
    for (const entry of await fs.readdir(dir)) {
      if (isTerminatingName(entry)) {
        found.push({ target: path.join(dir, entry), entry, kind: kind === 'archive-staging' && entry.includes(PRUNED_ARCHIVE_INFIX) ? 'pruned-archive' : kind });
      }
    }
  }
  return found;
}

/** The directories of an archive staging directory for the files that `end --execute` moves out of the task. */
export const PROTECTED_STAGING = ['protected-untracked', 'task-files'] as const;

// Whether an archive staging directory holds files that an `end --execute` moved out
// of the task: protected-untracked/<repo>/ for files moved out of the repos,
// task-files/ for drafts moved from the task root. Either may be their only copy.
// Presence alone counts (not non-emptiness): the directory only exists because a run
// stopped before the archive rename. `end` refuses on the same test (stranded-staging).
// It fails closed: only a missing entry (ENOENT, or ENOTDIR when the staging is not a directory) counts as absent, so a
// directory that cannot be searched (EACCES) counts as holding protected files and only --delete-protected removes it.
export async function holdsProtectedFiles(staging: string): Promise<boolean> {
  for (const directory of PROTECTED_STAGING) {
    if (await mayExist(path.join(staging, directory))) {
      return true;
    }
  }
  return false;
}

async function mayExist(entry: string): Promise<boolean> {
  try {
    await fs.access(entry);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/** Why `gc` leaves an archive staging directory: its task is locked by a live process, or it holds protected files. */
export type GcSkipReason = 'task-locked' | 'holds-protected-files';

export interface GcOptions {
  /** Also remove the staging directories that hold protected files (never one whose task is locked). */
  deleteProtected?: boolean;
}

export interface TerminatingSentinel {
  path: string;
  kind: 'task' | 'archive-staging' | 'pruned-archive';
  /**
   * Always false for a task root: teardown moved its protected files into the archive before renaming it. Always false
   * for a pruned archive as well: it was only renamed once the deletion of everything in it had been asked for.
   */
  holdsProtectedFiles: boolean;
  /** Archive staging only: the id of the task whose `end --execute` staged it. */
  taskId?: string;
  /**
   * Archive staging only: that task's workspace lock is held by a live process. Its `end --execute` may still be
   * writing this directory, and the files it moved exist nowhere else until it renames the directory into place.
   */
  taskLocked?: boolean;
  /** Why `gc` with the same options leaves it, or null when it removes it. */
  skipReason: GcSkipReason | null;
}

export interface GcSkipped {
  path: string;
  kind: 'archive-staging';
  reason: GcSkipReason;
  taskId: string;
}

// The one classification of `gc` and `gc --dry-run`, so that the two cannot disagree: each sentinel, whether a
// staging directory still holds protected files, whether its task is locked by a live process, and so whether gc
// leaves it. A locked task's staging is always left: its end --execute may move protected files into it after gc has
// looked. The Hook modules load only here, so the commands that import this module to skip sentinels stay light.
async function classifyTerminating(root: string, options: GcOptions): Promise<TerminatingSentinel[]> {
  const entries = await terminatingEntries(root);
  // The locks are read after the listing: an end --execute holds its task's workspace lock from before it creates its
  // staging until it has renamed it, so a staging listed while its end runs is marked, however soon that end started.
  // The protected files are looked for after the locks: an unlocked staging has no end left to move files into it.
  const [{ listHookLocks }, { processAlive }] = await Promise.all([import('./hooks-lock.js'), import('./hooks-process.js')]);
  const locked = new Set((await listHookLocks(root)).filter((owner) => owner.runId === null && processAlive(owner.pid)).map((owner) => owner.taskId));
  const sentinels: TerminatingSentinel[] = [];
  for (const { target, entry, kind } of entries) {
    if (kind !== 'archive-staging') {
      sentinels.push({ path: target, kind, holdsProtectedFiles: false, skipReason: null });
      continue;
    }
    const taskId = entry.slice(0, entry.indexOf(TERMINATING_INFIX));
    const holds = await holdsProtectedFiles(target);
    const taskLocked = locked.has(taskId);
    const skipReason = taskLocked ? 'task-locked' : holds && options.deleteProtected !== true ? 'holds-protected-files' : null;
    sentinels.push({ path: target, kind, holdsProtectedFiles: holds, taskId, taskLocked, skipReason });
  }
  return sentinels;
}

// What `gc` would do, read-only (`gc --dry-run`): every sentinel, with why gc given the same `--delete-protected`
// would leave it.
export async function previewTerminating(root: string, options: GcOptions = {}): Promise<{ dryRun: true; sentinels: TerminatingSentinel[] }> {
  return { dryRun: true, sentinels: await classifyTerminating(root, options) };
}

// What to do about the staging directories gc left, or `leaves`: first those that hold protected files, then those of a
// locked task. `options` goes at the end of each command.
export function skippedHint(skipped: Array<Pick<GcSkipped, 'reason'>>, verb: 'left' | 'leaves' = 'left', options = ''): string {
  const name = cliName();
  const advice: string[] = [];
  if (skipped.some((entry) => entry.reason === 'holds-protected-files')) {
    advice.push(
      `gc ${verb} the staging directories that hold protected files: they may be the only copy of files that an interrupted end --execute moved out of its task. \`${name} gc --dry-run --json${options}\` lists them with holdsProtectedFiles true. For each, copy anything under protected-untracked/<repo>/ that is missing from that task's repos back to its path and anything under task-files/ that is missing from the task root back beside it, or confirm that it is not needed, then run \`${name} gc --delete-protected --json${options}\`.`
    );
  }
  if (skipped.some((entry) => entry.reason === 'task-locked')) {
    advice.push(
      `A directory skipped as task-locked belongs to a task whose workspace lock a live process holds, such as an end --execute that is still running: it is left until that process has finished, and \`${name} gc --dry-run --json${options}\` then shows what is left.`
    );
  }
  return advice.join(' ');
}

// Synchronously remove the leftover `*.terminating-*` sentinels under tasks/ and archive/, except the archive staging
// directories the classification leaves (`skipped`, with a `hint` when there is any). This is the safety net that
// reclaims sentinels left by interrupted background reclaims or crashes mid-teardown, and the worker behind `betty
// gc`. It is idempotent: a second run over an already-clean root reaps nothing.
export async function reapTerminating(root: string, options: GcOptions = {}): Promise<{ reaped: string[]; skipped: GcSkipped[]; hint?: string }> {
  const reaped: string[] = [];
  const skipped: GcSkipped[] = [];
  for (const sentinel of await classifyTerminating(root, options)) {
    if (sentinel.skipReason !== null) {
      skipped.push({ path: sentinel.path, kind: 'archive-staging', reason: sentinel.skipReason, taskId: sentinel.taskId as string });
      continue;
    }
    await removeTree(sentinel.path);
    reaped.push(sentinel.path);
  }
  return skipped.length === 0 ? { reaped, skipped } : { reaped, skipped, hint: skippedHint(skipped) };
}
