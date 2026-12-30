import fs from 'node:fs/promises';
import path from 'node:path';
import { cliName } from './distribution.js';
import { blockingError, validationError } from './errors.js';
import { ensureDir, exists } from './fsutil.js';
import { assertNoLiveRepoHooks } from './hooks-store.js';
import { repoEntryWithUnknownKeys, repoWorkingPath, writeManifest } from './manifest.js';
import { rootStorage } from './paths.js';
import { unlockAbandonedClaims } from './pool-store.js';
import { spawnBackgroundReclaim } from './reclaim.js';
import {
  assertDoctorAllows,
  checkoutOf,
  isClone,
  loadActiveTask,
  normalizeRepoNames,
  observeCheckout,
  pointSummary,
  removeEmptyParents,
  sameList,
  withProgress,
  withWorkspaceLocks,
  workspaceFields,
  type Backend,
  type RestorePointSummary
} from './removal-common.js';
import { inspectCheckout, newInspection, type Inspection, type RemovalPlanEntry } from './removal-inspect.js';
import { snapshotCheckout, verifySnapshotApplies } from './removal-snapshot.js';
import { cloneBundleRevisions, unpushedRevisions } from './repo-reclaim.js';
import {
  createRestorePoint,
  latestRestorePoint,
  newRestorePointId,
  removeStagingDirectories,
  saveManifestEntry,
  saveRestorePoint,
  transitionRestorePoint,
  type RestorePoint
} from './restore-points.js';
import { git } from './shell.js';
import { renderTaskFiles } from './templates.js';
import type { Manifest, ManifestRepo } from './types.js';
import { requireReadable } from './unreadable-branches.js';
import { requireStash } from './unreadable-stash.js';
import { unlockWorktree } from './worktree.js';

// remove-repo: classify and inspect the targets, then for each one write a restore point and delete the checkout.

export interface RemoveReposOptions {
  force?: boolean;
  dryRun?: boolean;
}

interface RemoveTarget {
  name: string;
  repo: ManifestRepo;
  backend: Backend;
  point: RestorePoint | null;
  inManifest: boolean;
  // State of an earlier unfinished point of this repo; null when there is none.
  resume: 'prepared' | 'removing' | null;
  // An earlier removal already took the checkout out: only the bookkeeping is left.
  finish: boolean;
}

function trashDirectory(taskRoot: string, point: RestorePoint): string {
  return path.join(taskRoot, 'archive', `.removing-${point.repo}-${point.id}`);
}

async function classifyRemoval(
  taskRoot: string,
  manifest: Manifest,
  names: string[]
): Promise<{ targets: RemoveTarget[]; alreadyRemoved: RestorePoint[] }> {
  const targets: RemoveTarget[] = [];
  const alreadyRemoved: RestorePoint[] = [];
  for (const name of names) {
    const point = await latestRestorePoint(taskRoot, name);
    const inManifest = manifest.repos[name] !== undefined;
    if (point?.state === 'restoring') {
      throw blockingError(
        `An earlier restore-repo of ${name} was interrupted.`,
        `Run \`${cliName()} restore-repo ${path.basename(taskRoot)} --repo ${name}\` again to finish it before removing the repository.`,
        { repo: name, restorePoint: pointSummary(point, false) }
      );
    }
    if (!inManifest && point?.state === 'removed') {
      alreadyRemoved.push(point);
      continue;
    }
    if (!inManifest && point?.state !== 'removing') {
      throw validationError(`Repository ${name} is not part of this workspace.`, `Check the repo name; details.repos lists the workspace repositories, as does \`${cliName()} status ${path.basename(taskRoot)} --json\`.`, {
        repo: name,
        repos: Object.keys(manifest.repos)
      });
    }
    const repo = manifest.repos[name] ?? (point as RestorePoint).manifestEntry;
    const resume = point?.state === 'prepared' || point?.state === 'removing' ? point.state : null;
    targets.push({
      name,
      repo,
      backend: checkoutOf(name, repo).backend,
      point,
      inManifest,
      resume,
      // With the checkout still in place nothing was deleted yet, so the removal starts over.
      finish: resume === 'removing' && !(await exists(repoWorkingPath(taskRoot, repo)))
    });
  }
  return { targets, alreadyRemoved };
}

interface RemovalPreflight {
  manifest: Manifest;
  targets: RemoveTarget[];
  alreadyRemoved: RestorePoint[];
  inspections: Map<string, Inspection>;
  hasBlock: boolean;
  requiresForce: boolean;
}

async function prepareRemoval(root: string, taskRoot: string, names: string[], force: boolean): Promise<RemovalPreflight> {
  const manifest = await loadActiveTask(root, taskRoot, 'remove-repo');
  const { targets, alreadyRemoved } = await classifyRemoval(taskRoot, manifest, names);
  await assertNoLiveRepoHooks(root, manifest.task.id, targets.map((target) => target.name));
  const inspections = new Map<string, Inspection>();
  let hasBlock = false;
  let requiresForce = false;
  for (const target of targets) {
    const inspection = target.finish ? await newInspection(taskRoot, target) : await inspectCheckout(taskRoot, target, force);
    if (target.finish) {
      const point = target.point as RestorePoint;
      inspection.plan.head = point.head;
      inspection.plan.snapshot = point.snapshot !== null;
      inspection.plan.bundle = point.bundle !== null;
      inspection.plan.bundleCommits = point.bundle?.commits ?? 0;
    } else {
      inspection.plan.snapshot = force && inspection.plan.dirty.tracked.length + inspection.snapshotFiles.length > 0;
    }
    inspections.set(target.name, inspection);
    const { blockers } = inspection.plan;
    requiresForce ||= blockers.some((blocker) => blocker.forceable);
    hasBlock ||= blockers.some((blocker) => !blocker.forceable || !force);
  }
  return { manifest, targets, alreadyRemoved, inspections, hasBlock, requiresForce };
}

function removalPlans(preflight: RemovalPreflight): Record<string, RemovalPlanEntry> {
  return Object.fromEntries([...preflight.inspections].map(([name, inspection]) => [name, inspection.plan]));
}

function assertRemovable(preflight: RemovalPreflight, force: boolean): void {
  if (!preflight.hasBlock) {
    return;
  }
  const hard = [...preflight.inspections.values()].flatMap((inspection) => inspection.plan.blockers.filter((blocker) => !blocker.forceable));
  throw blockingError(
    'Repository state blocks removal.',
    hard.length > 0
      ? `Resolve the non-forceable blockers in details.plan; --force does not override them. ${[...new Set(hard.map((blocker) => blocker.hint).filter(Boolean))].join(' ')}`.trim()
      : 'Commit, push or discard the changes listed in details.plan, or re-run with --force to keep them in a restore point.',
    { force, hasBlock: true, requiresForce: preflight.requiresForce, plan: removalPlans(preflight) }
  );
}

async function createPoint(root: string, taskRoot: string, manifest: Manifest, target: RemoveTarget, inspection: Inspection, force: boolean): Promise<RestorePoint> {
  const { plan } = inspection;
  const point: RestorePoint = {
    schemaVersion: 1,
    id: newRestorePointId(new Date(), target.point?.id),
    taskId: manifest.task.id,
    repo: target.name,
    state: 'prepared',
    createdAt: new Date().toISOString(),
    removedAt: null,
    restoredAt: null,
    discardedAt: null,
    force,
    backend: target.backend,
    manifestEntry: structuredClone(target.repo),
    checkout: { path: target.repo.path, present: plan.checkout.present },
    head: plan.head,
    branches: inspection.branches,
    bundle: null,
    snapshot: null,
    status: inspection.status,
    discarded: plan.discarded,
    stashes: force ? inspection.stashes : [],
    sparseCheckout: inspection.sparseCheckout,
    trashPath: null
  };
  await removeStagingDirectories(taskRoot, target.name);
  const entry = await repoEntryWithUnknownKeys(taskRoot, target.name);
  await createRestorePoint(taskRoot, point, async (directory) => {
    if (entry !== null) {
      await saveManifestEntry(directory, entry);
    }
    const repoPath = repoWorkingPath(taskRoot, target.repo);
    if (plan.bundle) {
      const bundleFile = path.join(directory, 'repo.bundle');
      const stashRefs = point.stashes.map((_, index) => `${rootStorage(root).refNamespace}stash/${index}`);
      let count = plan.unpushed.length;
      let revisions = unpushedRevisions(repoPath, target.repo);
      if (isClone(target.backend)) {
        // Stashes are not reachable from any branch; temporary refs let the bundle carry them.
        point.stashes.forEach((stash, index) => git(['update-ref', stashRefs[index], stash.sha], repoPath));
        revisions = cloneBundleRevisions(repoPath, target.repo, stashRefs);
        count = inspection.bundleCount;
      }
      try {
        requireReadable(target.name, repoPath, revisions);
        if (isClone(target.backend)) {
          requireStash(target.name, repoPath);
        }
        git(['bundle', 'create', bundleFile, ...revisions.tips, '--not', ...revisions.exclusions], repoPath);
      } finally {
        stashRefs.forEach((ref) => git(['update-ref', '-d', ref], repoPath, true));
      }
      const heads = git(['bundle', 'list-heads', bundleFile], repoPath).stdout;
      point.bundle = {
        file: 'repo.bundle',
        refs: heads.split('\n').filter(Boolean).map((line) => line.slice(line.indexOf(' ') + 1)),
        commits: count
      };
    }
    if (plan.snapshot) {
      point.snapshot = await snapshotCheckout(directory, repoPath, inspection);
      verifySnapshotApplies(directory, repoPath, point.snapshot);
      await fs.rm(path.join(directory, 'verify.index'), { force: true });
    }
  });
  return point;
}

// Like the pool's discardTree: one rename takes the checkout out, the mirror forgets it with a prune,
// and the slow deletion of the tree happens in the background. Every step can be repeated.
async function deleteCheckout(taskRoot: string, target: RemoveTarget, point: RestorePoint): Promise<void> {
  const repoPath = repoWorkingPath(taskRoot, target.repo);
  const trash = trashDirectory(taskRoot, point);
  const { cache } = target.repo;
  if (await exists(repoPath)) {
    await ensureDir(path.dirname(trash));
    if (!isClone(target.backend)) {
      // A locked worktree is skipped by prune; the lock of a start killed during a pool claim must go first.
      unlockAbandonedClaims(cache);
      unlockWorktree(cache, repoPath);
    }
    await fs.rename(repoPath, trash);
  }
  if (!isClone(target.backend)) {
    git(['--git-dir', cache, 'worktree', 'prune'], undefined, true);
  }
  if (await exists(trash)) {
    spawnBackgroundReclaim(trash);
  }
  await removeEmptyParents(taskRoot, target.repo.path);
}

async function removeOne(
  root: string,
  taskRoot: string,
  manifest: Manifest,
  target: RemoveTarget,
  inspection: Inspection,
  force: boolean
): Promise<RestorePointSummary> {
  let point = target.point;
  const recovered = target.finish;
  if (!recovered) {
    if (point && target.resume) {
      // The checkout is still in place, so the earlier attempt deleted nothing and this request decides what to capture.
      // A `removing` point is complete and may hold the only copy of its snapshot and bundle, so it stays restorable
      // (restore-repo --restore-point); a `prepared` one may be half written.
      await transitionRestorePoint(taskRoot, point, target.resume === 'removing' ? 'removed' : 'discarded');
    }
    point = await createPoint(root, taskRoot, manifest, target, inspection, force);
    // The checkout has to be what the point captured, or the removal would delete work the point does not hold.
    const observed = inspection.plan.checkout.present ? observeCheckout(repoWorkingPath(taskRoot, target.repo)) : null;
    if (observed && (observed.head !== point.head.sha || observed.branch !== point.head.branch || !sameList(observed.status, point.status))) {
      await transitionRestorePoint(taskRoot, point, 'discarded');
      throw blockingError('The repository changed while its restore point was being created.', 'Nothing was removed. Re-run the command against the current state.', {
        repo: target.name,
        restorePoint: pointSummary(point, false),
        observed
      });
    }
  }
  const active = point as RestorePoint;
  active.state = 'removing';
  active.trashPath = path.relative(taskRoot, trashDirectory(taskRoot, active));
  await saveRestorePoint(taskRoot, active);
  await deleteCheckout(taskRoot, target, active);
  if (target.inManifest) {
    delete manifest.repos[target.name];
    await writeManifest(taskRoot, manifest);
  }
  await renderTaskFiles(taskRoot, manifest, {});
  await transitionRestorePoint(taskRoot, active, 'removed');
  return pointSummary(active, recovered);
}

export async function removeReposFromTask(
  root: string,
  taskRoot: string,
  repoNames: string[],
  options: RemoveReposOptions = {}
): Promise<Record<string, unknown>> {
  const names = normalizeRepoNames(repoNames, 'remove-repo');
  const force = Boolean(options.force);
  if (options.dryRun) {
    const preflight = await prepareRemoval(root, taskRoot, names, force);
    const { manifest } = preflight;
    const removed = new Set(preflight.targets.map((target) => target.name));
    const restorePoints: Record<string, RestorePointSummary> = {};
    for (const point of preflight.alreadyRemoved) {
      restorePoints[point.repo] = pointSummary(point, false);
    }
    for (const target of preflight.targets) {
      if (target.point) {
        restorePoints[target.name] = pointSummary(target.point, target.finish);
      }
    }
    return {
      dryRun: true,
      taskRoot,
      task: manifest.task,
      force,
      hasBlock: preflight.hasBlock,
      requiresForce: preflight.requiresForce,
      removedRepos: preflight.targets.map((target) => target.name),
      alreadyRemovedRepos: preflight.alreadyRemoved.map((point) => point.repo),
      repos: Object.keys(manifest.repos).filter((name) => !removed.has(name)),
      plan: removalPlans(preflight),
      restorePoints,
      ...workspaceFields(taskRoot, manifest)
    };
  }
  const initial = await loadActiveTask(root, taskRoot, 'remove-repo');
  return withWorkspaceLocks(root, taskRoot, initial, async () => {
    // Anything seen before the locks were held may be out of date.
    const preflight = await prepareRemoval(root, taskRoot, names, force);
    assertRemovable(preflight, force);
    const { manifest } = preflight;
    const restorePoints: Record<string, RestorePointSummary> = {};
    for (const point of preflight.alreadyRemoved) {
      restorePoints[point.repo] = pointSummary(point, false);
    }
    const removedRepos: string[] = [];
    for (const [index, target] of preflight.targets.entries()) {
      try {
        restorePoints[target.name] = await removeOne(root, taskRoot, manifest, target, preflight.inspections.get(target.name) as Inspection, force);
        removedRepos.push(target.name);
      } catch (error) {
        throw withProgress(error, {
          removedRepos,
          failedRepo: target.name,
          pendingRepos: preflight.targets.slice(index + 1).map((pending) => pending.name),
          restorePoints
        });
      }
    }
    const alreadyRemovedRepos = preflight.alreadyRemoved.map((point) => point.repo);
    // The removal stands when the final doctor fails because of other repos, so the error says what was done.
    const doctor = await assertDoctorAllows(taskRoot, 'remove-repo', { removedRepos, alreadyRemovedRepos, pendingRepos: [], restorePoints }, manifest.repos);
    return {
      dryRun: false,
      taskRoot,
      task: manifest.task,
      force,
      removedRepos,
      alreadyRemovedRepos,
      repos: Object.keys(manifest.repos),
      plan: removalPlans(preflight),
      restorePoints,
      ...workspaceFields(taskRoot, manifest),
      doctor
    };
  });
}
