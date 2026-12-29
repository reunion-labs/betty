import path from 'node:path';
import { fetchedBaseRefMatches } from './base-ref.js';
import { checkoutPlan as checkoutRuntime, checkoutType, findCheckoutProvider, requireCheckoutProvider } from './checkout-providers.js';
import { cliName } from './distribution.js';
import { validationError } from './errors.js';
import { materializationType, sourceMaterializationPath } from './materialization.js';
import { existingTaskBranch, legacyTaskBranch, manifestRelativePath } from './manifest.js';
import { normalizePersonalPrompt } from './personal-prompt.js';
import { requireRepo, resolveRepoSource } from './registry.js';
import { businessRuntime, sourceContext, type TaskRepoMutationOptions } from './task-common.js';
import type { ContextSeed, Manifest, ManifestRepo, RepoBackend, RepoCheckoutPlan, RepoCheckoutSelection, RepoRegistry } from './types.js';

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameCheckout(left: RepoCheckoutPlan, right: RepoCheckoutPlan): boolean {
  if (left.type !== right.type) {
    return false;
  }
  return left.type === 'full' || requireCheckoutProvider(left.type).equals(left, right);
}

// A task whose repos need a checkout provider no loaded plugin supplies cannot be
// started, resumed or extended; status, ls and end do not need it.
export function assertCheckoutProviders(repos: Manifest['repos']): void {
  for (const repo of Object.values(repos)) {
    const type = checkoutType(repo);
    if (type !== 'full') {
      requireCheckoutProvider(type);
    }
  }
}

export function assertResumeMaterializationCompatible(manifest: Manifest, repoBackend?: RepoBackend): void {
  if (!repoBackend) {
    return;
  }
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    if (checkoutRuntime(repo).type !== 'full') {
      continue;
    }
    const existingBackend = materializationType(repo);
    if (existingBackend !== repoBackend) {
      throw validationError('Existing task uses different repo backend settings.', 'Use a new slug to create a task with a different repo backend.', {
        repo: repoName,
        existingRepoBackend: existingBackend,
        requestedRepoBackend: repoBackend
      });
    }
  }
}

export function assertResumeCompatible(manifest: Manifest, repoNames: string[]): void {
  const existingRepoNames = Object.keys(manifest.repos);
  if (!sameStringSet(existingRepoNames, repoNames)) {
      throw validationError('Existing task uses a different repo set.', 'Use a new slug or pass the original repo selection flags.', {
      existingRepos: existingRepoNames,
      requestedRepos: repoNames
    });
  }
  // A task without repos has no branch to compare. An earlier version kept a leading '.' or '-' or a trailing '.'
  // or '.lock' in the slug of a repository-free task, which no branch can carry; start resumes that task as it is.
  const expectedBranch = existingRepoNames.length ? existingTaskBranch(manifest.task.slug, manifest.task.id) : '';
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    // A task created before branches dropped the repo segment keeps its per-repo branches.
    const legacyBranch = legacyTaskBranch(manifest.task.slug, repoName, manifest.task.id);
    if (repo.task_branch !== expectedBranch && repo.task_branch !== legacyBranch) {
      throw validationError('Existing task branch does not match the expected naming.', 'Inspect context/manifest.yaml; a new slug is required if the branch must change.', {
        repo: repoName,
        expectedBranch,
        legacyBranch,
        actualBranch: repo.task_branch
      });
    }
  }
}

export function assertResumeCheckoutCompatible(manifest: Manifest, selections: RepoCheckoutSelection[]): void {
  for (const selection of selections) {
    const repo = manifest.repos[selection.repo]!;
    const existingCheckout = checkoutRuntime(repo);
    if (!sameCheckout(existingCheckout, selection.checkout)) {
      throw validationError('Existing task uses different checkout settings.', 'Use a new slug to create a task with different checkout settings.', {
        repo: selection.repo,
        existingCheckout,
        requestedCheckout: selection.checkout
      });
    }
    const existingBusinesses = businessRuntime(repo);
    if (!sameStringArray(existingBusinesses, selection.businesses)) {
      throw validationError('Existing task uses different business membership.', 'Use a new slug to create a task with different business inputs.', {
        repo: selection.repo,
        existingBusinesses,
        requestedBusinesses: selection.businesses
      });
    }
  }
}

async function assertRepoSourceCompatible(root: string, repoName: string, repo: ManifestRepo, registry: RepoRegistry): Promise<void> {
  const entry = requireRepo(registry, repoName);
  if (materializationType(repo) === 'dangerously-cursor-source') {
    const localPath = entry.local_path ? path.resolve(entry.local_path) : null;
    const sourcePath = sourceMaterializationPath(repo);
    const currentIdentity = [localPath, sourcePath, repo.source.local_path, repo.source.git_url ?? null].join('\0');
    const expectedIdentity = [localPath, localPath, localPath, entry.git_url ?? null].join('\0');
    if (currentIdentity !== expectedIdentity) {
      throw validationError('Repository source has changed since this source backend task was created.', 'Start a new slug for changed source backend paths.', {
        repo: repoName,
        existing: repo.source,
        current: {
          canonical: entry.git_url ?? localPath,
          value: localPath,
          type: 'local_path',
          git_url: entry.git_url ?? null,
          local_path: localPath
        }
      });
    }
    return;
  }
  const provider = findCheckoutProvider(checkoutType(repo));
  if (provider) {
    provider.checkSource({ ...sourceContext(root, repoName, entry), repo });
    return;
  }
  const current = await resolveRepoSource(repoName, entry);
  // A worktree repo's git_url and local_path name one repository: local-first resolves to the local clone while it is
  // there and to the git_url while it is not, the mirror accepts either (ensureMirror), and the worktree's origin is
  // the git_url both ways. So the identity is the canonical source and the git_url, not the source this run resolved.
  if (current.canonical !== repo.source.canonical || current.git_url !== repo.source.git_url) {
    throw validationError('Repository source has changed since this task was created.', 'End active tasks before rebuilding the mirror, or start a new slug.', {
      repo: repoName,
      existing: repo.source,
      current
    });
  }
}

export async function assertResumeSourceCompatible(root: string, manifest: Manifest, registry: RepoRegistry): Promise<void> {
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    await assertRepoSourceCompatible(root, repoName, repo, registry);
  }
}

export async function assertExistingRepoSelectionCompatible(
  root: string,
  manifest: Manifest,
  selection: RepoCheckoutSelection,
  registry: RepoRegistry,
  baseRefs: Record<string, string> | undefined,
  requestedBackend?: RepoBackend
): Promise<void> {
  const repo = manifest.repos[selection.repo];
  if (!repo) {
    return;
  }
  const existingCheckout = checkoutRuntime(repo);
  if (existingCheckout.type === 'full' && requestedBackend && materializationType(repo) !== requestedBackend) {
    throw validationError('Task already has repo with different repo backend settings.', 'Use the existing repo entry or create a new task for different backend settings.', {
      repo: selection.repo,
      existingRepoBackend: materializationType(repo),
      requestedRepoBackend: requestedBackend
    });
  }
  if (!sameCheckout(existingCheckout, selection.checkout)) {
    throw validationError('Task already has repo with different checkout settings.', 'Use a new task slug for different checkout settings.', {
      repo: selection.repo,
      existingCheckout,
      requestedCheckout: selection.checkout
    });
  }
  const existingBusinesses = businessRuntime(repo);
  if (!sameStringArray(existingBusinesses, selection.businesses)) {
    throw validationError('Task already has repo with different business membership.', 'Use the existing repo entry or create a new task for different business inputs.', {
      repo: selection.repo,
      existingBusinesses,
      requestedBusinesses: selection.businesses
    });
  }
  const requestedBaseRef = baseRefs?.[selection.repo];
  if (requestedBaseRef && !recordedBaseRefMatches(repo, requestedBaseRef)) {
    throw validationError('Task already has repo with different base ref.', 'Use the existing repo entry or create a new task from a different base ref.', {
      repo: selection.repo,
      existingBaseRef: repo.base_ref,
      requestedBaseRef
    });
  }
  await assertRepoSourceCompatible(root, selection.repo, repo, registry);
}

// A start without any repository selection (or with the --no-repos alias) creates a
// repository-free workspace. Flags that only make sense for repositories are
// rejected alongside it, so a mistyped or partial selection never silently turns
// into a workspace without repositories.
export function assertNoReposExclusivity(
  options: TaskRepoMutationOptions,
  seed: Pick<ContextSeed, 'baseRefs'>,
  repoNames: string[]
): void {
  const conflicts: string[] = [];
  if (repoNames.length > 0) {
    conflicts.push('--repo');
  }
  if (options.businessRepoPairs && options.businessRepoPairs.length > 0) {
    conflicts.push('--business-repo');
  }
  if (options.businessAllNames && options.businessAllNames.length > 0) {
    conflicts.push('--business-all');
  }
  if (seed.baseRefs && Object.keys(seed.baseRefs).length > 0) {
    conflicts.push('--base-ref');
  }
  if (options.repoBackend) {
    conflicts.push('--repo-backend');
  }
  if (options.seedPaths && Object.keys(options.seedPaths).length > 0) {
    conflicts.push('--seed-path');
  }
  if (options.depsExplicit) {
    conflicts.push('--deps');
  }
  if (options.refreshLocal === false) {
    conflicts.push('--no-refresh-local');
  }
  if (conflicts.length === 0) {
    return;
  }
  if (options.noRepos) {
    throw validationError(
      '--no-repos cannot be combined with repository flags.',
      'Drop --no-repos to select repositories, or drop the conflicting flags for a repository-free workspace.',
      { conflicts }
    );
  }
  throw validationError(
    'These flags need repositories, but no repository was selected.',
    'Without a repository selection start creates a repository-free workspace. Select repositories with --repo, --business-repo or --business-all, or drop the listed flags.',
    { conflicts }
  );
}

export function assertBaseRefOverrides(repoNames: string[], baseRefs?: Record<string, string>): void {
  if (!baseRefs) {
    return;
  }
  const unknownRepos = Object.keys(baseRefs).filter((repoName) => !repoNames.includes(repoName));
  if (unknownRepos.length > 0) {
    throw validationError('Base ref override references repos that are not in this task.', 'Use --repo, --business-repo, or --business-all for each override target.', {
      unknownRepos,
      requestedRepos: repoNames
    });
  }
}

export function assertSeedPathRepos(repoNames: string[], seedPaths?: Record<string, string>): void {
  if (!seedPaths) {
    return;
  }
  const unknownRepos = Object.keys(seedPaths).filter((repoName) => !repoNames.includes(repoName));
  if (unknownRepos.length > 0) {
    throw validationError('Seed path references repos that are not in this task.', 'Use --repo, --business-repo, or --business-all for each --seed-path target.', {
      unknownRepos,
      requestedRepos: repoNames
    });
  }
}

// A worktree repo records the base ref it actually fetched, which after the main/master fallback is not the one
// requested; the identical request must still match. Other checkouts record the requested ref.
function recordedBaseRefMatches(repo: ManifestRepo, requested: string): boolean {
  return materializationType(repo) === 'worktree' ? fetchedBaseRefMatches(requested, repo.base_ref) : requested === repo.base_ref;
}

export function assertResumeBaseRefsCompatible(manifest: Manifest, baseRefs?: Record<string, string>): void {
  if (!baseRefs) {
    return;
  }
  const conflicts = Object.entries(baseRefs).filter(([repoName, baseRef]) => {
    const repo = manifest.repos[repoName];
    return !repo || !recordedBaseRefMatches(repo, baseRef);
  });
  if (conflicts.length > 0) {
    throw validationError('Existing task uses different base refs.', 'Use a new slug to create a task from different base refs.', {
      existingBaseRefs: Object.fromEntries(Object.entries(manifest.repos).map(([name, repo]) => [name, repo.base_ref])),
      requestedBaseRefs: baseRefs
    });
  }
}

// The slug of an existing task may have been hit by chance, so its instructions are never replaced: that would lose the
// ones of another task. The same text is accepted, so that a `start` that failed can be run again unchanged.
export function assertResumeInstructionsCompatible(taskRoot: string, manifest: Manifest, instructions?: string): void {
  const existing = normalizePersonalPrompt(manifest.task.instructions ?? '');
  if (instructions === undefined || instructions === existing) {
    return;
  }
  const manifestPath = path.join(taskRoot, manifestRelativePath);
  throw validationError(
    existing ? 'Existing task has other instructions.' : 'Existing task has no instructions.',
    `start does not change the instructions of an existing task. For a new task, use a new slug. To change those of this task, edit task.instructions in ${manifestPath}, then run \`${cliName()} doctor ${path.basename(taskRoot)} --repair --execute --json\`.`,
    { taskRoot, manifestPath }
  );
}
