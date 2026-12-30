import path from 'node:path';
import { cliName } from './distribution.js';
import { asCliError, blockingError, CliError, configError, describeThrown, validationError } from './errors.js';
import { exists } from './fsutil.js';
import { assertNoLiveRepoHooks } from './hooks-store.js';
import { ensureRepoParentDirectories, resolveRepoPath, returnRepoEntry, writeManifest } from './manifest.js';
import {
  assertDoctorAllows,
  assertMatchesPoint,
  isClone,
  loadActiveTask,
  normalizeRepoNames,
  observeCheckout,
  pointSummary,
  providerOf,
  removeEmptyParents,
  withProgress,
  withWorkspaceLocks,
  workspaceFields,
  type RestorableProvider,
  type RestorePointSummary
} from './removal-common.js';
import { applySnapshot } from './removal-snapshot.js';
import { discardCreatedCheckout, materializeClone, materializeWorktree } from './restore-materialize.js';
import {
  isRestorePointId,
  latestRestorePoint,
  readManifestEntry,
  readRestorePoint,
  restorePointDirectory,
  saveRestorePoint,
  transitionRestorePoint,
  type RestorePoint
} from './restore-points.js';
import { preflightCheckouts, provisionRepos, repoPathsOverlap } from './task.js';
import { quarantinedResult, withQuarantined, type QuarantinedCheckout } from './task-provision.js';
import { renderTaskFiles } from './templates.js';
import type { Manifest } from './types.js';

// restore-repo: pick the restore point of each target, recreate the checkout, verify it against the point and add the
// repository back to the manifest.

export interface RestoreReposOptions {
  dryRun?: boolean;
  restorePointId?: string;
}

interface RestoreTarget {
  name: string;
  point: RestorePoint;
  inManifest: boolean;
  resume: boolean;
  provider: RestorableProvider | null;
}

interface RestorePreflight {
  manifest: Manifest;
  targets: RestoreTarget[];
  alreadyRestored: RestorePoint[];
}

// --restore-point picks an earlier point than the latest one, for a repository that was
// removed, added again and removed once more.
async function namedRestorePoint(taskRoot: string, name: string, id: string): Promise<RestorePoint> {
  if (!isRestorePointId(id) || !(await exists(restorePointDirectory(taskRoot, name, id)))) {
    throw validationError(`Repository ${name} has no restore point ${id}.`, 'Restore point ids are listed under context/restore-points/<repo>/.', { repo: name, restorePointId: id });
  }
  return readRestorePoint(taskRoot, name, id);
}

async function prepareRestore(root: string, taskRoot: string, names: string[], restorePointId?: string): Promise<RestorePreflight> {
  const manifest = await loadActiveTask(root, taskRoot, 'restore-repo');
  const targets: RestoreTarget[] = [];
  const alreadyRestored: RestorePoint[] = [];
  for (const name of names) {
    const point = restorePointId === undefined ? await latestRestorePoint(taskRoot, name) : await namedRestorePoint(taskRoot, name, restorePointId);
    if (!point) {
      throw validationError(`Repository ${name} has no restore point.`, 'Only a repository removed with remove-repo can be restored.', { repo: name });
    }
    if (point.taskId !== manifest.task.id) {
      throw validationError(`The restore point of ${name} belongs to another task.`, 'Restore points are only valid in the task that created them.', {
        repo: name,
        restorePoint: pointSummary(point, false),
        taskId: point.taskId
      });
    }
    const inManifest = manifest.repos[name] !== undefined;
    if (inManifest && point.state === 'restored') {
      alreadyRestored.push(point);
      continue;
    }
    const resume = point.state === 'restoring';
    if (!resume && (inManifest || point.state !== 'removed')) {
      throw blockingError(
        inManifest
          ? `Repository ${name} is in this workspace, and its restore point is ${point.state}.`
          : `The latest restore point of ${name} is ${point.state}, not removed.`,
        inManifest && point.state === 'removed'
          ? `The checkout in the workspace was added after the removal. Run \`${cliName()} remove-repo ${path.basename(taskRoot)} --repo ${name}\` for it (that creates a newer restore point), then \`${cliName()} restore-repo ${path.basename(taskRoot)} --repo ${name} --restore-point ${point.id}\` to get the removed one back; older restore points stay on disk.`
          : `Run \`${cliName()} remove-repo ${path.basename(taskRoot)} --repo ${name}\` again to finish an interrupted removal; a restore point that is restored or discarded has nothing left to restore.`,
        { repo: name, restorePoint: pointSummary(point, false), inManifest }
      );
    }
    const entry = point.manifestEntry;
    const entryPath = resolveRepoPath(taskRoot, entry.path);
    const overlapping = Object.entries(manifest.repos).filter(([other, repo]) => other !== name && repoPathsOverlap(repo.path, entry.path));
    if (overlapping.length > 0) {
      throw blockingError(`The checkout path of ${name} overlaps another repository.`, 'Remove the overlapping repository first.', {
        repo: name,
        path: entry.path,
        overlapping: overlapping.map(([other]) => other)
      });
    }
    if (!resume && (await exists(entryPath))) {
      throw blockingError(`The checkout path of ${name} already exists.`, 'Move or remove what is at that path, then re-run restore-repo.', {
        repo: name,
        path: entry.path
      });
    }
    // A clone is recreated by its provider; one that cannot is refused here, before anything changes.
    const provider = isClone(point.backend) ? providerOf(name, point.backend).provider : null;
    const unknownKeysOf = await readManifestEntry(taskRoot, point);
    if (unknownKeysOf !== null) {
      returnRepoEntry(manifest, name, unknownKeysOf);
    }
    targets.push({ name, point, inManifest, resume, provider });
  }
  return { manifest, targets, alreadyRestored };
}

function restoreSteps(point: RestorePoint, resume: boolean, provider: RestorableProvider | null): string[] {
  const entry = point.manifestEntry;
  const steps = resume ? ['Resume the interrupted restore: keep the existing checkout if it matches the restore point, otherwise recreate it.'] : [];
  if (!point.checkout.present) {
    return [...steps, 'Add the repository back to context/manifest.yaml.', 'Provision a fresh checkout, as add-repo does (the repository had none when it was removed).'];
  }
  if (provider === null) {
    steps.push(
      'Ensure the shared mirror.',
      `Recover task branch ${entry.task_branch}${point.bundle ? ' (from the restore point bundle if it is missing)' : ''}.`,
      `Add the worktree at ${entry.path}.`,
      'Restore HEAD.'
    );
  } else {
    steps.push(
      provider.restore.cloneStep(entry),
      ...(point.bundle ? ['Import the unpushed commits from the restore point bundle.'] : []),
      'Restore HEAD and the recorded local branches.'
    );
  }
  if (point.snapshot) {
    steps.push('Re-apply the staged and unstaged changes and copy back the untracked and protected ignored files.');
  }
  return [...steps, 'Verify HEAD, branch and git status against the restore point.', 'Add the repository back to context/manifest.yaml.'];
}

async function restoreOne(
  root: string,
  taskRoot: string,
  manifest: Manifest,
  target: RestoreTarget,
  quarantined: QuarantinedCheckout[]
): Promise<{ summary: RestorePointSummary; verification: Record<string, unknown> }> {
  const { point } = target;
  const entry = point.manifestEntry;
  const repoPath = resolveRepoPath(taskRoot, entry.path);
  const keepExisting = target.resume && point.checkout.present && (await exists(repoPath));
  if (keepExisting && target.inManifest) {
    // The manifest is written only after verification, so this checkout was verified and may have been worked in since.
    await renderTaskFiles(taskRoot, manifest, {});
    await transitionRestorePoint(taskRoot, point, 'restored');
    return { summary: pointSummary(point, true), verification: observeCheckout(repoPath) };
  }
  if (keepExisting) {
    // An interrupted restore left a checkout behind. It is only kept when it is exactly the restored one; it is never deleted here.
    const removal = isClone(point.backend)
      ? `rm -rf ${repoPath}`
      : `git --git-dir ${entry.cache} worktree remove --force --force ${repoPath}`;
    assertMatchesPoint(point, observeCheckout(repoPath), `A checkout from an interrupted restore is in the way. If you do not need it, remove it with \`${removal}\` (the restore point is intact), then re-run restore-repo.`);
  } else if (!target.resume) {
    await transitionRestorePoint(taskRoot, point, 'restoring');
  }
  let createdCheckout = false;
  let addedToManifest = false;
  try {
    if (!point.checkout.present) {
      if (!target.inManifest) {
        manifest.repos[target.name] = structuredClone(entry);
        addedToManifest = true;
      }
      createdCheckout = !(await exists(repoPath));
      await provisionRepos(root, taskRoot, manifest, [target.name], undefined, quarantined);
    } else if (!keepExisting) {
      createdCheckout = true;
      if (target.provider === null) {
        await materializeWorktree(root, taskRoot, manifest, point, repoPath);
      } else {
        await ensureRepoParentDirectories(taskRoot, entry.path);
        await materializeClone(taskRoot, point, target.provider, repoPath);
      }
      await applySnapshot(taskRoot, point, repoPath);
    }
    const observed = observeCheckout(repoPath);
    if (point.checkout.present && !keepExisting) {
      assertMatchesPoint(point, observed, 'The checkout was removed again; the restore point is intact. Inspect the differences in details, then re-run restore-repo.');
    }
    if (!target.inManifest && !addedToManifest) {
      manifest.repos[target.name] = structuredClone(entry);
      addedToManifest = true;
      await writeManifest(taskRoot, manifest);
    }
    await renderTaskFiles(taskRoot, manifest, {});
    await transitionRestorePoint(taskRoot, point, 'restored');
    return { summary: pointSummary(point, target.resume), verification: observed };
  } catch (error) {
    // Only what this run created is removed; the restore point stays complete for another try. Each cleanup step
    // runs on its own, and a step that fails is reported in details.cleanupErrors next to the original error.
    const cleanupErrors: Array<{ step: string; error: string }> = [];
    const cleanup = async (step: string, work: () => Promise<void>) => {
      try {
        await work();
      } catch (cleanupError) {
        cleanupErrors.push({ step, error: describeThrown(cleanupError) });
      }
    };
    if (createdCheckout) {
      await cleanup('remove-checkout', async () => {
        await discardCreatedCheckout(target, repoPath);
        await removeEmptyParents(taskRoot, entry.path);
      });
    }
    if (addedToManifest) {
      await cleanup('roll-back-manifest', async () => {
        delete manifest.repos[target.name];
        await writeManifest(taskRoot, manifest);
        await renderTaskFiles(taskRoot, manifest, {});
      });
    }
    // Something left at the checkout path (a kept checkout, or one that could not be removed) keeps the point
    // `restoring`, so that re-running restore-repo takes the resume path; only an empty path goes back to `removed`.
    point.state = (await exists(repoPath)) ? 'restoring' : 'removed';
    await cleanup('save-restore-point', () => saveRestorePoint(taskRoot, point));
    if (cleanupErrors.length > 0) {
      const failure = asCliError(error);
      throw new CliError(failure.code, failure.message, failure.exitCode, failure.hint, { ...failure.details, cleanupErrors });
    }
    throw error;
  }
}

export async function restoreReposToTask(
  root: string,
  taskRoot: string,
  repoNames: string[],
  options: RestoreReposOptions = {}
): Promise<Record<string, unknown>> {
  const names = normalizeRepoNames(repoNames, 'restore-repo');
  if (options.restorePointId !== undefined && names.length !== 1) {
    throw configError('--restore-point needs exactly one --repo.', 'Pass the repository the restore point belongs to.', { repos: names });
  }
  if (options.dryRun) {
    const { manifest, targets, alreadyRestored } = await prepareRestore(root, taskRoot, names, options.restorePointId);
    const restorePoints: Record<string, RestorePointSummary> = {};
    const plan: Record<string, unknown> = {};
    for (const target of targets) {
      restorePoints[target.name] = pointSummary(target.point, target.resume);
      plan[target.name] = {
        backend: target.point.backend,
        path: target.point.manifestEntry.path,
        restorePointId: target.point.id,
        state: target.point.state,
        resume: target.resume,
        checkout: { present: target.point.checkout.present },
        bundle: target.point.bundle !== null,
        snapshot: target.point.snapshot !== null,
        steps: restoreSteps(target.point, target.resume, target.provider)
      };
    }
    for (const point of alreadyRestored) {
      restorePoints[point.repo] = pointSummary(point, false);
    }
    const restored = new Set(targets.map((target) => target.name));
    return {
      dryRun: true,
      taskRoot,
      task: manifest.task,
      restoredRepos: targets.map((target) => target.name),
      alreadyRestoredRepos: alreadyRestored.map((point) => point.repo),
      repos: [...new Set([...Object.keys(manifest.repos), ...restored])],
      plan,
      restorePoints,
      ...workspaceFields(taskRoot, manifest)
    };
  }
  const initial = await loadActiveTask(root, taskRoot, 'restore-repo');
  return withWorkspaceLocks(root, taskRoot, initial, async () => {
    const { manifest, targets, alreadyRestored } = await prepareRestore(root, taskRoot, names, options.restorePointId);
    preflightCheckouts('restore-repo', Object.fromEntries(targets.filter((target) => target.provider !== null).map((target) => [target.name, target.point.manifestEntry])));
    await assertNoLiveRepoHooks(root, manifest.task.id, targets.map((target) => target.name));
    const restorePoints: Record<string, RestorePointSummary> = {};
    const verification: Record<string, unknown> = {};
    for (const point of alreadyRestored) {
      restorePoints[point.repo] = pointSummary(point, false);
    }
    const restoredRepos: string[] = [];
    const quarantined: QuarantinedCheckout[] = [];
    for (const [index, target] of targets.entries()) {
      try {
        const outcome = await restoreOne(root, taskRoot, manifest, target, quarantined);
        restorePoints[target.name] = outcome.summary;
        verification[target.name] = outcome.verification;
        restoredRepos.push(target.name);
      } catch (error) {
        throw withProgress(error, {
          restoredRepos,
          failedRepo: target.name,
          pendingRepos: targets.slice(index + 1).map((pending) => pending.name),
          restorePoints,
          ...quarantinedResult(quarantined)
        });
      }
    }
    const doctor = await assertDoctorAllows(taskRoot, 'restore-repo').catch((error: unknown) => {
      throw withQuarantined(error, quarantined);
    });
    return {
      dryRun: false,
      taskRoot,
      task: manifest.task,
      restoredRepos,
      alreadyRestoredRepos: alreadyRestored.map((point) => point.repo),
      repos: Object.keys(manifest.repos),
      restorePoints,
      verification,
      ...quarantinedResult(quarantined),
      ...workspaceFields(taskRoot, manifest),
      doctor
    };
  });
}
