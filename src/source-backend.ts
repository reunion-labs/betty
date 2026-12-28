import { sourceBackendDeprecation } from './config.js';
import { validationError } from './errors.js';
import { materializationType, sourceMaterializationPath } from './materialization.js';
import { git } from './shell.js';
import type { Manifest, ManifestRepo } from './types.js';
import { stringArrayFromRuntime } from './task-common.js';

function runtimeRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function hasSourceBackend(repos: Manifest['repos']): boolean {
  return Object.values(repos).some((repo) => {
    return materializationType(repo) === 'dangerously-cursor-source';
  });
}

export function sourceBackendWarning(repos: Manifest['repos']): { warning?: string } {
  return hasSourceBackend(repos) ? { warning: sourceBackendDeprecation() } : {};
}

type SourceBranchStatus = 'switched' | 'skipped';

interface SourceBranchRuntimeState {
  status: SourceBranchStatus;
  reason: string | null;
  message: string;
  current_branch: string | null;
  task_branch: string;
  base_ref: string;
  base_ref_resolved_sha: string | null;
  dirty: string[];
}

const SOURCE_BRANCH_SWITCHED_MESSAGE = 'Source repo checked out to the task branch.';
const SOURCE_BRANCH_SKIPPED_DIRTY_MESSAGE =
  'Branch switch did not succeed: source repo is dirty, so the repo was added to the Cursor workspace at its current branch.';

export function sourceBranchRuntime(repo: ManifestRepo): SourceBranchRuntimeState | null {
  const materialization = runtimeRecord(repo.runtime.materialization);
  const branchStatus = runtimeRecord(materialization.branch_status);
  const status = branchStatus.status;
  if (status !== 'switched' && status !== 'skipped') {
    return null;
  }
  const defaultMessage = status === 'skipped' ? SOURCE_BRANCH_SKIPPED_DIRTY_MESSAGE : SOURCE_BRANCH_SWITCHED_MESSAGE;
  return {
    status,
    reason: typeof branchStatus.reason === 'string' ? branchStatus.reason : null,
    message: typeof branchStatus.message === 'string' ? branchStatus.message : defaultMessage,
    current_branch: typeof branchStatus.current_branch === 'string' ? branchStatus.current_branch : null,
    task_branch: typeof branchStatus.task_branch === 'string' ? branchStatus.task_branch : repo.task_branch,
    base_ref: typeof branchStatus.base_ref === 'string' ? branchStatus.base_ref : repo.base_ref,
    base_ref_resolved_sha: typeof branchStatus.base_ref_resolved_sha === 'string' ? branchStatus.base_ref_resolved_sha : null,
    dirty: stringArrayFromRuntime(branchStatus.dirty)
  };
}

function writeSourceBranchRuntime(repo: ManifestRepo, state: SourceBranchRuntimeState): void {
  const materialization = runtimeRecord(repo.runtime.materialization);
  repo.runtime.materialization = {
    ...materialization,
    branch_status: state
  };
}

export function sourceBranchPublicStatus(
  repoName: string,
  repo: ManifestRepo,
  observed?: { currentBranch?: string | null; dirty?: string[] }
): Record<string, unknown> | null {
  if (materializationType(repo) !== 'dangerously-cursor-source') {
    return null;
  }
  const runtimeState = sourceBranchRuntime(repo);
  const inferredSwitched =
    !runtimeState && (observed?.currentBranch === repo.task_branch || (!observed && repo.base_ref_resolved_sha !== null));
  const status = runtimeState?.status ?? (inferredSwitched ? 'switched' : 'pending');
  const reason = runtimeState?.reason ?? null;
  const currentBranch = observed?.currentBranch ?? runtimeState?.current_branch ?? (inferredSwitched ? repo.task_branch : null);
  const dirty = observed?.dirty ?? runtimeState?.dirty ?? [];
  const message =
    runtimeState?.message ??
    (status === 'switched'
      ? SOURCE_BRANCH_SWITCHED_MESSAGE
      : 'Source repo branch has not been switched to the task branch yet.');
  return {
    repo: repoName,
    status,
    reason,
    message,
    localPath: sourceMaterializationPath(repo),
    currentBranch,
    taskBranch: repo.task_branch,
    baseRef: repo.base_ref,
    baseRefResolvedSha: repo.base_ref_resolved_sha,
    dirty
  };
}

export function sourceBranchStatuses(manifest: Manifest, selectedRepos?: string[]): Array<Record<string, unknown>> {
  const selected = selectedRepos ? new Set(selectedRepos) : null;
  return Object.entries(manifest.repos).flatMap(([repoName, repo]) => {
    if (selected && !selected.has(repoName)) {
      return [];
    }
    const status = sourceBranchPublicStatus(repoName, repo);
    return status ? [status] : [];
  });
}

interface SourceRepoPlan {
  localPath: string;
  baseSha: string | null;
  branchStatus: SourceBranchStatus;
  currentBranch: string | null;
  dirty: string[];
}

interface SourceCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

const NO_SOURCE_COMMAND_RESULT: SourceCommandResult = { status: null, stdout: '', stderr: '' };

function sourceRepoFailureDetails(
  repoName: string,
  repo: ManifestRepo,
  localPath: string | null,
  reason: string,
  result: SourceCommandResult
): Record<string, unknown> {
  return {
    repo: repoName,
    localPath,
    taskBranch: repo.task_branch,
    baseRef: repo.base_ref,
    reason,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr
  };
}

export function sourceRepoValidationError(
  repoName: string,
  repo: ManifestRepo,
  localPath: string | null,
  reason: string,
  result: SourceCommandResult = NO_SOURCE_COMMAND_RESULT
): never {
  throw validationError(
    `Failed to prepare source backend repo ${repoName}.`,
    'Fix the source repo state or use the worktree backend.',
    sourceRepoFailureDetails(repoName, repo, localPath, reason, result)
  );
}

function requireSourcePath(repoName: string, repo: ManifestRepo): string {
  const sourcePath = sourceMaterializationPath(repo);
  /* c8 ignore next 3 -- buildManifestRepo writes source_path for source backend repos; this keeps malformed future manifests recoverable. */
  if (!sourcePath) {
    sourceRepoValidationError(repoName, repo, repo.source.local_path, 'missing-source-path');
  }
  return sourcePath;
}

function precheckSourceRepo(repoName: string, repo: ManifestRepo): SourceRepoPlan {
  const localPath = requireSourcePath(repoName, repo);
  const gitRepo = git(['rev-parse', '--is-inside-work-tree'], localPath, true);
  if (gitRepo.status !== 0 || gitRepo.stdout.trim() !== 'true') {
    sourceRepoValidationError(repoName, repo, localPath, 'not-a-git-repo', gitRepo);
  }

  const dirty = git(['status', '--porcelain'], localPath, true);
  if (dirty.status !== 0) {
    sourceRepoValidationError(repoName, repo, localPath, 'git-status-failed', dirty);
  }
  if (dirty.stdout.trim()) {
    const branch = git(['branch', '--show-current'], localPath, true);
    return {
      localPath,
      baseSha: null,
      branchStatus: 'skipped',
      currentBranch: branch.status === 0 && branch.stdout.trim() ? branch.stdout.trim() : null,
      dirty: dirty.stdout.trimEnd().split('\n')
    };
  }

  if (repo.source.git_url) {
    const fetch = git(['fetch', repo.source.git_url, repo.base_ref], localPath, true);
    if (fetch.status !== 0) {
      sourceRepoValidationError(repoName, repo, localPath, 'fetch-base-ref-failed', fetch);
    }
    const sha = git(['rev-parse', 'FETCH_HEAD'], localPath, true);
    /* c8 ignore next 3 -- a successful git fetch writes FETCH_HEAD; this guard preserves structured errors for unusual Git failures. */
    if (sha.status !== 0 || !sha.stdout.trim()) {
      sourceRepoValidationError(repoName, repo, localPath, 'resolve-fetch-head-failed', sha);
    }
    return { localPath, baseSha: sha.stdout.trim(), branchStatus: 'switched', currentBranch: repo.task_branch, dirty: [] };
  }

  const sha = git(['rev-parse', repo.base_ref], localPath, true);
  if (sha.status !== 0 || !sha.stdout.trim()) {
    sourceRepoValidationError(repoName, repo, localPath, 'resolve-base-ref-failed', sha);
  }
  return { localPath, baseSha: sha.stdout.trim(), branchStatus: 'switched', currentBranch: repo.task_branch, dirty: [] };
}

export function precheckSourceRepos(manifest: Manifest, selectedRepos: Set<string>): Map<string, SourceRepoPlan> {
  const plans = new Map<string, SourceRepoPlan>();
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    if (!selectedRepos.has(repoName)) {
      continue;
    }
    /* c8 ignore next 3 -- source precheck is driven by sourceReposNeedingProvision; this guard keeps future mixed-backend callers safe. */
    if (materializationType(repo) !== 'dangerously-cursor-source') {
      continue;
    }
    plans.set(repoName, precheckSourceRepo(repoName, repo));
  }
  return plans;
}

export function checkoutSourceRepo(repoName: string, repo: ManifestRepo, plan: SourceRepoPlan): void {
  if (plan.branchStatus === 'skipped') {
    repo.fetch.last_at = new Date().toISOString();
    repo.fetch.last_status = 'source-branch-skipped-dirty';
    repo.base_ref_resolved_sha = null;
    writeSourceBranchRuntime(repo, {
      status: 'skipped',
      reason: 'dirty-source-repo',
      message: SOURCE_BRANCH_SKIPPED_DIRTY_MESSAGE,
      current_branch: plan.currentBranch,
      task_branch: repo.task_branch,
      base_ref: repo.base_ref,
      base_ref_resolved_sha: null,
      dirty: plan.dirty
    });
    return;
  }
  /* c8 ignore next 3 -- switched source plans are constructed only after resolving a base SHA. */
  if (!plan.baseSha) {
    sourceRepoValidationError(repoName, repo, plan.localPath, 'missing-source-base-sha');
  }
  const checkout = git(['checkout', '-B', repo.task_branch, plan.baseSha], plan.localPath, true);
  if (checkout.status !== 0) {
    sourceRepoValidationError(repoName, repo, plan.localPath, 'checkout-task-branch-failed', checkout);
  }
  repo.fetch.last_at = new Date().toISOString();
  repo.fetch.last_status = repo.source.git_url ? 'fetched' : 'local-source';
  repo.base_ref_resolved_sha = plan.baseSha;
  writeSourceBranchRuntime(repo, {
    status: 'switched',
    reason: null,
    message: SOURCE_BRANCH_SWITCHED_MESSAGE,
    current_branch: repo.task_branch,
    task_branch: repo.task_branch,
    base_ref: repo.base_ref,
    base_ref_resolved_sha: plan.baseSha,
    dirty: []
  });
}
