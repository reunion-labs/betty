import path from 'node:path';
import { parseRepoBackend, readConfig } from './config.js';
import { dependencyMigration, parseDepsMode } from './deps.js';
import type { HookOptions } from './hooks.js';
import { beginHookOperation, failHookOperation, finishHookMain, markHookMutation } from './hooks-operation.js';
import { hookOrder } from './hooks-order.js';
import { doctorTask } from './doctor.js';
import { blockingError, configError, validationError, type CliError } from './errors.js';
import { exists } from './fsutil.js';
import { expandBusinessSelection } from './business.js';
import { checkoutType, requireCheckoutProvider } from './checkout-providers.js';
import { materializationType } from './materialization.js';
import { pullLocalWorktree } from './repo-pull.js';
import { restorePointHints } from './restore-points.js';
import { assertRepoPathsUsable, readManifest, repoWorkingPath, writeManifest } from './manifest.js';
import { readRegistry, requireRepo } from './registry.js';
import { renderTaskFiles, workspaceFileName } from './templates.js';
import type { ContextSeed, Manifest, ManifestRepo, RepoCheckoutSelection } from './types.js';
import { cliName } from './distribution.js';
import { doctorAllowsLifecycle, repoSelectionFlags, prepareRepoPathParents, preflightCheckouts, globalHookEvents, type StartTaskLocalRefresh, type TaskRepoMutationOptions } from './task-common.js';
import { sourceBackendWarning, sourceBranchStatuses } from './source-backend.js';
import { provisionRepos, quarantinedResult, seedProvision, seedResult, withQuarantined, type QuarantinedCheckout } from './task-provision.js';
import { assertCheckoutProviders, assertExistingRepoSelectionCompatible, assertBaseRefOverrides, assertSeedPathRepos } from './task-validation.js';
import { buildManifestRepo, planRepoTaskPaths } from './task-manifest-build.js';

// A manifest entry whose checkout was never finished: a failed add-repo writes the entry before it provisions. The
// directory is missing, or materialization stopped before it recorded a baseline (a source-backend checkout that was
// dirty legitimately keeps a null one).
async function checkoutIncomplete(taskRoot: string, repo: ManifestRepo): Promise<boolean> {
  return (materializationType(repo) !== 'dangerously-cursor-source' && repo.base_ref_resolved_sha === null) ||
    !await exists(repoWorkingPath(taskRoot, repo));
}

// The checkouts remove-repo takes (removal-common.ts checkoutOf): a worktree, or the clone of a provider that can
// recreate it.
function removable(repo: ManifestRepo): boolean {
  return materializationType(repo) !== 'dangerously-cursor-source' &&
    (checkoutType(repo) === 'full' || requireCheckoutProvider(checkoutType(repo)).restore !== undefined);
}

// Such an entry fails the doctor gate of every later add-repo, whichever repo it adds, so the error names those repos
// and the two ways out, and points to doctor's repair when the doctor found something it can repair.
async function doctorGateError(taskRoot: string, manifest: Manifest, doctor: Record<string, unknown>): Promise<CliError> {
  const incompleteRepos: string[] = [];
  for (const [name, repo] of Object.entries(manifest.repos)) {
    if (await checkoutIncomplete(taskRoot, repo)) {
      incompleteRepos.push(name);
    }
  }
  const task = path.basename(taskRoot);
  const steps: string[] = [];
  if (incompleteRepos.length > 0) {
    const finish = incompleteRepos.flatMap((name) => repoSelectionFlags(name, manifest.repos[name])).join(' ');
    // remove-repo refuses a whole call that names a repo it does not take, and one that takes only some of them still
    // fails its doctor on the rest, so it is a way out only when it takes them all.
    const removeFlags = incompleteRepos.map((name) => `--repo ${name}`).join(' ');
    const remove = incompleteRepos.every((name) => removable(manifest.repos[name]))
      ? `, or take them out of the task with \`${cliName()} remove-repo ${task} ${removeFlags} --json\``
      : '';
    steps.push(`These repos have no finished checkout: ${incompleteRepos.join(', ')}. Finish them with \`${cliName()} add-repo ${task} ${finish} --json\`${remove}.`);
  }
  if (Number((doctor.summary as Record<string, unknown>).repairable) > 0) {
    steps.push(`Fix the repairable checks with \`${cliName()} doctor ${task} --repair --execute --json\`.`);
  }
  steps.push(`Run \`${cliName()} doctor ${task} --json\` for details before using this workspace.`);
  return validationError('Task doctor failed after add-repo.', steps.join(' '), { taskRoot, doctor, incompleteRepos });
}

export async function addReposToTask(
  root: string,
  taskRoot: string,
  repoNames: string[],
  seed: Pick<ContextSeed, 'baseRefs'> = {},
  options: TaskRepoMutationOptions = {}
): Promise<Record<string, unknown>> {
  if (options.deps !== undefined) parseDepsMode(options.deps);
  const manifest = await readManifest(taskRoot);
  // A child task's baselines are parent commits; add-repo resolves base refs from origin.
  if (manifest.task.parent_id) {
    throw validationError(
      'add-repo does not support child tasks.',
      'A child task keeps the repositories chosen at child create. Create another child task from the parent with the repositories you need.',
      { taskRoot, parentId: manifest.task.parent_id }
    );
  }
  assertCheckoutProviders(manifest.repos);
  const expanded = await expandBusinessSelection(root, options.businessRepoPairs || [], options.businessAllNames || [], repoNames);
  const selectedRepoNames = expanded.selections.map((selection) => selection.repo);
  if (selectedRepoNames.length === 0) {
    throw configError(
      'At least one --repo, --business-repo, or --business-all is required for add-repo.',
      `Pass --repo <name>, repeated for more repos; \`${cliName()} repo ls --json\` lists the registered names.`
    );
  }
  const registry = await readRegistry(root);
  const config = await readConfig(root);
  const repoBackend = options.repoBackend ? parseRepoBackend(options.repoBackend) : config.workspace.repo_backend;
  assertBaseRefOverrides(selectedRepoNames, seed.baseRefs);
  assertSeedPathRepos(selectedRepoNames, options.seedPaths);
  for (const selection of expanded.selections) {
    await assertExistingRepoSelectionCompatible(root, manifest, selection, registry, seed.baseRefs, options.repoBackend);
  }

  const addedRepos: string[] = [];
  const alreadyPresentRepos: string[] = [];
  const newSelections: RepoCheckoutSelection[] = [];
  for (const selection of expanded.selections) {
    if (manifest.repos[selection.repo]) {
      alreadyPresentRepos.push(selection.repo);
      continue;
    }
    addedRepos.push(selection.repo);
    newSelections.push(selection);
  }
  const repoPaths = planRepoTaskPaths(newSelections, registry, manifest.repos);
  const newRepos: Manifest['repos'] = {};
  for (const selection of newSelections) {
    newRepos[selection.repo] = await buildManifestRepo(
      root,
      manifest.task.slug,
      manifest.task.id,
      selection,
      registry,
      seed.baseRefs,
      repoBackend,
      repoPaths[selection.repo]
    );
  }
  const allRepoPaths = [...Object.values(manifest.repos).map((repo) => repo.path), ...Object.values(newRepos).map((repo) => repo.path)];
  assertRepoPathsUsable(taskRoot, allRepoPaths);
  const includeIncompleteRepos = async (): Promise<void> => {
    for (const name of [...alreadyPresentRepos]) {
      if (await checkoutIncomplete(taskRoot, manifest.repos[name])) {
        addedRepos.push(name);
        alreadyPresentRepos.splice(alreadyPresentRepos.indexOf(name), 1);
      }
    }
  };
  // A repository removed with remove-repo comes back as a new checkout here, not as the removed one.
  const restorePointHintFields = async (): Promise<{ restorePointHints?: Awaited<ReturnType<typeof restorePointHints>> }> => {
    const hints = await restorePointHints(taskRoot, addedRepos);
    return hints.length > 0 ? { restorePointHints: hints } : {};
  };
  if (options.dryRun) {
    await includeIncompleteRepos();
    return { dryRun: true, taskRoot, task: manifest.task, addedRepos, alreadyPresentRepos, ...await restorePointHintFields(),
      hooks: [], hookOrder: hookOrder(await globalHookEvents(root, taskRoot, manifest,
        addedRepos.length ? ['workspace.repos.added', 'workspace.operation.failed'] : ['workspace.operation.failed'], options.hookExecutor)),
      repoHooks: 'unavailable-until-materialization', dependencies: dependencyMigration(options.deps !== undefined),
      ...sourceBackendWarning({ ...manifest.repos, ...newRepos }) };
  }
  preflightCheckouts('add-repo', { ...manifest.repos, ...newRepos });
  const hookOptions: HookOptions = { operation: 'add-repo', repos: addedRepos, executor: options.hookExecutor };
  const quarantined: QuarantinedCheckout[] = [];
  return beginHookOperation(root, taskRoot, manifest, 'add-repo', { hookOptions }, async () => {
  try {
  if (JSON.stringify(await readManifest(taskRoot)) !== JSON.stringify(manifest)) {
    throw blockingError('Task manifest changed before add-repo acquired its operation lock.', 'Retry against the current manifest.');
  }
  // A prior add may have persisted its manifest before materialization. Resume
  // only explicitly requested missing repos; existing healthy repos stay no-op.
  await includeIncompleteRepos();
  await markHookMutation(root);
  await prepareRepoPathParents(taskRoot, allRepoPaths);

  const refreshLocalEnabled = options.refreshLocal !== false && repoBackend !== 'dangerously-cursor-source';
  const localRefresh: StartTaskLocalRefresh = { enabled: refreshLocalEnabled, repos: [] };
  if (refreshLocalEnabled) {
    for (const selection of newSelections) {
      if (selection.checkout.type !== 'full') {
        continue;
      }
      const entry = requireRepo(registry, selection.repo);
      const result = await pullLocalWorktree(entry);
      localRefresh.repos.push({ repo: selection.repo, ...result });
    }
  }

  Object.assign(manifest.repos, newRepos);
  await writeManifest(taskRoot, manifest);
  const seeds = seedProvision(options.seedPaths);
  const worktreePool = await provisionRepos(root, taskRoot, manifest, addedRepos, seeds, quarantined);
  await writeManifest(taskRoot, manifest);
  await renderTaskFiles(taskRoot, manifest, {});
  const workspaceFile = workspaceFileName(manifest);
  const doctor = await doctorTask(taskRoot);
  if (!doctorAllowsLifecycle(doctor)) {
    throw await doctorGateError(taskRoot, manifest, doctor);
  }
  return await finishHookMain(root, manifest, {
    taskRoot,
    workspaceFile,
    workspacePath: path.join(taskRoot, workspaceFile),
    task: manifest.task,
    repos: Object.keys(manifest.repos),
    addedRepos,
    alreadyPresentRepos,
    ...await restorePointHintFields(),
    businesses: expanded.businesses,
    businessRepoSelections: expanded.businessRepoSelections,
    repoSelections: expanded.selections,
    localRefresh,
    ...(worktreePool.length > 0 ? { worktreePool } : {}),
    ...quarantinedResult(quarantined),
    ...seedResult(seeds),
    sourceBranchStatus: sourceBranchStatuses(manifest, selectedRepoNames),
    doctor,
    mainOperation: 'succeeded',
    hooks: [],
    dependencies: dependencyMigration(options.deps !== undefined),
    ...sourceBackendWarning(manifest.repos)
  }, addedRepos.length ? 'workspace.repos.added' : undefined);
  } catch (error) {
    // A recovery that moved checkouts into quarantine/ before it failed says which.
    return failHookOperation(root, taskRoot, manifest, hookOptions, withQuarantined(error, quarantined));
  }
  });
}
