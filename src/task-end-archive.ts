import { constants, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CliError, describeThrown, gitError } from './errors.js';
import { copyInto, ensureDir, exists, removeTree } from './fsutil.js';
import { materializationType } from './materialization.js';
import { repoWorkingPath } from './manifest.js';
import { rootPaths } from './paths.js';
import { unlockAbandonedClaims } from './pool-store.js';
import { TERMINATING_INFIX, holdsProtectedFiles } from './reclaim.js';
import { unpushedRevisions } from './repo-reclaim.js';
import { git } from './shell.js';
import { lockedWorktrees, unlockWorktree } from './worktree.js';
import type { Manifest } from './types.js';
import { requireReadable } from './unreadable-branches.js';
import { TASK_FILES_PLAN_KEY, checkoutIsStandaloneClone, provablyAbsent, taskSurfaceFiles, type RepoEndPlan } from './task-end-plan.js';

// Whether every entry of a staged copy is still in the task, at the same path and of the same kind. What cannot be
// looked at throws.
async function hasEveryOriginal(copy: string, original: string): Promise<boolean> {
  const [copied, kept] = await Promise.all([fs.lstat(copy), fs.lstat(original)]);
  if ((copied.mode & constants.S_IFMT) !== (kept.mode & constants.S_IFMT)) {
    return false;
  }
  for (const entry of copied.isDirectory() ? await fs.readdir(copy) : []) {
    if (!(await hasEveryOriginal(path.join(copy, entry), path.join(original, entry)))) {
      return false;
    }
  }
  return true;
}

// Removes the staging directory of a copy that failed, unless something in it may be the only copy: a file can go away
// from the task while it is copied. Returns whether the directory is gone.
async function discardStagedCopies(taskRoot: string, archiveStaging: string): Promise<boolean> {
  try {
    if (await hasEveryOriginal(archiveStaging, taskRoot)) {
      await removeTree(archiveStaging);
    }
  } catch {
    // An original that is gone, or anything that cannot be looked at or removed: what is left stays.
  }
  return provablyAbsent(archiveStaging);
}

/**
 * The first step of the archive: copies `context/` and the generated files of the task into the staging directory, and
 * moves nothing. A copy that fails takes the staging directory away again; the error is the one of the copy, with the
 * path it failed on, and with the staging directory, and what to do about it, when that had to stay.
 */
export async function stageTaskFiles(taskRoot: string, manifest: Manifest, archiveStaging: string): Promise<void> {
  let copying = path.join(taskRoot, 'context');
  try {
    await ensureDir(archiveStaging);
    await copyInto(copying, path.join(archiveStaging, 'context'));
    // A start that failed before rendering the task leaves none of them.
    for (const filePath of taskSurfaceFiles(manifest)) {
      copying = path.join(taskRoot, filePath);
      if (!(await provablyAbsent(copying))) {
        await copyInto(copying, path.join(archiveStaging, filePath));
      }
    }
  } catch (error) {
    const discarded = await discardStagedCopies(taskRoot, archiveStaging);
    // Node names the copy for some failures, such as a file of a kind that cannot be copied. The original is what counts.
    const failedPath = (error as NodeJS.ErrnoException).path ?? copying;
    const named = failedPath.startsWith(`${archiveStaging}${path.sep}`) ? path.join(taskRoot, path.relative(archiveStaging, failedPath)) : failedPath;
    // `details.staging` is an array, as in the refusal over the directories that an earlier run left.
    throw new CliError('UNEXPECTED_ERROR', describeThrown(error), 5,
      discarded ? undefined : 'The staging directory in details.staging was kept, because something in it may no longer be in the task or because it could not be removed. Copy what is missing from the task back before you run end again or gc: gc deletes this directory.',
      { path: named, ...(discarded ? {} : { staging: [archiveStaging] }) });
  }
}

export async function bundleUnpushedCommits(
  taskRoot: string,
  manifest: Manifest,
  repoPlans: Record<string, RepoEndPlan>,
  archiveStaging: string,
  archiveFinal: string
): Promise<Array<Record<string, unknown>>> {
  const bundles: Array<Record<string, unknown>> = [];
  for (const [name, repoPlan] of Object.entries(repoPlans)) {
    if (repoPlan.unpushed.length === 0) {
      continue;
    }
    const repo = manifest.repos[name];
    const repoPath = repoWorkingPath(taskRoot, repo);
    const relativeBundle = path.join('unpushed', `${name}.bundle`);
    const bundleFile = path.join(archiveStaging, relativeBundle);
    await ensureDir(path.join(archiveStaging, 'unpushed'));
    // The same tips as the plan: a standalone clone is deleted with every local branch.
    const { tips, exclusions } = requireReadable(name, repoPath, unpushedRevisions(repoPath, repo, { includeLocalBranches: checkoutIsStandaloneClone(repo, repoPath) }));
    const args = ['bundle', 'create', bundleFile, ...tips, '--not', ...exclusions];
    const result = git(args, repoPath, true);
    if (result.status !== 0) {
      throw gitError('Could not bundle unpushed commits before teardown.', 'Push the commits or fix the repository, then retry end --execute.', {
        repo: name,
        command: `git ${args.join(' ')}`,
        status: result.status,
        stderr: result.stderr
      });
    }
    // git bundle create drops a requested tip whose commit is excluded, so report
    // the refs the bundle actually stores.
    const heads = git(['bundle', 'list-heads', bundleFile], repoPath).stdout;
    bundles.push({
      repo: name,
      bundle: path.join(archiveFinal, relativeBundle),
      refs: heads.split('\n').filter(Boolean).map((line) => line.slice(line.indexOf(' ') + 1)),
      commits: repoPlan.unpushed.map((commit) => commit.sha)
    });
  }
  return bundles;
}

export async function stagingWithProtectedFiles(archiveDir: string, id: string): Promise<string[]> {
  if (!(await exists(archiveDir))) {
    return [];
  }
  const prefix = `${id}${TERMINATING_INFIX}`;
  const stranded: string[] = [];
  for (const entry of (await fs.readdir(archiveDir)).filter((name) => name.startsWith(prefix)).sort()) {
    const staging = path.join(archiveDir, entry);
    // The same test as `gc --dry-run`'s holdsProtectedFiles.
    if (await holdsProtectedFiles(staging)) {
      stranded.push(staging);
    }
  }
  return stranded;
}

// An aborted teardown must not lose the protected files it already moved out of the
// repos. A path that exists again (recreated in the meantime, or only partly removed)
// keeps its current content; the archived copy is put beside it. The new archive is
// then discarded.
export async function putBackProtectedUntracked(
  taskRoot: string,
  manifest: Manifest,
  moved: Record<string, string[]>,
  archiveDir: string,
  movedTaskFiles: string[],
  restoredInfix: string
): Promise<string[]> {
  const restoredAside: string[] = [];
  const suffix = `${restoredInfix}${Date.now()}`;
  const putBack = async (baseDir: string, archiveRelative: string, label: string, filePaths: string[]): Promise<void> => {
    for (const filePath of filePaths) {
      const archived = path.join(archiveDir, archiveRelative, filePath);
      if (await exists(path.join(baseDir, filePath))) {
        const aside = `${filePath.replace(/\/+$/, '')}${suffix}`;
        await copyInto(archived, path.join(baseDir, aside));
        restoredAside.push(`${label}/${aside}`);
        continue;
      }
      await copyInto(archived, path.join(baseDir, filePath));
    }
  };
  for (const [name, filePaths] of Object.entries(moved)) {
    await putBack(repoWorkingPath(taskRoot, manifest.repos[name]), path.join('protected-untracked', name), name, filePaths);
  }
  await putBack(taskRoot, 'task-files', TASK_FILES_PLAN_KEY, movedTaskFiles);
  await removeTree(archiveDir);
  return restoredAside;
}

// What became of a torn-down task's branch in the shared mirror. A checkout that was never created has none.
function deleteTaskBranch(mirror: string, branch: string): { branch: string; result: 'deleted' | 'absent' | 'failed'; stderr: string | null } {
  if (git(['--git-dir', mirror, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], undefined, true).status !== 0) {
    return { branch, result: 'absent', stderr: null };
  }
  const deleted = git(['--git-dir', mirror, 'branch', '-D', branch], undefined, true);
  return deleted.status === 0 ? { branch, result: 'deleted', stderr: null } : { branch, result: 'failed', stderr: deleted.stderr.trim() };
}

// The branches a resume gave the checkouts it moved into quarantine/. They may hold the only copy of commits, so they
// are listed and never deleted. They carry the slug, not the task id: an earlier task with the same slug shows too.
function quarantineBranches(mirror: string, slug: string, repoName: string): string[] {
  const listed = git(['--git-dir', mirror, 'for-each-ref', '--format=%(refname)', `refs/heads/quarantine/${slug}/${repoName}/`], undefined, true);
  return listed.stdout.split('\n').filter(Boolean).map((ref) => ref.slice('refs/heads/'.length));
}

export function pruneWorktreeMirrors(manifest: Manifest, taskRoot: string): Array<Record<string, unknown>> {
  const worktreeRepos = Object.entries(manifest.repos).filter(([, repo]) => materializationType(repo) === 'worktree');
  const mirrors = [...new Set(worktreeRepos.map(([, repo]) => repo.cache))];
  // Git records a worktree under its real path. The task root was just renamed; the directory it was in was not.
  const endedRoots = [taskRoot, path.join(realpathSync(path.dirname(taskRoot)), path.basename(taskRoot))];
  return mirrors.map((mirror) => {
    // Prune skips locked worktrees, and a task branch cannot be deleted while a registered worktree has it checked
    // out. The task is gone and its operation lock is held, so every lock on one of its checkouts is a leftover: of a
    // start killed while its pool claim moved the entry in, or during its own `git worktree add` (Git's
    // "initializing" lock, whose text may be localized, so it is not matched). Worktrees elsewhere are not touched.
    unlockAbandonedClaims(mirror);
    for (const locked of lockedWorktrees(mirror)) {
      if (endedRoots.some((ended) => locked.path.startsWith(`${ended}${path.sep}`))) {
        unlockWorktree(mirror, locked.path);
      }
    }
    const result = git(['--git-dir', mirror, 'worktree', 'prune'], undefined, true);
    // The prune just unregistered every worktree of the renamed task root. Each torn-down task's refs/heads/task/*
    // branch would otherwise linger in the shared bare mirror forever, keeping dead task objects reachable and
    // growing packed-refs. task_branch is unique per task id, so deleting it is safe; a branch that cannot be deleted
    // is reported and never blocks teardown.
    const repos = worktreeRepos.filter(([, repo]) => repo.cache === mirror);
    return {
      mirror,
      status: result.status,
      stderr: result.stderr.trim() || null,
      taskBranches: repos.map(([, repo]) => deleteTaskBranch(mirror, repo.task_branch)),
      quarantineBranches: repos.flatMap(([repoName]) => quarantineBranches(mirror, manifest.task.slug, repoName))
    };
  });
}

// Archive directories are named by task id only; the index lets people and agents
// find an ended task by slug or display name. It is best-effort: teardown has
// already committed when it runs, so a failed append is reported as null.
// `taskRoot`, where the task was, finds it by an old path after the root has moved.
export async function appendArchiveIndex(root: string, manifest: Manifest, archiveRoot: string, taskRoot: string, endedAt: string): Promise<string | null> {
  const indexPath = path.join(rootPaths(root).archive, 'index.jsonl');
  const entry = {
    endedAt,
    id: manifest.task.id,
    slug: manifest.task.slug,
    workspaceName: manifest.task.workspace_name,
    createdAt: manifest.task.created_at,
    archiveRoot,
    taskRoot: path.resolve(taskRoot),
    repos: Object.keys(manifest.repos)
  };
  try {
    await fs.appendFile(indexPath, `${JSON.stringify(entry)}\n`);
    return indexPath;
  } catch {
    return null;
  }
}
