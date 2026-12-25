import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchBaseRef } from './base-ref.js';
import { ensureMirror, type SeedReport } from './cache.js';
import { checkoutPlan as checkoutRuntime, requireCheckoutProvider } from './checkout-providers.js';
import { readCheckoutWorkers } from './config.js';
import { cliName } from './distribution.js';
import { CliError, asCliError, blockingError } from './errors.js';
import { claimPoolEntry, type PoolClaimReport } from './pool-claim.js';
import { kickPoolFill } from './pool-dispatch.js';
import { unlockAbandonedClaims } from './pool-store.js';
import { ensureDir, exists, removeTree } from './fsutil.js';
import { hasMidGitState } from './git-state.js';
import { expectedOrigin, materializationType, sourceMaterializationPath } from './materialization.js';
import { rewrittenRemoteUrl } from './remote-url.js';
import { ensureRepoParentDirectories, repoWorkingPath, resolveRepoPath, assertRepoPathsUsable, writeManifest } from './manifest.js';
import { rootStorage } from './paths.js';
import { git } from './shell.js';
import { addWorktreeAtCommit, gitfileAdminDirectory, moveWorktree, unlockWorktree, worktreeCommonDirMatches, worktreeHooksPathMatches, worktreeIsNotBare, worktreeRecords, worktreeSubmodules } from './worktree.js';
import type { Manifest, ManifestRepo } from './types.js';
import { taskId, manifestRepoSource, prepareRepoPathParents } from './task-common.js';
import { sourceBranchRuntime, sourceRepoValidationError, precheckSourceRepos, checkoutSourceRepo } from './source-backend.js';

function expectedRepoOrigin(repo: ManifestRepo): string | null {
  return materializationType(repo) === 'dangerously-cursor-source' ? repo.source.git_url : expectedOrigin(repo.source);
}

async function repoCheckoutHealthy(taskRoot: string, repoName: string, repo: ManifestRepo): Promise<boolean> {
  const repoPath = repoWorkingPath(taskRoot, repo);
  const gitDir = git(['rev-parse', '--git-dir'], repoPath, true);
  if (gitDir.status !== 0) {
    return false;
  }
  const expected = expectedRepoOrigin(repo);
  const origin = git(['remote', 'get-url', 'origin'], repoPath, true);
  if (expected && (origin.status !== 0 || origin.stdout.trim() !== rewrittenRemoteUrl(expected, repoPath))) {
    return false;
  }
  const branch = git(['branch', '--show-current'], repoPath, true);
  const sourceBranch = sourceBranchRuntime(repo);
  const expectedBranch = sourceBranch?.status === 'skipped' ? sourceBranch.current_branch ?? '' : repo.task_branch;
  if (branch.status !== 0 || branch.stdout.trim() !== expectedBranch) {
    return false;
  }
  if (hasMidGitState(repoPath)) {
    return false;
  }
  const materialization = materializationType(repo);
  if (materialization === 'dangerously-cursor-source') {
    const sourcePath = sourceMaterializationPath(repo);
    /* c8 ignore next 3 -- repoWorkingPath resolves source backend repos from source_path, so mismatch is an invariant guard. */
    if (!sourcePath || path.resolve(repoPath) !== sourcePath) {
      return false;
    }
  } else if (materialization === 'worktree') {
    if (!worktreeIsNotBare(repoPath) || !(await worktreeCommonDirMatches(repoPath, repo.cache)) || !(await worktreeHooksPathMatches(repoPath))) {
      return false;
    }
  } else if (!requireCheckoutProvider(materialization).isHealthy({ repoName, repo, repoPath })) {
    return false;
  }
  if (repo.base_ref_resolved_sha) {
    const ancestor = git(['merge-base', '--is-ancestor', repo.base_ref_resolved_sha, 'HEAD'], repoPath, true);
    if (ancestor.status !== 0) {
      return false;
    }
  }
  return true;
}

// Task-scoped destination ref for the base fetch. task_branch is unique per
// task within a repo's mirror, so two concurrent `start` runs sharing this
// bare mirror never collide (see fetchBaseRef).
function worktreeBaseFetchRef(root: string, taskBranch: string): string {
  return `${rootStorage(root).refNamespace}base/${taskBranch}`;
}

// A deleted checkout leaves its task branch in the shared mirror, possibly with
// commits that exist nowhere else. Only a tip already contained in the fetched
// base may be reset.
function unmergedTaskBranchTip(mirror: string, taskBranch: string, sha: string): string | null {
  const tip = git(['--git-dir', mirror, 'rev-parse', '--verify', '--quiet', `refs/heads/${taskBranch}^{commit}`], undefined, true);
  if (tip.status !== 0) {
    return null;
  }
  const commit = tip.stdout.trim();
  return git(['--git-dir', mirror, 'merge-base', '--is-ancestor', commit, sha], undefined, true).status === 0 ? null : commit;
}

function forkPoint(mirror: string, tip: string, sha: string): string {
  const base = git(['--git-dir', mirror, 'merge-base', tip, sha], undefined, true);
  return base.status === 0 ? base.stdout.trim() : sha;
}

// Returns what the repo's pre-warmed pool did for this checkout (null: the repo
// has no pool). A claimed pool entry replaces `worktree add`; any other outcome
// falls back to it.
async function provisionWorktreeRepo(
  root: string,
  taskRoot: string,
  repoName: string,
  repo: ManifestRepo,
  mirror: string,
  checkoutWorkers: number
): Promise<PoolClaimReport | null> {
  const repoPath = resolveRepoPath(taskRoot, repo.path);
  const origin = expectedOrigin(repo.source);
  const { sha, baseRef } = fetchBaseRef(mirror, origin, repo.base_ref, worktreeBaseFetchRef(root, repo.task_branch), rootStorage(root).mirrorRemote);
  repo.base_ref = baseRef;
  const preserved = unmergedTaskBranchTip(mirror, repo.task_branch, sha);
  const pool = await claimPoolEntry({
    root,
    repoName,
    mirror,
    repoPath,
    taskBranch: repo.task_branch,
    sha,
    origin,
    resetBranch: preserved === null,
    checkoutWorkers
  });
  if (pool?.outcome !== 'claimed') {
    addWorktreeAtCommit({
      mirror,
      repoName,
      repoPath,
      taskBranch: repo.task_branch,
      sha,
      origin,
      resetBranch: preserved === null,
      checkoutWorkers
    });
  }
  repo.base_ref_resolved_sha = preserved === null ? sha : (repo.base_ref_resolved_sha ?? forkPoint(mirror, preserved, sha));
  return pool;
}

async function sourceReposNeedingProvision(
  taskRoot: string,
  manifest: Manifest,
  selectedRepos: Set<string> | null
): Promise<Set<string>> {
  const needsProvision = new Set<string>();
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    if (selectedRepos && !selectedRepos.has(repoName)) {
      continue;
    }
    if (materializationType(repo) !== 'dangerously-cursor-source') {
      continue;
    }
    if (await repoCheckoutHealthy(taskRoot, repoName, repo)) {
      continue;
    }
    needsProvision.add(repoName);
  }
  return needsProvision;
}

async function shouldQuarantineWithGitWorktree(repo: ManifestRepo, repoPath: string): Promise<boolean> {
  if (checkoutRuntime(repo).type !== 'full' || materializationType(repo) !== 'worktree') {
    return false;
  }
  return worktreeCommonDirMatches(repoPath, repo.cache);
}

/**
 * A checkout that provisioning moved into `quarantine/` because it failed its health check: `path` is where it went,
 * and `quarantineBranch` the branch it was given in the shared mirror (`quarantine/<slug>/<repo>/<ms>-<id>`, the
 * branches `end` lists in `worktreePrune[].quarantineBranches`), or null when it was given none: a worktree that was
 * not on the task branch keeps its own branch, and a checkout that is not a worktree of the mirror is moved as a
 * directory.
 */
export interface QuarantinedCheckout {
  repo: string;
  path: string;
  quarantineBranch: string | null;
}

/** The `quarantined` field of a result or of an error's details, present only when something was quarantined. */
export function quarantinedResult(quarantined: QuarantinedCheckout[]): { quarantined?: QuarantinedCheckout[] } {
  return quarantined.length > 0 ? { quarantined } : {};
}

/** The error of a command that fails after it quarantined checkouts: its details also carry `quarantined`. */
export function withQuarantined(error: unknown, quarantined: QuarantinedCheckout[]): unknown {
  if (quarantined.length === 0) {
    return error;
  }
  const failure = asCliError(error);
  return new CliError(failure.code, failure.message, failure.exitCode, failure.hint, { ...failure.details, quarantined });
}

// Lists a checkout that has moved into quarantine/ and, when it is on the task branch, gives it the quarantine branch
// with the `<ms>-<id>` suffix of its directory, so that a new checkout can take the task branch. A copy that a killed
// resume already gave that branch reports it too.
function recordQuarantined(
  manifest: Manifest,
  repoName: string,
  repo: ManifestRepo,
  quarantinePath: string,
  suffix: string,
  quarantined: QuarantinedCheckout[]
): void {
  const entry: QuarantinedCheckout = { repo: repoName, path: quarantinePath, quarantineBranch: null };
  quarantined.push(entry);
  const branch = git(['branch', '--show-current'], quarantinePath, true).stdout.trim();
  const quarantineBranch = `quarantine/${manifest.task.slug}/${repoName}/${suffix}`;
  if (branch === repo.task_branch) {
    git(['branch', '-m', quarantineBranch], quarantinePath);
    entry.quarantineBranch = quarantineBranch;
  } else if (branch === quarantineBranch) {
    entry.quarantineBranch = quarantineBranch;
  }
}

function quarantineLockReason(root: string, repoName: string): string {
  return `${rootStorage(root).slug} quarantine ${repoName} pid ${process.pid} at ${Date.now()}`;
}

function isQuarantineLock(root: string, repoName: string, lock: string | null): boolean {
  return lock?.startsWith(`${rootStorage(root).slug} quarantine ${repoName} pid `) === true;
}

// A resume killed while quarantineRepo moved a worktree leaves the quarantine half done, and the next resume finds no
// checkout at the repo path. Killed inside `git worktree move`, after Git renamed the directory and before it recorded
// the new path, the mirror's record still names the repo path and carries the move's lock: the prune before the next
// `git worktree add` skips a locked record, and the add refuses that path on every attempt. Killed after that and
// before the unlock, the moved checkout keeps the lock and may keep the task branch, which the add needs too. The task
// operation lock is held, so the owner of such a lock is gone, and this resume finishes the quarantine: the newest
// copy under quarantine/ whose `.git` file names the stranded record is registered where it is (`git worktree repair`,
// which keeps its HEAD, index and per-worktree config), and each finished copy is given its quarantine branch, listed
// in `quarantined` and unlocked, as the killed run would have done. A stranded record with no copy left (it was
// deleted) is only unlocked, and so is a locked record under quarantine/ whose copy was deleted, so that the prune drops
// them and frees the task branch they may hold. A copy registered elsewhere is not this task's.
async function finishInterruptedQuarantine(
  root: string,
  taskRoot: string,
  manifest: Manifest,
  repoName: string,
  repo: ManifestRepo,
  repoPath: string,
  quarantined: QuarantinedCheckout[]
): Promise<void> {
  const records = worktreeRecords(repo.cache).filter((record) => isQuarantineLock(root, repoName, record.lock));
  if (records.length === 0) {
    return;
  }
  const quarantineDir = path.join(taskRoot, 'quarantine');
  const realQuarantineDir = path.join(await fs.realpath(taskRoot), 'quarantine');
  const recordedRepoPath = path.join(await fs.realpath(path.dirname(repoPath)), path.basename(repoPath));
  const copyName = new RegExp(`^${repoName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+-[0-9a-f]+)$`);
  const names = (await fs.readdir(quarantineDir).catch(() => [] as string[])).filter((name) => copyName.test(name)).sort();
  const finished = new Set<string>();
  for (const record of records) {
    if (record.path === recordedRepoPath) {
      // Git writes the real path of the administrative directory into the `.git` file of a worktree. An older copy
      // can name the same directory: one whose record a prune dropped before this move took a lock, and which a later
      // checkout's record replaced. Names sort by their `<ms>`, so the last copy found is the one that moved last.
      const admin = path.join(await fs.realpath(path.dirname(record.admin)), path.basename(record.admin));
      let copy: string | undefined;
      for (const name of names) {
        const gitfile = await fs.readFile(path.join(quarantineDir, name, '.git'), 'utf8').catch(() => '');
        // Git rewrites the `.git` file after it has moved the directory, so a relative `gitdir:` line may still be the one
        // Git wrote for the place the checkout moved from, and it names the administrative directory from there.
        if (gitfileAdminDirectory(path.join(quarantineDir, name), gitfile) === admin || gitfileAdminDirectory(recordedRepoPath, gitfile) === admin) {
          copy = name;
        }
      }
      if (copy === undefined) {
        unlockWorktree(repo.cache, repoPath);
        continue;
      }
      git(['--git-dir', repo.cache, 'worktree', 'repair', path.join(quarantineDir, copy)]);
      finished.add(copy);
    } else if (names.includes(path.relative(realQuarantineDir, record.path))) {
      finished.add(path.relative(realQuarantineDir, record.path));
    } else if (path.dirname(record.path) === realQuarantineDir && !(await exists(record.path))) {
      unlockWorktree(repo.cache, record.path);
    }
  }
  for (const name of names.filter((candidate) => finished.has(candidate))) {
    const copy = path.join(quarantineDir, name);
    recordQuarantined(manifest, repoName, repo, copy, copyName.exec(name)![1], quarantined);
    unlockWorktree(repo.cache, copy);
  }
}

// Each checkout is listed in `quarantined` as soon as it has moved, so a provisioning that fails afterwards can still
// say where it went. The directory and the branch share their `<ms>-<id>` suffix.
async function quarantineRepo(
  root: string,
  taskRoot: string,
  manifest: Manifest,
  repoName: string,
  repo: ManifestRepo,
  repoPath: string,
  quarantined: QuarantinedCheckout[]
): Promise<void> {
  const suffix = `${Date.now()}-${taskId()}`;
  const quarantinePath = path.join(taskRoot, 'quarantine', `${repoName}-${suffix}`);
  await ensureDir(path.dirname(quarantinePath));
  if (!(await shouldQuarantineWithGitWorktree(repo, repoPath))) {
    await fs.rename(repoPath, quarantinePath);
    quarantined.push({ repo: repoName, path: quarantinePath, quarantineBranch: null });
    return;
  }
  // Git cannot move this worktree, so every resume would fail the same way on the move. Nothing has changed yet, and
  // the repos provisioned before this one are already in the manifest, so a re-run continues here.
  const submodules = worktreeSubmodules(repoPath);
  if (submodules) {
    const task = path.basename(taskRoot);
    throw blockingError(
      `Cannot move the checkout of ${repoName} into quarantine/: Git cannot move a worktree that holds submodule repositories.`,
      `The checkout fails its health check. Make it healthy again so that it is kept, then re-run the command: \`${cliName()} doctor ${task} --json\` names the checks it fails (for example a branch other than ${repo.task_branch}, or a merge or rebase in progress), and \`${cliName()} doctor ${task} --repair --execute --json\` fixes its origin and hooks path. Or, once the work in its submodule repositories is pushed, take them out of the checkout and re-run the command to move it into quarantine/: run \`git submodule deinit --all --force\` in ${repoPath} for those that .gitmodules registers and delete ${submodules.modules}, where their repositories stay, and move any other repository that details.gitlinks lists out of the checkout.`,
      { repo: repoName, path: repoPath, reason: 'submodules-initialized', submodules: submodules.checkedOut, gitlinks: submodules.gitlinks, modules: submodules.modules }
    );
  }
  // A start killed while its pool claim moved the entry into place leaves this checkout locked, and so does one killed
  // during its own `git worktree add` (Git's "initializing" lock, whose text may be localized). The task operation lock
  // is held, so no live process can own a lock on the task's own checkout: the old lock goes, and the move takes its
  // own. A `git worktree prune` of the shared mirror (an `end` of another task, a pool fill, another start) skips a
  // locked worktree; without the lock, one that ran between the rename and Git's update of its record would drop the
  // record and leave the moved checkout without its Git state. Until the move the directory is in place, which no
  // prune touches either. The task branch is renamed before the unlock, so that a resume killed at any point after
  // Git's rename leaves the lock, by which the next resume finds the copy and finishes (finishInterruptedQuarantine).
  unlockAbandonedClaims(repo.cache);
  unlockWorktree(repo.cache, repoPath);
  moveWorktree(repo.cache, repoPath, quarantinePath, quarantineLockReason(root, repoName),
    () => recordQuarantined(manifest, repoName, repo, quarantinePath, suffix, quarantined));
}

/** Seed directories by repo name for `--seed-path`, and where provisioning reports what it did with each. */
export interface SeedProvision {
  paths: Record<string, string>;
  reports: Record<string, SeedReport>;
}

export function seedProvision(seedPaths: Record<string, string> | undefined): SeedProvision | undefined {
  return seedPaths && Object.keys(seedPaths).length > 0 ? { paths: seedPaths, reports: {} } : undefined;
}

// A repo with a seed path that never reached a mirror (a provider checkout, the source backend) was not seeded.
export function seedResult(seeds: SeedProvision | undefined): { seed?: Record<string, SeedReport> } {
  if (!seeds) {
    return {};
  }
  const seed = { ...seeds.reports };
  for (const [repoName, seedPath] of Object.entries(seeds.paths)) {
    seed[repoName] ??= { path: path.resolve(seedPath), used: false, reason: 'not-mirror-backed' };
  }
  return { seed };
}

// Returns what the pre-warmed pool did for each repo that has one. Each checkout moved into quarantine/ is added to
// `quarantined` when it moves, also when provisioning fails later.
export async function provisionRepos(
  root: string,
  taskRoot: string,
  manifest: Manifest,
  onlyRepos?: string[],
  seeds?: SeedProvision,
  quarantined: QuarantinedCheckout[] = []
): Promise<PoolClaimReport[]> {
  const checkoutWorkers = await readCheckoutWorkers(root);
  const poolReports: PoolClaimReport[] = [];
  const selectedRepos = onlyRepos ? new Set(onlyRepos) : null;
  const selectedRepoPaths = Object.entries(manifest.repos)
    .filter(([repoName]) => !selectedRepos || selectedRepos.has(repoName))
    .map(([, repo]) => repo.path);
  assertRepoPathsUsable(taskRoot, selectedRepoPaths);
  await prepareRepoPathParents(taskRoot, selectedRepoPaths);
  const sourceReposToProvision = await sourceReposNeedingProvision(taskRoot, manifest, selectedRepos);
  const sourcePlans = precheckSourceRepos(manifest, sourceReposToProvision);
  for (const [repoName, repo] of Object.entries(manifest.repos)) {
    if (selectedRepos && !selectedRepos.has(repoName)) {
      continue;
    }
    const checkout = checkoutRuntime(repo);
    if (materializationType(repo) === 'dangerously-cursor-source') {
      if (!sourceReposToProvision.has(repoName)) {
        await writeManifest(taskRoot, manifest);
        continue;
      }
      const sourcePlan = sourcePlans.get(repoName);
      /* c8 ignore next 3 -- sourcePlans is built from sourceReposToProvision in this function; this is an invariant guard. */
      if (!sourcePlan) {
        sourceRepoValidationError(repoName, repo, sourceMaterializationPath(repo), 'missing-source-precheck');
      }
      checkoutSourceRepo(repoName, repo, sourcePlan);
      await writeManifest(taskRoot, manifest);
      continue;
    }
    let repoPath = await ensureRepoParentDirectories(taskRoot, repo.path);
    let mirrorForWorktree: string | null = null;
    if (checkout.type === 'full') {
      const seedPath = seeds?.paths[repoName];
      const fetch = await ensureMirror(root, repoName, manifestRepoSource(repo), manifest.defaults.freshness_window_seconds,
        seedPath === undefined ? undefined : { seedPath });
      if (seeds && fetch.seed) {
        seeds.reports[repoName] = fetch.seed;
      }
      repo.fetch.last_at = fetch.lastFetchAt;
      repo.fetch.last_status = fetch.status;
      mirrorForWorktree = fetch.mirror;
    }
    repoPath = resolveRepoPath(taskRoot, repo.path);
    if (await exists(repoPath)) {
      if ((await exists(path.join(repoPath, '.git'))) && (await repoCheckoutHealthy(taskRoot, repoName, repo))) {
        // Materialization can finish before its manifest checkpoint. Recover an
        // observed baseline without resetting the branch or touching user files.
        if (repo.base_ref_resolved_sha === null) {
          repo.base_ref_resolved_sha = git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
        }
        await writeManifest(taskRoot, manifest);
        continue;
      }
      await quarantineRepo(root, taskRoot, manifest, repoName, repo, repoPath, quarantined);
    } else if (checkout.type === 'full') {
      await finishInterruptedQuarantine(root, taskRoot, manifest, repoName, repo, repoPath, quarantined);
    }
    repoPath = await ensureRepoParentDirectories(taskRoot, repo.path);
    repoPath = resolveRepoPath(taskRoot, repo.path);
    if (checkout.type !== 'full') {
      const provider = requireCheckoutProvider(checkout.type);
      let provisioned: ReturnType<typeof provider.provision>;
      try {
        provisioned = provider.provision({ repoName, repo, repoPath });
      } catch (error) {
        // A provider runs several steps (a clone, then its selection, the task branch, an origin check) and cleans
        // up nothing when a later one fails. repoPath did not exist (an unhealthy directory was just moved into
        // quarantine/), so all that is there is what the failed provision created. Left in place, every resume would
        // quarantine it and fail the same way again, adding a full clone to quarantine/ per retry. The provider's error
        // names the cause, so a removal that fails does not replace it; the next resume quarantines what is left.
        await removeTree(repoPath).catch(() => undefined);
        throw error;
      }
      repo.base_ref_resolved_sha = provisioned.baseSha;
      repo.fetch.last_at = new Date().toISOString();
      repo.fetch.last_status = provisioned.fetchStatus;
    } else {
      const poolReport = await provisionWorktreeRepo(root, taskRoot, repoName, repo, mirrorForWorktree as string, checkoutWorkers);
      if (poolReport) {
        poolReports.push(poolReport);
      }
    }
    await writeManifest(taskRoot, manifest);
  }
  // A claim took an entry out of the pool, or there was none to take: let a
  // detached worker refill it. A broken pool.yaml says nothing about which repos
  // have a pool.
  await kickPoolFill(
    root,
    poolReports.filter((report) => report.outcome === 'claimed' || report.reason !== 'pool-config-invalid').map((report) => report.repo)
  );
  return poolReports;
}
