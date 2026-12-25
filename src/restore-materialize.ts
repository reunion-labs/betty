import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureMirror } from './cache.js';
import { readCheckoutWorkers } from './config.js';
import { blockingError, gitError } from './errors.js';
import { exists, removeTree } from './fsutil.js';
import { ensureRepoParentDirectories } from './manifest.js';
import { expectedOrigin } from './materialization.js';
import { isClone, type RestorableProvider } from './removal-common.js';
import { restorePointDirectory, type RestorePoint } from './restore-points.js';
import { git } from './shell.js';
import { manifestRepoSource } from './task.js';
import type { Manifest } from './types.js';
import { addWorktreeAtCommit } from './worktree.js';

// restore-repo's recreation of a removed checkout: a worktree of the shared mirror, or the standalone clone of a
// checkout provider.

function bundleFile(taskRoot: string, point: RestorePoint): string {
  return path.join(restorePointDirectory(taskRoot, point.repo, point.id), (point.bundle as NonNullable<RestorePoint['bundle']>).file);
}

// The task branch is the one thing a worktree restore must find in the mirror:
// the checkout is added on it, so it has to be at the recorded commit. The bundle
// holds only the commits no remote-tracking ref had; the others are expected in the
// mirror. A mirror that was deleted and cloned again (by hand, or by an older cache
// rebuild) lacks the commits that were pushed but are not in the source, and the
// bundle's prerequisites with them, so, as for a fresh clone, one fetch of every
// branch of the task's origin is the single fallback.
function ensureTaskBranch(taskRoot: string, mirror: string, point: RestorePoint, sha: string): void {
  const branch = point.manifestEntry.task_branch;
  const exists = (rev: string) => git(['--git-dir', mirror, 'rev-parse', '--verify', '--quiet', `${rev}^{commit}`], undefined, true);
  const current = exists(`refs/heads/${branch}`);
  if (current.status === 0 && current.stdout.trim() !== sha) {
    throw blockingError(`Task branch ${branch} moved after the repository was removed.`, `The restore point recorded ${sha}. Inspect the branch in ${mirror}; move it back to the recorded commit or restore from the restore point bundle by hand.`, {
      repo: point.repo,
      branch,
      expected: sha,
      actual: current.stdout.trim()
    });
  }
  const wanted = [...new Set([sha, point.head.sha as string])];
  const missing = () => wanted.filter((commit) => exists(commit).status !== 0);
  const file = point.bundle ? bundleFile(taskRoot, point) : null;
  let bundleApplied = file === null;
  const applyBundle = (): void => {
    if (!bundleApplied && git(['--git-dir', mirror, 'bundle', 'verify', file as string], undefined, true).status === 0) {
      git(['--git-dir', mirror, 'bundle', 'unbundle', file as string]);
      bundleApplied = true;
    }
  };
  if (missing().length > 0) {
    applyBundle();
  }
  if (missing().length > 0) {
    // The fetch may fail (the origin is offline or has moved): what it could not bring is then reported as missing,
    // with its outcome, rather than as a bare Git error.
    const origin = expectedOrigin(point.manifestEntry.source);
    const fetched = git(['--git-dir', mirror, 'fetch', origin, '+refs/heads/*:refs/remotes/origin/*'], undefined, true);
    applyBundle();
    const stillMissing = missing();
    if (stillMissing.length > 0) {
      const byHand = file ? `Recover them by hand from ${file} (git bundle unbundle); missing commits are listed in details.missing.` : null;
      throw gitError(
        'The recorded commits cannot be recovered in the mirror.',
        fetched.status === 0
          ? (byHand ?? 'Neither the mirror nor the remote has the recorded commits; details.missing lists them.')
          : `The fetch from ${origin} failed (details.fetch): retry once it can be reached.${byHand ? ` ${byHand}` : ''}`,
        { repo: point.repo, bundle: file, missing: stillMissing, fetch: { origin, status: fetched.status, stderr: fetched.stderr.trim() } }
      );
    }
  }
  if (current.status !== 0) {
    git(['--git-dir', mirror, 'branch', branch, sha]);
  }
}

export async function materializeWorktree(root: string, taskRoot: string, manifest: Manifest, point: RestorePoint, repoPath: string): Promise<void> {
  const entry = point.manifestEntry;
  const { mirror } = await ensureMirror(root, point.repo, manifestRepoSource(entry), manifest.defaults.freshness_window_seconds);
  await ensureRepoParentDirectories(taskRoot, entry.path);
  const recorded = point.branches.find((branch) => branch.name === entry.task_branch);
  // A task branch the user deleted while another branch was checked out is recreated at HEAD's commit.
  const sha = recorded?.sha ?? (point.head.sha as string);
  ensureTaskBranch(taskRoot, mirror, point, sha);
  // A killed earlier restore can leave a registration for this path whose directory is gone.
  git(['--git-dir', mirror, 'worktree', 'prune']);
  addWorktreeAtCommit({
    mirror,
    repoName: point.repo,
    repoPath,
    taskBranch: entry.task_branch,
    sha,
    origin: expectedOrigin(entry.source),
    resetBranch: false,
    checkoutWorkers: await readCheckoutWorkers(root)
  });
  if (point.head.branch === null) {
    git(['checkout', '-q', '--detach', point.head.sha as string], repoPath);
  } else if (point.head.branch !== entry.task_branch) {
    // Another branch HEAD was on lives in the mirror too; a mirror cloned again has only the task branch back.
    if (git(['rev-parse', '--verify', '--quiet', `refs/heads/${point.head.branch}`], repoPath, true).status !== 0) {
      git(['branch', point.head.branch, point.head.sha as string], repoPath);
    }
    git(['checkout', '-q', point.head.branch], repoPath);
  }
}

// The provider creates the clone; everything after that is Git.
export async function materializeClone(taskRoot: string, point: RestorePoint, provider: RestorableProvider, repoPath: string): Promise<void> {
  const context = { repoName: point.repo, repo: point.manifestEntry, repoPath };
  await provider.restore.clone(context);
  // Recorded commits may be pushed but not on the base branch; a fresh clone has them only if
  // it happens to fetch them. One fetch of every remote branch is the single fallback.
  const wanted = [...new Set([point.head.sha as string, ...point.branches.map((branch) => branch.sha)])];
  const file = point.bundle ? bundleFile(taskRoot, point) : null;
  const missing = () => wanted.filter((sha) => git(['cat-file', '-e', `${sha}^{commit}`], repoPath, true).status !== 0);
  let bundleApplied = file === null;
  const applyBundle = (): void => {
    if (!bundleApplied && git(['bundle', 'verify', file as string], repoPath, true).status === 0) {
      git(['bundle', 'unbundle', file as string], repoPath);
      bundleApplied = true;
    }
  };
  applyBundle();
  if (!bundleApplied || missing().length > 0) {
    git(['fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*'], repoPath);
    applyBundle();
  }
  const stillMissing = missing();
  if (!bundleApplied || stillMissing.length > 0) {
    throw gitError(
      'The recorded commits cannot be recovered in a fresh clone.',
      file ? `Recover them by hand from ${file} (git bundle unbundle); missing commits are listed in details.missing.` : 'The remote no longer has the recorded commits; details.missing lists them.',
      { repo: point.repo, bundle: file, missing: stillMissing }
    );
  }
  // The head branch is moved by checking it out, the others are moved while nothing has them checked out.
  if (point.head.branch === null) {
    git(['checkout', '-q', '--detach', point.head.sha as string], repoPath);
  } else {
    await provider.restore.checkoutBranch(context, point.head.branch, point.head.sha as string);
  }
  for (const branch of point.branches.filter((item) => item.name !== point.head.branch)) {
    git(['branch', '-f', branch.name, branch.sha], repoPath);
  }
  // `git stash list` is newest first; storing oldest first rebuilds the same list.
  for (const stash of [...point.stashes].reverse()) {
    git(['stash', 'store', '-m', stash.message, stash.sha], repoPath);
  }
  // The provider's selection alone may be narrower than the sparse scope the user had grown by hand.
  const sparseFile = path.resolve(repoPath, git(['rev-parse', '--git-path', 'info/sparse-checkout'], repoPath).stdout.trim());
  const current = (await exists(sparseFile)) ? await fs.readFile(sparseFile, 'utf8') : null;
  if (point.sparseCheckout !== null && point.sparseCheckout !== current) {
    await fs.writeFile(sparseFile, point.sparseCheckout);
    git(['sparse-checkout', 'reapply'], repoPath);
  }
}

export async function discardCreatedCheckout(target: { point: RestorePoint }, repoPath: string): Promise<void> {
  const { manifestEntry: entry, backend } = target.point;
  if (!isClone(backend)) {
    git(['--git-dir', entry.cache, 'worktree', 'remove', '--force', '--force', repoPath], undefined, true);
  }
  await removeTree(repoPath);
  if (!isClone(backend)) {
    git(['--git-dir', entry.cache, 'worktree', 'prune'], undefined, true);
  }
}
