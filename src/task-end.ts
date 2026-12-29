import fs from 'node:fs/promises';
import path from 'node:path';
import { assertHooksAllowOperation, pendingHookResult, type HookOptions, type HookSummary } from './hooks.js';
import { beginHookOperation, currentHookOperation, dispatchLifecycleHookEvent, failHookOperation, finishHookMain, markHookMutation, prepareLifecycleHookEvent } from './hooks-operation.js';
import type { HookOperation } from './hooks-operation-store.js';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { planHooks, publicHookPlan, type HookEvent, type HookExecutor } from './hooks-config.js';
import { assertCallerConfirmation, hookOrder, type PlannedHookEvent } from './hooks-order.js';
import { assertNoLiveRepoHooks } from './hooks-store.js';
import { SUBCODES } from './error-subcodes.js';
import { CliError, asCliError, blockingError } from './errors.js';
import { copyInto, exists, removeTree } from './fsutil.js';
import { assertRepoPathsUsable, readManifest, repoWorkingPath } from './manifest.js';
import { rootPaths, rootStorage } from './paths.js';
import { TERMINATING_INFIX, spawnBackgroundReclaim, type ReclaimMode } from './reclaim.js';
import { activeChildTasks, unreadableManifests, type ChildRef } from './task-relations.js';
import type { Manifest } from './types.js';
import { measureContext } from './context-size.js';
import { cliName, displayName } from './distribution.js';
import { taskId } from './task-common.js';
import {
  buildEndPlan, partsHavePlannedPath, toEndPlan, unpushedShas, type EndPlanParts
} from './task-end-plan.js';
import { appendArchiveIndex, bundleUnpushedCommits, pruneWorktreeMirrors, putBackProtectedUntracked, stageTaskFiles, stagingWithProtectedFiles } from './task-end-archive.js';
import { recordRepos, writeEndRecord } from './task-end-record.js';

interface EndTaskOptions {
  hookExecutor?: HookExecutor;
  confirm?: string;
  archiveUntracked?: boolean;
  archiveUnpushed?: boolean;
  reclaim?: ReclaimMode;
}

// What to do about the children whose manifest cannot be read, or nothing when there is none. Moving a child away is
// the way out that loses its commits when it is done first: the end of the parent prunes the worktrees that are no
// longer where the mirror knows them, and Git in the moved checkouts then stops working.
function brokenChildrenHint(children: ChildRef[]): string | undefined {
  const broken = children.flatMap((child) => ('error' in child ? [child.root] : []));
  return broken.length === 0 ? undefined : [
    `The manifest of a child with \`error\` cannot be read, but states this task as its parent: ${broken.join(', ')}.`,
    `Repair the manifest as its error.hint says (error.details has the file and the place), or, when error.details.subcode is ${SUBCODES.unsupportedFileVersion}, leave it as it is and upgrade with \`${cliName()} update apply --json\`. Then end that child first.`,
    'If the manifest cannot be repaired, move the child out of the way, but save its commits before that. Its checkouts are under repos/ in its directory, and the end of this task cuts them off from their Git data.',
    'In each checkout, `git -C <checkout> log --oneline HEAD --not --remotes` lists the commits that no remote has: push them, or save them in the directory of the child with `git -C <checkout> bundle create <child-directory>/<name>.bundle HEAD --not --remotes`. Take the last part of the path of the checkout as <name>, and another one when two end in the same: the second bundle would replace the first.',
    'That is only about HEAD. Other branches and stash entries of a worktree stay in the shared mirror, which `git -C <checkout> rev-parse --git-common-dir` names until the child is moved: `git --git-dir <mirror> branch` and `git --git-dir <mirror> reflog refs/stash` list them, together with those of other tasks. A clone, whose .git is a directory, takes them along.',
    'Uncommitted changes are files and move along. Then move the whole directory of the child to a place outside of the agent root, and run this end again.'
  ].join(' ');
}

// The check for active children sees a child whose manifest cannot be read only when the manifest still states its
// parent. The result names every other task of the root whose manifest cannot be read, whatever it is: such a manifest
// does not prove that it is no child. This is only a notice, so it does not block and never fails the command. A child
// task has no children.
async function unreadableManifestNotice(root: string, manifest: Manifest, children: ChildRef[] = []): Promise<Record<string, unknown>> {
  if (manifest.task.parent_id) {
    return {};
  }
  const unreadable = (await unreadableManifests(root).catch(() => [])).filter(({ name }) => !children.some((child) => child.name === name));
  return unreadable.length === 0 ? {} : {
    unreadableManifests: unreadable,
    unreadableManifestsHint: `end cannot read the manifests of these tasks, so it does not know whether one of them is a child of this task, which has to end first. \`${cliName()} ls --json\` gives the error and the file of each: repair the manifest, or upgrade ${displayName()} when a newer version wrote it.`
  };
}

// What only an interrupted or failed earlier end --execute leaves behind, which --execute refuses (see below). Both
// checks are read-only, so the dry run reports them too; --execute checks again, because the dry run is a snapshot.
async function executeBlockers(root: string, manifest: Manifest): Promise<Array<Record<string, unknown>>> {
  const blockers: Array<Record<string, unknown>> = [];
  const archiveRoot = path.join(rootPaths(root).archive, manifest.task.id);
  if (await exists(archiveRoot)) blockers.push({ reason: 'archive-exists', archiveRoot });
  const staging = await stagingWithProtectedFiles(rootPaths(root).archive, manifest.task.id);
  if (staging.length > 0) blockers.push({ reason: 'stranded-staging', staging });
  return blockers;
}

// The hints of the checks in the plan for what deleting a checkout loses besides its files and the commits that Git can
// list (a clone's stash entries, the initialized submodules of any checkout, a stash or branches that cannot be read),
// which say what to do about each.
const CHECKOUT_LOSSES: unknown[] = ['unreadable-stash', 'stash-entries', 'submodules-initialized', 'unreadable-branches'];

function checkoutLossHints(parts: EndPlanParts): string[] {
  return Object.values(parts.repoPlans).flatMap((repoPlan) =>
    repoPlan.errors.filter((error) => CHECKOUT_LOSSES.includes(error.reason)).map((error) => error.hint as string));
}

// For each clone whose other local branches hold unpushed commits: the commands that push or delete those branches.
function unpushedBranchHints(parts: EndPlanParts): string[] {
  return Object.values(parts.repoPlans).flatMap((repoPlan) => (repoPlan.unpushedBranchesHint ? [repoPlan.unpushedBranchesHint] : []));
}

// Children end first, so a child never outlives the parent that its base
// commits, inherited materials and handed-back results belong to.
function activeChildrenError(children: ChildRef[], plan: unknown): CliError {
  const hint = ['End each child task before its parent; details.children lists them.', brokenChildrenHint(children)].filter(Boolean).join(' ');
  return blockingError('Task has active child tasks.', hint, { children, plan });
}

export async function endTask(
  root: string,
  taskRoot: string,
  execute: boolean,
  options: EndTaskOptions = {}
): Promise<Record<string, unknown>> {
  const manifest = await readManifest(taskRoot);
  assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  const planParts = await buildEndPlan(taskRoot, manifest);
  const children = await activeChildTasks(root, manifest.task.id);
  const plan = toEndPlan(planParts);
  const hasArchive = partsHavePlannedPath(planParts, 'archive');
  const hasUnpushed = partsHavePlannedPath(planParts, 'unpushed');
  const planEvent = (event: HookEvent) => planHooks(root, taskRoot, manifest, event, { executor: options.hookExecutor });
  const planAll = async (): Promise<PlannedHookEvent[]> => [
    { event: 'workspace.destroy.before', plan: await planEvent('workspace.destroy.before') },
    { event: 'workspace.destroy.after', plan: await planEvent('workspace.destroy.after') },
    { event: 'workspace.operation.failed', plan: await planEvent('workspace.operation.failed') }
  ];
  if (!execute) {
    const [before, after, failure] = await planAll();
    const blockers = await executeBlockers(root, manifest);
    const childrenHint = brokenChildrenHint(children);
    return {
      dryRun: true,
      task: manifest.task,
      hasBlock: planParts.hasBlock || children.length > 0 || blockers.length > 0,
      ...(children.length > 0 ? { children } : {}),
      ...(childrenHint ? { childrenHint } : {}),
      ...(await unreadableManifestNotice(root, manifest, children)),
      ...(blockers.length > 0 ? { executeBlockers: blockers } : {}),
      contextSize: measureContext(taskRoot),
      requiresArchiveUntracked: hasArchive,
      requiresArchiveUnpushed: hasUnpushed,
      plan,
      hooks: { before: publicHookPlan(before!.plan), after: publicHookPlan(after!.plan), failure: publicHookPlan(failure!.plan) },
      hookOrder: hookOrder([before!, after!, failure!])
    };
  }
  if (children.length > 0) {
    throw activeChildrenError(children, plan);
  }
  if (planParts.hasBlock) {
    throw blockingError(
      'Task has blocking repository state.',
      ['Commit, discard, export patches, or repair unreadable repos before end --execute.', ...checkoutLossHints(planParts)].join(' '),
      { plan }
    );
  }
  if (hasArchive && !options.archiveUntracked) {
    throw blockingError('Task has protected untracked files.', 'Re-run with --archive-untracked to archive them before teardown.', {
      plan
    });
  }
  if (hasUnpushed && !options.archiveUnpushed) {
    // The command keeps --archive-untracked when it was given: protected files were refused before this point otherwise.
    const flags = options.archiveUntracked ? ' --archive-untracked' : '';
    throw blockingError(
      'Task has commits that no remote-tracking branch contains.',
      [
        `Push them (run git fetch origin first if they are already pushed), or save them as Git bundles in the archive before teardown with \`${cliName()} end ${path.basename(taskRoot)} --execute${flags} --archive-unpushed --json\`.`,
        ...unpushedBranchHints(planParts)
      ].join(' '),
      { plan }
    );
  }
  const archiveFinal = path.join(rootPaths(root).archive, manifest.task.id);
  // Only an interrupted or failed end --execute leaves either of these behind, and
  // they may hold the only copy of the protected files that run moved out of the
  // repos; only gc --delete-protected deletes a leftover staging directory that holds them.
  if (await exists(archiveFinal)) {
    throw blockingError(
      'An archive for this task already exists.',
      'An earlier end --execute was interrupted or failed after archiving. Copy anything you still need from it back into the repos, move it out of archive/, then retry.',
      { archiveRoot: archiveFinal }
    );
  }
  const strandedStaging = await stagingWithProtectedFiles(rootPaths(root).archive, manifest.task.id);
  if (strandedStaging.length > 0) {
    throw blockingError(
      'An earlier end --execute left protected files in a staging directory.',
      `It was interrupted or failed after moving them out of the task. \`${cliName()} gc --dry-run --json\` removes nothing and lists every leftover staging directory, with holdsProtectedFiles true for each that still holds protected files. Copy anything under protected-untracked/<repo>/ that is missing from the repos back to its path, and anything under task-files/ that is missing from the task root back beside it, then remove that directory: \`${cliName()} gc --delete-protected --json\` removes it, together with every other staging directory the dry run lists with holdsProtectedFiles true, of any task, so copy those back first too or remove this one yourself. Then retry.`,
      { staging: strandedStaging }
    );
  }
  await assertCallerConfirmation('workspace.destroy.before', 'destroy', manifest, taskRoot, await planEvent('workspace.destroy.before'), options.confirm,
    async () => hookOrder(await planAll()));
  const hookOptions: HookOptions = { operation: 'destroy', executor: options.hookExecutor, confirm: options.confirm };
  return beginHookOperation(root, taskRoot, manifest, 'destroy', { options, hookOptions },
    () => executePreparedEnd(root, currentHookOperation()!));
}

async function executePreparedEnd(root: string, operation: HookOperation): Promise<Record<string, unknown>> {
  const { taskRoot } = operation;
  const options = operation.input.options as EndTaskOptions;
  const manifest = await readManifest(taskRoot);
  if (JSON.stringify(manifest) !== JSON.stringify(operation.manifest)) throw blockingError('Task manifest changed before end acquired its operation lock.', 'Retry against the current manifest.');
  assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  const planParts = await buildEndPlan(taskRoot, manifest);
  const plan = toEndPlan(planParts);
  // child create records a child while holding this lock, so this check also
  // sees a child created after the one in endTask.
  const children = await activeChildTasks(root, manifest.task.id);
  if (children.length > 0) {
    throw activeChildrenError(children, plan);
  }
  if (planParts.hasBlock || (partsHavePlannedPath(planParts, 'archive') && !options.archiveUntracked)
    || (partsHavePlannedPath(planParts, 'unpushed') && !options.archiveUnpushed)) {
    throw blockingError('Task state changed before end acquired its operation lock.', 'Inspect the current repository state before retrying.', { plan });
  }
  const releaseHookLock = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true });
  let endResult: Record<string, unknown> | undefined;
  let operationError: unknown;
  try {
  const hookOptions = operation.input.hookOptions as HookOptions;
  let before: HookSummary;
  try {
    await assertNoLiveRepoHooks(root, manifest.task.id);
    // Freeze every deferred execution closure before any archive/removal action.
    const beforeEvent = await prepareLifecycleHookEvent(root, taskRoot, manifest, 'workspace.destroy.before', hookOptions);
    // The after and failure records are not read here. Preparing them caches their ids in
    // operation.events, which freezes their Hook closures for finishHookMain and failHookOperation.
    await prepareLifecycleHookEvent(root, taskRoot, manifest, 'workspace.destroy.after', hookOptions);
    await prepareLifecycleHookEvent(root, taskRoot, manifest, 'workspace.operation.failed', hookOptions);
    before = await dispatchLifecycleHookEvent(root, beforeEvent, pendingHookResult);
    assertHooksAllowOperation(before);
  } catch (error) {
    return await failHookOperation(root, taskRoot, manifest, hookOptions, error);
  }
  await markHookMutation(root);
  const archiveFinal = path.join(rootPaths(root).archive, manifest.task.id);
  let committed = false;
  let unpushedBundles: Array<Record<string, unknown>> = [];
  let archiveIndex: string | null = null;
  let endRecord: string | null = null;
  const notice = await unreadableManifestNotice(root, manifest);
  try {
  const archiveStaging = path.join(rootPaths(root).archive, `${manifest.task.id}${TERMINATING_INFIX}${Date.now()}-${taskId()}`);
  await stageTaskFiles(taskRoot, manifest, archiveStaging);
  // Bundling only reads the repos, so it runs before protected files are moved
  // out of them: a failed bundle can discard the staging copy without losing work.
  try {
    unpushedBundles = await bundleUnpushedCommits(taskRoot, manifest, planParts.repoPlans, archiveStaging, archiveFinal);
  } catch (error) {
    await removeTree(archiveStaging);
    throw error;
  }
  // Each entry is recorded once its staged copy is complete and before it is removed
  // from the repo, so a failure part-way can put back everything already taken out.
  const moved: Record<string, string[]> = {};
  const movedTaskFiles: string[] = [];
  try {
    if (planParts.taskFiles) {
      for (const filePath of planParts.taskFiles.archive) {
        await copyInto(path.join(taskRoot, filePath), path.join(archiveStaging, 'task-files', filePath));
        movedTaskFiles.push(filePath);
        await removeTree(path.join(taskRoot, filePath));
      }
    }
    for (const [name, repoPlan] of Object.entries(planParts.repoPlans)) {
      const repoPath = repoWorkingPath(taskRoot, manifest.repos[name]!);
      moved[name] = [];
      // Rescue protected/untracked work into the archive. Build/cache artifacts in
      // the delete bucket are intentionally NOT unlinked here: the whole task root is
      // renamed to a sentinel below and reclaimed wholesale, so deleting a large
      // node_modules file-by-file in the foreground would just reintroduce the stall.
      for (const filePath of repoPlan.archive) {
        await copyInto(path.join(repoPath, filePath), path.join(archiveStaging, 'protected-untracked', name, filePath));
        moved[name].push(filePath);
        await removeTree(path.join(repoPath, filePath));
      }
    }
  } catch (error) {
    const restoredAside = await putBackProtectedUntracked(taskRoot, manifest, moved, archiveStaging, movedTaskFiles, rootStorage(root).restoredInfix);
    throw blockingError(
      'Could not move protected untracked files into the archive.',
      'Any protected files already moved were put back into the task. Fix the failure in details.error (for example file permissions), then retry end --execute.',
      { error: asCliError(error).message, restoredAside }
    );
  }
  // Re-plan to catch state that changed during archival. Delete-bucket entries are
  // expected to remain (they ride along with the sentinel and are reclaimed with
  // it); a new block, a still-unarchived protected/untracked entry, or a different
  // set of unpushed commits than the bundles captured aborts.
  const finalParts = await buildEndPlan(taskRoot, manifest);
  const unpushedChanged = Object.keys(manifest.repos).some(
    (name) => unpushedShas(finalParts.repoPlans[name]!) !== unpushedShas(planParts.repoPlans[name]!)
  );
  if (finalParts.hasBlock || partsHavePlannedPath(finalParts, 'archive') || unpushedChanged) {
    const restoredAside = await putBackProtectedUntracked(taskRoot, manifest, moved, archiveStaging, movedTaskFiles, rootStorage(root).restoredInfix);
    throw blockingError(
      'Task state changed during teardown.',
      'Any protected files already moved were put back into the task. Inspect the final plan before retrying end --execute.',
      { plan: toEndPlan(finalParts), restoredAside }
    );
  }
  const repoRecords = recordRepos(taskRoot, manifest, finalParts.repoPlans);
  // Until the task root is renamed the task is still live, so a failure of either
  // rename puts the moved files back and discards the new archive wherever it is.
  const terminatingTaskRoot = `${taskRoot}${TERMINATING_INFIX}${Date.now()}-${taskId()}`;
  let archiveDir = archiveStaging;
  try {
    await fs.rename(archiveStaging, archiveFinal);
    archiveDir = archiveFinal;
    // The rename below is the atomic commit point of teardown: once the task root
    // carries the `.terminating-` infix it is logically gone (ls, resolveTask, and
    // mirror scans all skip it). Freeing the disk underneath it is a separate,
    // potentially slow recursive unlink that does not need to block the caller.
    await fs.rename(taskRoot, terminatingTaskRoot);
  } catch (error) {
    const restoredAside = await putBackProtectedUntracked(taskRoot, manifest, moved, archiveDir, movedTaskFiles, rootStorage(root).restoredInfix);
    throw blockingError(
      'Could not finish teardown.',
      'Any protected files already moved were put back into the task and the new archive was removed. Fix the failure in details.error (for example directory permissions), then retry end --execute.',
      { error: asCliError(error).message, restoredAside }
    );
  }
  committed = true;
  const endedAt = new Date().toISOString();
  archiveIndex = await appendArchiveIndex(root, manifest, archiveFinal, taskRoot, endedAt);
  endRecord = await writeEndRecord(archiveFinal, manifest, endedAt, repoRecords);
  const worktreePrune = pruneWorktreeMirrors(manifest, taskRoot);
  const reclaimMode: ReclaimMode = options.reclaim ?? 'background';
  let reclaim: Record<string, unknown>;
  if (reclaimMode === 'sync') {
    await removeTree(terminatingTaskRoot);
    reclaim = { mode: 'sync', sentinel: terminatingTaskRoot, reclaimed: true };
  } else {
    const pid = spawnBackgroundReclaim(terminatingTaskRoot);
    reclaim = { mode: 'background', sentinel: terminatingTaskRoot, pid };
  }
  return endResult = await finishHookMain(root, manifest, { dryRun: false, mainOperation: 'succeeded', archiveRoot: archiveFinal, archiveIndex, endRecord,
    removedTaskRoot: taskRoot, reclaim, worktreePrune, unpushedBundles, ...notice, plan, hooks: [before] }, 'workspace.destroy.after');
  } catch (error) {
    if (committed) {
      return endResult = await finishHookMain(root, manifest, { dryRun: false, mainOperation: 'succeeded', archiveRoot: archiveFinal, archiveIndex, endRecord,
        removedTaskRoot: taskRoot, maintenanceError: (error as Error).message, unpushedBundles, ...notice, hooks: [before], plan }, 'workspace.destroy.after');
    }
    return await failHookOperation(root, taskRoot, manifest, hookOptions, error);
  }
  } catch (error) {
    operationError = error;
  } finally {
    try { await releaseHookLock(); }
    catch (error) {
      if (!endResult) throw error;
      endResult.maintenanceError = `${endResult.maintenanceError ?? ''} Hook lock release failed: ${(error as Error).message}`.trim();
    }
  }
  throw operationError;
}
