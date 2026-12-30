import fs from 'node:fs/promises';
import path from 'node:path';
import { checkoutType, findCheckoutProvider } from './checkout-providers.js';
import { cliName } from './distribution.js';
import { SUBCODES } from './error-subcodes.js';
import { CliError } from './errors.js';
import { unknownKeysFoundIn } from './file-warnings.js';
import { ensureDir, exists } from './fsutil.js';
import { probeRepoGit } from './git-state.js';
import { assertRepoPathsUsable, readManifest, repoWorkingPath } from './manifest.js';
import { expectedOrigin, materializationType, sourceMaterializationPath } from './materialization.js';
import { getPluginRegistry } from './plugins.js';
import { rewrittenRemoteUrl } from './remote-url.js';
import { git } from './shell.js';
import { repoSelectionFlags } from './task-common.js';
import { replaceTaskFile, taskSurfaceContents } from './templates.js';
import type { Manifest, ManifestRepo } from './types.js';
import { readWorktreeHooksPath, repoCommonDir, worktreeHooksPath, worktreeHooksPathMatches } from './worktree.js';

type DoctorState = 'pass' | 'drift' | 'repairable' | 'error';
type DoctorRepairMode = 'dry-run' | 'execute';

export interface DoctorOptions {
  repair?: DoctorRepairMode;
}

type DoctorRepairAction =
  | { type: 'write-generated-file'; check: string; file: string }
  | { type: 'set-origin' | 'set-hooks-path'; check: string; repo: string; value: string };

interface SourceBranchRuntimeState {
  status: 'switched' | 'skipped';
  reason: string | null;
  message: string;
  current_branch: string | null;
  dirty: string[];
}

const SOURCE_BRANCH_SWITCHED_MESSAGE = 'Source repo checked out to the task branch.';
const SOURCE_BRANCH_SKIPPED_DIRTY_MESSAGE =
  'Branch switch did not succeed: source repo is dirty, so the repo was added to the Cursor workspace at its current branch.';

function runtimeRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function sourceBranchRuntime(repo: ManifestRepo): SourceBranchRuntimeState | null {
  const branchStatus = runtimeRecord(runtimeRecord(repo.runtime.materialization).branch_status);
  if (branchStatus.status !== 'switched' && branchStatus.status !== 'skipped') {
    return null;
  }
  const status = branchStatus.status;
  return {
    status,
    reason: typeof branchStatus.reason === 'string' ? branchStatus.reason : null,
    message:
      typeof branchStatus.message === 'string'
        ? branchStatus.message
        : status === 'skipped'
          ? SOURCE_BRANCH_SKIPPED_DIRTY_MESSAGE
          : SOURCE_BRANCH_SWITCHED_MESSAGE,
    current_branch: typeof branchStatus.current_branch === 'string' ? branchStatus.current_branch : null,
    dirty: stringArray(branchStatus.dirty)
  };
}

function sourceBranchPublicStatus(
  repoName: string,
  repo: ManifestRepo,
  observedBranch: string | null
): Record<string, unknown> {
  const runtimeState = sourceBranchRuntime(repo);
  const inferredSwitched = !runtimeState && observedBranch === repo.task_branch;
  const status = runtimeState?.status ?? (inferredSwitched ? 'switched' : 'pending');
  return {
    repo: repoName,
    status,
    reason: runtimeState?.reason ?? null,
    message:
      runtimeState?.message ??
      (status === 'switched' ? SOURCE_BRANCH_SWITCHED_MESSAGE : 'Source repo branch has not been switched to the task branch yet.'),
    localPath: sourceMaterializationPath(repo),
    currentBranch: observedBranch ?? runtimeState?.current_branch ?? (inferredSwitched ? repo.task_branch : null),
    taskBranch: repo.task_branch,
    baseRef: repo.base_ref,
    baseRefResolvedSha: repo.base_ref_resolved_sha,
    dirty: runtimeState?.dirty ?? []
  };
}

function expectedRepoOrigin(repo: ManifestRepo): string | null {
  return materializationType(repo) === 'dangerously-cursor-source' ? repo.source.git_url : expectedOrigin(repo.source);
}

function doctorCheck(
  check: Record<string, unknown>,
  ok: boolean,
  failureState: Exclude<DoctorState, 'pass'>,
  category: string,
  repairAction?: DoctorRepairAction
): Record<string, unknown> {
  return {
    ...check,
    ok,
    state: ok ? 'pass' : failureState,
    category,
    ...(!ok && repairAction ? { repairAction } : {})
  };
}

const MANIFEST_HINT =
  'No repair rewrites the manifest. `actual` says what is wrong: undo the edit that broke `context/manifest.yaml`, or make it valid manifest schema v3 again, then run doctor again.';

// Nothing is wrong with a manifest that a newer version wrote, and to make it one of this version again would break the task.
// The error itself says what to do then, as `ls` shows it. That one names details of the error, which doctor does not report.
function manifestHint(error: unknown): string {
  if (error instanceof CliError && error.details?.subcode === SUBCODES.unsupportedFileVersion) {
    return error.hint!;
  }
  if (error instanceof CliError && error.details?.subcode === SUBCODES.unknownKey) {
    return `${error.hint} Not known here: ${(error.details.unknownKeys as string[]).join(', ')}.`;
  }
  return MANIFEST_HINT;
}

// What to do about a failing check that no repair action fixes, keyed by `<check>/<state>` (every `plugin:<name>`
// check as `plugin/error`); a check of a checkout provider gets none. The advice depends on the kind of task: a
// child task is never resumed and refuses add-repo, and a dangerously-cursor-source repo is the user's own checkout,
// which the CLI never moves or recreates; a resume moves any other checkout that fails its health check into
// quarantine/ (task-provision.ts), so the hints warn about that where it would take a checkout away. `missingRepos`
// are the task-local repos whose checkout is missing: one add-repo recreates them all, and one that names only some
// of them fails its doctor gate on the rest.
function recoveryHints(taskRoot: string, manifest: Manifest, missingRepos: string[], check: Record<string, unknown>): Record<string, string> {
  const task = path.basename(taskRoot);
  const repoName = String(check.repo);
  const repo = manifest.repos[repoName];
  const kind = manifest.task.parent_id ? 'child' : repo && materializationType(repo) === 'dangerously-cursor-source' ? 'source' : 'task';
  const missingFlags = missingRepos.flatMap((name) => repoSelectionFlags(name, manifest.repos[name])).join(' ');
  const addMissing = `\`${cliName()} add-repo ${task} ${missingFlags} --json\``;
  const expected = String(check.expected);
  const child = `A child task cannot recreate a checkout, because it is never resumed and refuses add-repo: end it (\`${cliName()} end ${task} --dry-run --json\` shows what it keeps) and create it again from the parent with child create.`;
  const source = 'This repo is the registered source checkout itself (dangerously-cursor-source), which the CLI never moves or recreates: repair or restore it at its path yourself, then run doctor again.';
  const allRepos = Object.entries(manifest.repos).flatMap(([name, entry]) => repoSelectionFlags(name, entry)).join(' ');
  const resumeEffect = 'the resume moves this checkout into quarantine/, where its files stay for you to inspect, and checks the repo out again; end refuses the task until quarantine/ is empty.';
  // `start` resumes the task whose slug is its argument exactly, before it derives a slug: this command reaches the task
  // also when its slug ends in `-`, which slugify would not give back.
  const resumeTask = `Resume the task with \`${cliName()} start ${manifest.task.slug} ${allRepos} --json\`: ${resumeEffect}`;
  const resume = {
    task: resumeTask,
    child,
    source
  }[kind];
  const quarantineWarning = { task: ' A resumed start would move this checkout into quarantine/.', child: '', source: '' }[kind];
  return {
    'file:context/current-task.md/error':
      "`context/current-task.md` is missing. No repair writes it, because the file belongs to the task's users once it exists: recreate it with the task's current state.",
    'repo-path/error': {
      task: missingRepos.length === 1
        ? `The checkout is missing. Check it out again with ${addMissing}, which recreates the missing checkout of a repo the manifest lists and leaves the other repos alone.`
        : `The checkouts of ${missingRepos.slice(0, -1).join(', ')} and ${missingRepos.at(-1)} are missing. Check them all out again with one ${addMissing}, which recreates the missing checkouts of repos the manifest lists and leaves the other repos alone.`,
      child,
      source
    }[kind],
    'git-dir/error': `The checkout is not a readable Git checkout of this task. ${resume}`,
    'worktree-not-bare/error': `The checkout has become a bare repository. ${resume}`,
    'worktree-common-dir/error': `The checkout does not use the mirror the manifest records as its Git common-dir. ${resume}`,
    'source-materialization/error': source,
    'no-mid-git-state/error': `A merge, rebase, cherry-pick, revert or bisect is in progress in this checkout: finish or abort it there (for example \`git rebase --continue\` or \`git merge --abort\`); no repair touches it.${quarantineWarning}`,
    // A source checkout that start found dirty keeps the branch it was on, and one it found on a detached HEAD
    // expects none (`expected` is empty).
    'branch/drift': expected === ''
      ? 'This source checkout was on a detached HEAD with uncommitted changes when the task started, so start left it there and the task expects no branch; no repair changes a branch. If switching to a branch was not intended, detach again with `git switch --detach`.'
      : `The checkout is not on \`${expected}\`, the branch the task expects. If that was not intended, switch back with \`git switch ${expected}\`; no repair changes a branch.${quarantineWarning}`,
    'dirty/drift': 'Uncommitted changes, the normal state while work is in progress. No repair applies and the workspace stays usable; do not discard work to clear this check.',
    'dirty/error': '`git status` failed in this checkout; run it there to see why.',
    'base-ancestor/drift': `HEAD no longer contains the commit the task started from (\`${expected}\`), as after a reset or a rebase onto another base; no repair changes it.${quarantineWarning}`,
    'origin/drift': `The origin of this source checkout is not the registered remote. No repair changes the remotes of a source checkout; if the registry is right, run \`git remote set-url origin ${expected}\` there.`,
    'checkout-provider/error': `No loaded plugin provides the checkout type \`${String(check.checkoutType)}\`, so its checks cannot run. \`${cliName()} plugins list --json\` shows which plugins loaded and why one failed.`,
    'plugin/error': `This plugin did not load; \`actual\` gives the error, and \`${cliName()} plugins list --json\` shows the plugin's module.`
  };
}

// Adds the recovery hint to each failing check that carries no repair action.
function withRecoveryHints(taskRoot: string, manifest: Manifest, checks: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const missingRepos = checks
    .filter((check) => check.check === 'repo-path' && !check.ok && materializationType(manifest.repos[String(check.repo)]) !== 'dangerously-cursor-source')
    .map((check) => String(check.repo));
  return checks.map((check) => {
    if (check.ok || check.repairAction) {
      return check;
    }
    const hint: string | undefined = recoveryHints(taskRoot, manifest, missingRepos, check)[`${String(check.check).replace(/^plugin:.*/s, 'plugin')}/${String(check.state)}`];
    return hint === undefined ? check : { ...check, hint };
  });
}

function doctorAssessment(task: unknown, checks: Array<Record<string, unknown>>): Record<string, unknown> {
  const summary: Record<DoctorState, number> = { pass: 0, drift: 0, repairable: 0, error: 0 };
  for (const check of checks) {
    summary[check.state as DoctorState] += 1;
  }
  return {
    ok: summary.drift + summary.repairable + summary.error === 0,
    health: summary.error > 0 ? 'unhealthy' : summary.drift + summary.repairable > 0 ? 'degraded' : 'healthy',
    operational: summary.error === 0,
    summary,
    task,
    checks
  };
}

async function inspectTask(taskRoot: string): Promise<{ result: Record<string, unknown>; manifest: Manifest | null }> {
  let manifest!: Manifest;
  let unknownKeys: string[] = [];
  try {
    unknownKeys = (await unknownKeysFoundIn(async () => { manifest = await readManifest(taskRoot); })).flatMap((file) => file.unknownKeys);
    assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  } catch (error) {
    const checks = [
      doctorCheck(
        { check: 'file:context/manifest.yaml', actual: error instanceof Error ? error.message : String(error), hint: manifestHint(error) },
        false,
        'error',
        'task-structure'
      )
    ];
    return { result: doctorAssessment(null, checks), manifest: null };
  }

  const checks: Array<Record<string, unknown>> = [
    doctorCheck({ check: 'file:context/manifest.yaml', ...(unknownKeys.length > 0 ? { unknownKeys } : {}) }, true, 'error', 'task-structure')
  ];
  for (const [file, expected] of Object.entries(taskSurfaceContents(taskRoot, manifest))) {
    const actual = await fs.readFile(path.join(taskRoot, file), 'utf8').catch(() => null);
    const matches = actual === expected;
    checks.push(
      doctorCheck(
        { check: `file:${file}`, actual: actual === null ? 'missing' : matches ? 'current' : 'content-drift' },
        matches,
        'repairable',
        'generated-file',
        { type: 'write-generated-file', check: `file:${file}`, file }
      )
    );
  }
  checks.push(
    doctorCheck(
      { check: 'file:context/current-task.md' },
      await exists(path.join(taskRoot, 'context', 'current-task.md')),
      'error',
      'task-structure'
    )
  );

  for (const [name, repo] of Object.entries(manifest.repos)) {
    const repoPath = repoWorkingPath(taskRoot, repo);
    const materialization = materializationType(repo);
    const materializationProvider = findCheckoutProvider(materialization);
    const repoExists = await exists(repoPath);
    checks.push(
      doctorCheck(
        { repo: name, check: 'repo-path', expected: repoPath, actual: repoExists ? repoPath : null },
        repoExists,
        'error',
        'git-structure'
      )
    );
    if (!repoExists) {
      continue;
    }
    if (materialization === 'dangerously-cursor-source') {
      checks.push(doctorCheck({ repo: name, check: 'source-path', actual: repoPath }, true, 'error', 'git-structure'));
    }
    // One `git rev-parse` answers the repository queries and the mid-state check below.
    const probe = probeRepoGit(repoPath);
    const gitDir = probe.revParse('--git-dir');
    const topLevel = probe.revParse('--show-toplevel');
    const normalizedRepoPath = await fs.realpath(repoPath).catch(() => path.resolve(repoPath));
    const normalizedTopLevel = topLevel.status === 0
      ? await fs.realpath(topLevel.stdout.trim()).catch(() => path.resolve(topLevel.stdout.trim()))
      : null;
    const gitReadable = gitDir.status === 0 && topLevel.status === 0 && normalizedTopLevel === normalizedRepoPath;
    checks.push(
      doctorCheck(
        { repo: name, check: 'git-dir', actual: gitReadable ? gitDir.stdout.trim() : null },
        gitReadable,
        'error',
        'git-structure'
      )
    );
    if (!gitReadable) {
      continue;
    }

    const expectedOriginValue = expectedRepoOrigin(repo);
    const originResult = git(['remote', 'get-url', 'origin'], repoPath, true);
    const origin = originResult.status === 0 ? originResult.stdout.trim() : null;
    const originMatches = expectedOriginValue ? origin === rewrittenRemoteUrl(expectedOriginValue, repoPath) : true;
    const originRepairable = materialization !== 'dangerously-cursor-source';
    checks.push(
      doctorCheck(
        { repo: name, check: 'origin', expected: expectedOriginValue, actual: origin },
        originMatches,
        originRepairable ? 'repairable' : 'drift',
        'git-configuration',
        originRepairable && expectedOriginValue
          ? { type: 'set-origin', check: 'origin', repo: name, value: expectedOriginValue }
          : undefined
      )
    );

    const branchResult = git(['branch', '--show-current'], repoPath, true);
    const branch = branchResult.status === 0 ? branchResult.stdout.trim() : '';
    const sourceBranch = sourceBranchRuntime(repo);
    const skippedSourceBranch = materialization === 'dangerously-cursor-source' && sourceBranch?.status === 'skipped';
    const expectedBranch = skippedSourceBranch ? sourceBranch.current_branch ?? '' : repo.task_branch;
    checks.push(
      doctorCheck(
        {
          repo: name,
          check: 'branch',
          expected: expectedBranch,
          actual: branch,
          taskBranch: repo.task_branch,
          sourceBranchStatus: sourceBranch?.status ?? null,
          sourceBranchReason: sourceBranch?.reason ?? null
        },
        branchResult.status === 0 && branch === expectedBranch,
        'drift',
        'repository-state'
      )
    );
    if (materialization === 'dangerously-cursor-source') {
      checks.push(
        doctorCheck(
          { repo: name, check: 'source-branch-status', actual: sourceBranchPublicStatus(name, repo, branch || null) },
          true,
          'drift',
          'repository-state'
        )
      );
    }

    const midState = probe.midGitState();
    checks.push(doctorCheck({ repo: name, check: 'no-mid-git-state' }, !midState, 'error', 'git-structure'));

    if (materialization === 'worktree') {
      const commonDirResult = probe.revParse('--git-common-dir');
      const commonDir = await repoCommonDir(repoPath, commonDirResult);
      const normalizedExpected = await fs.realpath(repo.cache).catch(() => repo.cache);
      const hooksPathResult = readWorktreeHooksPath(repoPath);
      const hooksPath = hooksPathResult.stdout.trim();
      const bare = probe.revParse('--is-bare-repository').stdout.trim();
      const expectedHooks = worktreeHooksPath(repoPath, commonDirResult);
      checks.push(
        doctorCheck(
          { repo: name, check: 'worktree-not-bare', expected: 'false', actual: bare || null },
          bare === 'false',
          'error',
          'git-structure'
        )
      );
      checks.push(
        doctorCheck(
          { repo: name, check: 'worktree-common-dir', expected: repo.cache, actual: commonDir },
          commonDir === normalizedExpected,
          'error',
          'git-structure'
        )
      );
      const hooksMatch = await worktreeHooksPathMatches(repoPath, hooksPathResult, expectedHooks);
      checks.push(
        doctorCheck(
          { repo: name, check: 'worktree-hooks-path', expected: expectedHooks, actual: hooksPath || null },
          hooksMatch,
          'repairable',
          'git-configuration',
          { type: 'set-hooks-path', check: 'worktree-hooks-path', repo: name, value: expectedHooks }
        )
      );
    } else if (materializationProvider) {
      for (const spec of materializationProvider.doctorChecks({ repoName: name, repo, repoPath })) {
        checks.push(doctorCheck(spec.check, spec.ok, spec.failureState, spec.category));
      }
    } else if (materialization === 'dangerously-cursor-source') {
      const sourcePath = sourceMaterializationPath(repo);
      checks.push(
        doctorCheck(
          { repo: name, check: 'source-materialization', expected: sourcePath, actual: path.resolve(repoPath) },
          sourcePath === path.resolve(repoPath),
          'error',
          'git-structure'
        )
      );
    }

    const dirty = git(['status', '--porcelain'], repoPath, true);
    const dirtyOutput = dirty.stdout.trimEnd();
    const dirtyLines = dirtyOutput ? dirtyOutput.split('\n') : [];
    const dirtyAllowedByBranchSkip = skippedSourceBranch && sourceBranch?.reason === 'dirty-source-repo';
    checks.push(
      doctorCheck(
        {
          repo: name,
          check: 'dirty',
          actual: dirtyLines,
          sourceBranchStatus: sourceBranch?.status ?? null,
          sourceBranchReason: sourceBranch?.reason ?? null,
          warning: dirtyAllowedByBranchSkip && dirtyLines.length > 0 ? SOURCE_BRANCH_SKIPPED_DIRTY_MESSAGE : null
        },
        dirty.status === 0 && dirtyLines.length === 0,
        dirty.status === 0 ? 'drift' : 'error',
        dirty.status === 0 ? 'repository-state' : 'git-structure'
      )
    );

    if (repo.base_ref_resolved_sha) {
      const ancestor = git(['merge-base', '--is-ancestor', repo.base_ref_resolved_sha, 'HEAD'], repoPath, true);
      checks.push(
        doctorCheck(
          { repo: name, check: 'base-ancestor', expected: repo.base_ref_resolved_sha },
          ancestor.status === 0,
          'drift',
          'repository-state'
        )
      );
    }
  }
  // A repo whose checkout type no loaded plugin provides: its type-specific checks cannot run.
  for (const [name, repo] of Object.entries(manifest.repos)) {
    const type = checkoutType(repo);
    if (type !== 'full' && !findCheckoutProvider(type)) {
      checks.push(doctorCheck({ repo: name, check: 'checkout-provider', checkoutType: type, actual: 'not-loaded' }, false, 'error', 'plugins'));
    }
  }
  // One check per plugin considered, except the bundled plugins that loaded: those are
  // part of the distribution, not of the workspace's health.
  for (const record of getPluginRegistry().records) {
    if (record.source === 'bundled' && record.status === 'loaded') {
      continue;
    }
    checks.push(
      doctorCheck(
        { check: `plugin:${record.name}`, source: record.source, actual: record.error ? record.error.message : 'loaded' },
        record.status === 'loaded',
        'error',
        'plugins'
      )
    );
  }
  return {
    result: doctorAssessment(manifest.task, withRecoveryHints(taskRoot, manifest, checks)),
    manifest
  };
}

async function applyDoctorRepair(
  taskRoot: string,
  manifest: Manifest,
  action: DoctorRepairAction
): Promise<Record<string, unknown>> {
  try {
    if (action.type === 'write-generated-file') {
      const content = taskSurfaceContents(taskRoot, manifest)[action.file];
      await ensureDir(path.dirname(path.join(taskRoot, action.file)));
      await replaceTaskFile(taskRoot, path.join(taskRoot, action.file), content);
    } else if (action.type === 'set-origin') {
      const repo = manifest.repos[action.repo];
      const repoPath = repoWorkingPath(taskRoot, repo);
      if (materializationType(repo) === 'worktree') {
        // A task worktree shares its repository config with the mirror. Keep all
        // origin repair in the worktree-specific config so other tasks and the
        // mirror fetch remote cannot be changed as a side effect.
        git(['config', '--worktree', '--replace-all', 'remote.origin.url', action.value], repoPath);
        git(
          ['config', '--worktree', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
          repoPath
        );
        git(['config', '--worktree', '--replace-all', 'remote.origin.mirror', 'false'], repoPath);
      } else {
        const changed = git(['remote', 'set-url', 'origin', action.value], repoPath, true);
        if (changed.status !== 0) {
          git(['remote', 'add', 'origin', action.value], repoPath);
        }
      }
    } else {
      const repoPath = repoWorkingPath(taskRoot, manifest.repos[action.repo]);
      await ensureDir(action.value);
      git(['config', '--worktree', 'core.hooksPath', action.value], repoPath);
    }
    return { ...action, status: 'applied' };
  } catch (error) {
    return { ...action, status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

export async function doctorTask(taskRoot: string, options: DoctorOptions = {}): Promise<Record<string, unknown>> {
  const inspected = await inspectTask(taskRoot);
  if (!options.repair) {
    return inspected.result;
  }
  const actions = (inspected.result.checks as Array<Record<string, unknown>>)
    .map((check) => check.repairAction as DoctorRepairAction | undefined)
    .filter((action): action is DoctorRepairAction => Boolean(action));
  if (options.repair === 'dry-run' || !inspected.manifest) {
    const planned = actions.map((action) => ({ ...action, status: 'planned' }));
    return {
      ...inspected.result,
      before: inspected.result,
      repair: { mode: options.repair, actions: planned },
      after: inspected.result
    };
  }

  const applied: Array<Record<string, unknown>> = [];
  for (const action of actions) {
    applied.push(await applyDoctorRepair(taskRoot, inspected.manifest, action));
  }
  const after = (await inspectTask(taskRoot)).result;
  const afterChecks = after.checks as Array<Record<string, unknown>>;
  const verified = applied.map((action) => {
    if (action.status !== 'applied') {
      return action;
    }
    const check = afterChecks.find(
      (candidate) => candidate.check === action.check && (typeof action.repo !== 'string' || candidate.repo === action.repo)
    );
    return check?.state === 'pass' ? action : { ...action, status: 'failed-verification' };
  });
  return {
    ...after,
    before: inspected.result,
    repair: { mode: options.repair, actions: verified },
    after
  };
}
