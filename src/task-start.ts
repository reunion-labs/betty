import path from 'node:path';
import { parseRepoBackend, readConfig } from './config.js';
import { dependencyMigration, parseDepsMode } from './deps.js';
import { assertHooksAllowOperation, pendingHookResult, type HookOptions } from './hooks.js';
import { beginHookOperation, currentHookOperation, failHookOperation, finishHookMain, lifecycleHooks, markHookMutation, resumedHooksWaitCommand } from './hooks-operation.js';
import type { HookOperation } from './hooks-operation-store.js';
import { planHooks, publicHookPlan } from './hooks-config.js';
import { assertCallerConfirmation, hookOrder } from './hooks-order.js';
import { doctorTask } from './doctor.js';
import { CliError, asCliError, blockingError, configError, validationError } from './errors.js';
import { ensureDir, exists, removePath } from './fsutil.js';
import { readPersonalPrompt } from './personal-prompt.js';
import { expandBusinessSelection } from './business.js';
import { materializationType } from './materialization.js';
import { pullLocalWorktree } from './repo-pull.js';
import { assertRepoPathsUsable, readManifest, writeManifest } from './manifest.js';
import { rootPaths, rootStorage, slugify, slugIsNameHash } from './paths.js';
import { readRegistry, requireRepo } from './registry.js';
import { clearStartFailure, recordStartFailure, renderTaskFiles, workspaceFileName } from './templates.js';
import type { ContextSeed, Manifest, RepoRegistry } from './types.js';
import { cliName } from './distribution.js';
import { taskId, doctorAllowsLifecycle, prepareRepoPathParents, preflightCheckouts, globalHookEvents, repoSelectionFlags, type StartTaskLocalRefresh, type TaskRepoMutationOptions } from './task-common.js';
import { hasSourceBackend, sourceBackendWarning, sourceBranchStatuses, precheckSourceRepos } from './source-backend.js';
import { findTaskRootsBySlug } from './task-query.js';
import { provisionRepos, quarantinedResult, seedProvision, seedResult, type QuarantinedCheckout } from './task-provision.js';
import { assertCheckoutProviders, assertResumeMaterializationCompatible, assertResumeCompatible, assertResumeCheckoutCompatible, assertResumeSourceCompatible, assertNoReposExclusivity, assertBaseRefOverrides, assertSeedPathRepos, assertResumeBaseRefsCompatible, assertResumeInstructionsCompatible } from './task-validation.js';
import { buildManifest } from './task-manifest-build.js';

interface StartContinuationInput extends Record<string, unknown> {
  seed: ContextSeed; options: TaskRepoMutationOptions; registry: RepoRegistry;
  expanded: Awaited<ReturnType<typeof expandBusinessSelection>>;
  taskRepoPaths: string[]; refreshLocalEnabled: boolean; resumed: boolean; hookOptions: HookOptions;
}

export async function startTask(
  root: string,
  rawSlug: string,
  repoNames: string[],
  seed: ContextSeed,
  options: TaskRepoMutationOptions = {}
): Promise<Record<string, unknown>> {
  if (options.deps !== undefined) parseDepsMode(options.deps);
  const derivedSlug = slugify(rawSlug);
  const id = taskId();
  // Mutex validation depends only on the raw invocation flags, so it runs before
  // registry/business expansion: --no-repos combined with an unregistered --repo
  // must report the flag conflict, not send the agent off to register anything.
  const repositoryFree =
    Boolean(options.noRepos) ||
    (repoNames.length === 0 && !options.businessRepoPairs?.length && !options.businessAllNames?.length);
  if (repositoryFree) {
    assertNoReposExclusivity(options, seed, repoNames);
  }
  const expanded = await expandBusinessSelection(root, options.businessRepoPairs || [], options.businessAllNames || [], repoNames);
  const selectedRepoNames = expanded.selections.map((selection) => selection.repo);
  if (!repositoryFree && selectedRepoNames.length === 0) {
    throw configError(
      'The repository selection expanded to no repositories.',
      'Check that every --business-all business has registered repositories, or select repositories with --repo.'
    );
  }
  const registry = await readRegistry(root);
  const config = await readConfig(root);
  const repoBackend = options.repoBackend ? parseRepoBackend(options.repoBackend) : config.workspace.repo_backend;
  assertBaseRefOverrides(selectedRepoNames, seed.baseRefs);
  assertSeedPathRepos(selectedRepoNames, options.seedPaths);
  // An existing task whose slug is the name exactly as given comes first: slugify does not give back every slug a task
  // has (the 80-character cut can end one in `-`, and an earlier version kept a leading `.` or `-` or a trailing
  // `.` or `.lock` in the slug of a repository-free task). The name only ever selects among the task directories that
  // exist; a new task always gets the derived slug.
  const name = rawSlug.trim();
  const exactTaskRoots = name === derivedSlug ? [] : await findTaskRootsBySlug(root, name);
  const slug = exactTaskRoots.length ? name : derivedSlug;
  const existingTaskRoots = exactTaskRoots.length ? exactTaskRoots : await findTaskRootsBySlug(root, slug);
  if (existingTaskRoots.length > 1) {
    throw validationError('Multiple active tasks match this slug.', 'Use a unique slug for a new task.', {
      slug,
      taskRoots: existingTaskRoots
    });
  }
  const taskRoot = existingTaskRoots[0] || path.join(rootPaths(root).tasks, `task-${slug}-${id}`);
  const resumed = Boolean(existingTaskRoots[0]);
  // The personal prompt is snapshotted at creation. A resumed task keeps its
  // snapshot, which only `prompt sync` replaces, so rendering stays deterministic
  // for repair and add-repo.
  const personalPrompt = resumed ? '' : (await readPersonalPrompt(root)).prompt;
  const manifest = resumed
    ? await readManifest(taskRoot)
    : await buildManifest(root, slug, id, expanded.selections, registry, seed, repoBackend, personalPrompt, options.instructions);
  if (resumed) {
    if (manifest.task.parent_id) {
      throw validationError(
        'The slug belongs to a child task, which start cannot resume.',
        `Use a different slug for a new task. If creating the child task failed, end it with \`${cliName()} end ${path.basename(taskRoot)} --execute --json\` and run ${cliName()} child create again.`,
        { childRoot: taskRoot, parentId: manifest.task.parent_id }
      );
    }
    assertCheckoutProviders(manifest.repos);
    assertResumeCompatible(manifest, selectedRepoNames);
    assertResumeCheckoutCompatible(manifest, expanded.selections);
    assertResumeMaterializationCompatible(manifest, options.repoBackend);
    await assertResumeSourceCompatible(root, manifest, registry);
    assertResumeBaseRefsCompatible(manifest, seed.baseRefs);
    assertResumeInstructionsCompatible(taskRoot, manifest, options.instructions);
  }
  assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  const taskRepoPaths = Object.values(manifest.repos).map((repo) => repo.path);
  const selectedFullRepos = expanded.selections
    .filter((selection) => selection.checkout.type === 'full')
    .map((selection) => manifest.repos[selection.repo]!);
  const onlySourceRepos =
    selectedFullRepos.length > 0 && selectedFullRepos.every((repo) => materializationType(repo) === 'dangerously-cursor-source');
  const refreshLocalEnabled = options.refreshLocal !== false && !onlySourceRepos;
  // Refresh local source worktrees before manifest/mirror provisioning so the
  // subsequent ensureMirror() and worktree provisioning see the user's latest commits.
  // Skipping is non-destructive (dirty / detached / no-upstream / missing
  // local_path), so the refresh never blocks task creation.
  const hookOptions: HookOptions = { operation: 'create', executor: options.hookExecutor, confirm: options.confirm };
  const before = resumed ? [] : await planHooks(root, taskRoot, manifest, 'workspace.create.before', { executor: options.hookExecutor });
  const order = async () => hookOrder([...(resumed ? [] : [{ event: 'workspace.create.before' as const, plan: before }]),
    ...await globalHookEvents(root, taskRoot, manifest, resumed ? ['workspace.operation.failed'] : ['workspace.create.after', 'workspace.operation.failed'], options.hookExecutor)]);
  const hint = resumed ? resumedHint(name, taskRoot, manifest) : undefined;
  if (options.dryRun) {
    return { dryRun: true, taskRoot, task: manifest.task, resumed, ...(hint ? { resumedHint: hint } : {}), repos: Object.keys(manifest.repos),
      hooks: publicHookPlan(before), hookOrder: await order(),
      repoHooks: 'unavailable-until-materialization', dependencies: dependencyMigration(options.deps !== undefined),
      ...sourceBackendWarning(manifest.repos) };
  }
  preflightCheckouts('start', manifest.repos);
  await assertCallerConfirmation('workspace.create.before', 'create', manifest, taskRoot, before, options.confirm, order);
  const input: StartContinuationInput = { seed, options, registry, expanded, taskRepoPaths, refreshLocalEnabled, resumed, hookOptions };
  const result = await beginHookOperation(root, taskRoot, manifest, 'create', input,
    () => executePreparedStart(root, currentHookOperation()!));
  // Added to what the operation returns, not to the result its record keeps under the root: the given name stays out of
  // that record (the command log of the task has the result as printed, as for every field).
  return hint ? Object.fromEntries(Object.entries(result).flatMap((entry) => entry[0] === 'resumed' ? [entry, ['resumedHint', hint]] : [entry])) : result;
}

// A name is not the slug of the task it resumes when more than case and white space set them apart: another name that
// gives the same slug, which may not be the name the task was created with (the manifest does not keep that name). A
// name whose slug is the hash of the whole name is the exception: no other name has that slug, so there is nothing to
// say. The command for a new task has the repo selection of this task, which this start passed the resume checks
// with, and a placeholder for the name, which only the caller can choose.
function resumedHint(name: string, taskRoot: string, manifest: Manifest): string | undefined {
  const { slug, created_at: createdAt, workspace_name: workspaceName } = manifest.task;
  if (name.toLowerCase() === slug || slugIsNameHash(name)) return undefined;
  const selection = Object.entries(manifest.repos).flatMap(([repoName, entry]) => repoSelectionFlags(repoName, entry)).map((flag) => ` ${flag}`).join('');
  return `The name ${JSON.stringify(name)} has the slug \`${slug}\`, the slug of the task this start resumed: ${path.basename(taskRoot)}, created at ${createdAt}${workspaceName ? `, workspace name ${JSON.stringify(workspaceName)}` : ''}. ` +
    `If you meant a new task, start one under a name whose slug differs, \`${cliName()} start <new-name>${selection} --json\` with that name in place of <new-name>: ` +
    "the slug keeps only a-z, 0-9, '.', '_' and '-' of the lower-cased name and at most 80 characters, so names that differ only in other characters, in case or after the 80th character share a slug (a name with none of those characters and a character outside ASCII gets a slug from a hash of the whole name instead).";
}

async function executePreparedStart(root: string, operation: HookOperation): Promise<Record<string, unknown>> {
  const { taskRoot, manifest } = operation;
  const { seed, options, registry, expanded, taskRepoPaths, refreshLocalEnabled, resumed, hookOptions } = operation.input as StartContinuationInput;
  const roots = await findTaskRootsBySlug(root, manifest.task.slug);
  if ((!resumed && roots.length) || (resumed && (roots.length !== 1 || roots[0] !== taskRoot))) {
    throw blockingError('Task selection changed before creation acquired its operation lock.', 'Inspect the current tasks and retry the command.');
  }
  if (resumed && JSON.stringify(await readManifest(taskRoot)) !== JSON.stringify(manifest)) {
    throw blockingError('Task manifest changed before resume acquired its operation lock.', 'Retry against the current manifest.');
  }
  if (!resumed && await exists(taskRoot)) throw blockingError('The reserved creation path already exists.', 'Inspect the interrupted operation before creating or reusing this workspace.', { taskRoot });
  assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  const hooks: unknown[] = [];
  const localRefresh: StartTaskLocalRefresh = { enabled: refreshLocalEnabled, repos: [] };
  const quarantined: QuarantinedCheckout[] = [];
  let taskFilesRendered = false;
  try {
    if (!resumed) {
      const before = await lifecycleHooks(root, taskRoot, manifest, 'workspace.create.before', hookOptions, pendingHookResult);
      hooks.push(before);
      assertHooksAllowOperation(before);
    }
    await markHookMutation(root);
    await ensureDir(taskRoot);
    await prepareRepoPathParents(taskRoot, taskRepoPaths);
    if (!resumed) {
      precheckSourceRepos(manifest, new Set(Object.keys(manifest.repos)));
    }
    if (refreshLocalEnabled) {
      for (const selection of expanded.selections) {
        if (selection.checkout.type !== 'full') {
          continue;
        }
        const repoName = selection.repo;
        if (materializationType(manifest.repos[repoName]) === 'dangerously-cursor-source') {
          continue;
        }
        const entry = requireRepo(registry, repoName);
        const result = await pullLocalWorktree(entry);
        localRefresh.repos.push({ repo: repoName, ...result });
      }
    }
    await ensureDir(path.join(taskRoot, 'archive'));
    await ensureDir(path.join(taskRoot, 'quarantine'));
    await writeManifest(taskRoot, manifest);
    // Render task surfaces and the seeded current-task.md before provisioning, so a
    // start that fails on a repo still leaves a readable workspace and its seed.
    await renderTaskFiles(taskRoot, manifest, seed);
    taskFilesRendered = true;
    const seeds = seedProvision(options.seedPaths);
    const worktreePool = await provisionRepos(root, taskRoot, manifest, undefined, seeds, quarantined);

    await writeManifest(taskRoot, manifest);
    await renderTaskFiles(taskRoot, manifest, seed);
    const workspaceFile = workspaceFileName(manifest);
    const doctor = await doctorTask(taskRoot);
    if (!doctorAllowsLifecycle(doctor)) {
      throw validationError('Task doctor failed after start.', `Run \`${cliName()} doctor ${path.basename(taskRoot)} --json\` for details before using this workspace.`, {
        taskRoot,
        doctor
      });
    }
    await clearStartFailure(taskRoot);
    return await finishHookMain(root, manifest, {
      taskRoot,
      workspaceFile,
      workspacePath: path.join(taskRoot, workspaceFile),
      resumed,
      task: manifest.task,
      repos: Object.keys(manifest.repos),
      businesses: expanded.businesses,
      businessRepoSelections: expanded.businessRepoSelections,
      repoSelections: expanded.selections,
      localRefresh,
      ...(worktreePool.length > 0 ? { worktreePool } : {}),
      ...quarantinedResult(quarantined),
      ...seedResult(seeds),
      sourceBranchStatus: sourceBranchStatuses(manifest),
      doctor,
      mainOperation: 'succeeded',
      hooks,
      ...(resumed ? await resumedHooksWaitCommand(root, taskRoot, manifest.task.id) : {}),
      dependencies: dependencyMigration(options.deps !== undefined),
      ...sourceBackendWarning(manifest.repos)
    }, resumed ? undefined : 'workspace.create.after');
  } catch (error) {
    if (!resumed && hasSourceBackend(manifest.repos)) {
      await removePath(taskRoot).catch(() => undefined);
      return failHookOperation(root, taskRoot, manifest, hookOptions, error);
    }
    if (!resumed && !taskFilesRendered) {
      return failHookOperation(root, taskRoot, manifest, hookOptions, error);
    }
    // The task directory stays for resume. Carrying taskRoot in the error lets the
    // CLI log this failure into the task's own context/runs; a resume that moved
    // checkouts into quarantine/ before it failed says which.
    const failure = asCliError(error);
    if (!resumed) {
      await recordStartFailure(taskRoot, failure, undefined, rootStorage(root));
    }
    return failHookOperation(root, taskRoot, manifest, hookOptions, new CliError(failure.code, failure.message, failure.exitCode, failure.hint, {
      ...failure.details,
      ...(typeof failure.details?.taskRoot === 'string' ? {} : { taskRoot }),
      ...quarantinedResult(quarantined)
    }));
  }
}
