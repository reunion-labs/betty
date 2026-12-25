import fs from 'node:fs/promises';
import path from 'node:path';
import { checkoutProviders, checkoutType, requireCheckoutProvider } from './checkout-providers.js';
import { cliName } from './distribution.js';
import { doctorTask } from './doctor.js';
import { CliError, asCliError, blockingError, configError, validationError } from './errors.js';
import { statusEntries } from './git-baseline.js';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { assertHookOperationAvailable, recoverEmptyHookOperation } from './hooks-operation-store.js';
import { readManifest } from './manifest.js';
import { materializationType } from './materialization.js';
import { rootPaths } from './paths.js';
import type { CheckoutProvider, CheckoutRestore } from './plugin-api.js';
import { TERMINATING_INFIX } from './reclaim.js';
import { restorePointRelativePath, type RestorePoint } from './restore-points.js';
import { git } from './shell.js';
import { doctorAllowsLifecycle } from './task.js';
import { workspaceFileName } from './templates.js';
import type { Manifest, ManifestRepo } from './types.js';
import { worktreeHead } from './worktree.js';

// What remove-repo and restore-repo share: the backend vocabulary, the argument and task checks, the checkout kinds
// they support, the locks, the error and result helpers, and the observation of a checkout.

// `worktree` for a repository of the built-in `full` checkout; otherwise the type of the checkout provider
// that owns it, whose repositories are standalone clones (see CheckoutRestore in the plugin API).
export type Backend = string;
const WORKTREE: Backend = 'worktree';

export function isClone(backend: Backend): boolean {
  return backend !== WORKTREE;
}

export interface RestorePointSummary {
  id: string;
  path: string;
  state: string;
  recovered: boolean;
}

const REPO_NAME = /^[A-Za-z0-9._-]+$/;

export function normalizeRepoNames(names: string[], command: 'remove-repo' | 'restore-repo'): string[] {
  const unique = [...new Set(names)];
  if (unique.length === 0) {
    throw configError(
      `At least one --repo is required for ${command}.`,
      command === 'remove-repo'
        ? `Pass --repo <name>, repeated for more repos; \`${cliName()} status <task> --json\` lists the repos of the task.`
        : `Pass --repo <name>, repeated for more repos: the repos whose newest restore point is removed (context/restore-points/<repo>/ in the task).`
    );
  }
  const invalid = unique.filter((name) => !REPO_NAME.test(name) || name === '.' || name === '..');
  if (invalid.length > 0) {
    throw validationError(`Invalid repo name for ${command}.`, 'Repo names use letters, digits, ".", "_" and "-".', { repos: invalid });
  }
  return unique;
}

// resolveTask accepts any path with a manifest, so the archived copy of an ended
// task and a task that end has already renamed to its terminating sentinel must be
// refused here.
export async function loadActiveTask(root: string, taskRoot: string, command: string): Promise<Manifest> {
  const resolved = path.resolve(taskRoot);
  // Symbolic links (a /home alias, a task passed by its real path) must not make an active task look foreign.
  if (
    (await fs.realpath(path.dirname(resolved))) !== (await fs.realpath(rootPaths(root).tasks)) ||
    path.basename(resolved).includes(TERMINATING_INFIX)
  ) {
    throw validationError(`${command} only works on an active task.`, `Pass the task from ${cliName()} ls; archived and terminating copies are read-only.`, {
      taskRoot
    });
  }
  const manifest = await readManifest(taskRoot);
  if (manifest.task.parent_id) {
    throw validationError(
      `${command} does not support child tasks.`,
      'A child task keeps the repositories chosen at child create. Create another child task from the parent with the repositories you need.',
      { taskRoot, parentId: manifest.task.parent_id }
    );
  }
  return manifest;
}

// A provider that can recreate its clones.
export type RestorableProvider = CheckoutProvider & { restore: CheckoutRestore };

// The checkouts these commands can handle, for the hint of a refusal: the worktree and every loaded provider that
// can recreate its clones, each by the label it gives itself (default: its type).
function supportedCheckouts(): string {
  const kinds = ['worktree', ...checkoutProviders().flatMap((provider) => (provider.restore ? [provider.restore.label ?? provider.type] : []))];
  const last = kinds[kinds.length - 1];
  return kinds.length === 1 ? last : `${kinds.slice(0, -1).join(', ')} and ${last}`;
}

interface Checkout {
  backend: Backend;
  // The provider that owns a standalone clone; null for a worktree.
  provider: RestorableProvider | null;
}

// A repository can be removed and restored when it is a worktree of the shared mirror or when its checkout
// provider declares how to recreate its clone. Anything else is refused before anything is changed.
export function checkoutOf(name: string, repo: ManifestRepo): Checkout {
  if (materializationType(repo) === 'dangerously-cursor-source') {
    throw validationError(
      `Repository ${name} uses the deprecated dangerously-cursor-source backend, which remove-repo and restore-repo do not support.`,
      `Only ${supportedCheckouts()} checkouts can be removed and restored.`,
      { repo: name }
    );
  }
  const type = checkoutType(repo);
  return type === 'full' ? { backend: WORKTREE, provider: null } : providerOf(name, type);
}

export function providerOf(name: string, type: string): Checkout {
  const provider = requireCheckoutProvider(type);
  if (!provider.restore) {
    throw validationError(
      `Repository ${name} uses the ${type} checkout type, which remove-repo and restore-repo do not support.`,
      `Only ${supportedCheckouts()} checkouts can be removed and restored.`,
      { repo: name, checkoutType: type }
    );
  }
  return { backend: type, provider: provider as RestorableProvider };
}

// The same order as add-repo/start/end/child create: the per-slug operation lock,
// then the workspace lock the Hook runs use.
export async function withWorkspaceLocks<T>(root: string, taskRoot: string, manifest: Manifest, work: () => Promise<T>): Promise<T> {
  const releaseOperation = await acquireHookWorkspaceLock(root, `operation:${manifest.task.slug}`, taskRoot);
  try {
    await recoverEmptyHookOperation(root, manifest.task.slug);
    await assertHookOperationAvailable(root, manifest.task.slug);
    // Like end: a killed owner's lock is recovered when no Hook run is unfinished, so the same command can simply be re-run.
    const releaseWorkspace = await acquireHookWorkspaceLock(root, manifest.task.id, taskRoot, null, { recoverTeardown: true });
    try {
      return await work();
    } finally {
      await releaseWorkspace();
    }
  } finally {
    await releaseOperation();
  }
}

// A batch that fails part-way keeps what it finished; the error says where it
// stopped so the same command can be run again.
export function withProgress(error: unknown, progress: Record<string, unknown>): CliError {
  const failure = asCliError(error);
  return new CliError(
    failure.code,
    failure.message,
    failure.exitCode,
    `${failure.hint ? `${failure.hint} ` : ''}Fix the cause, then re-run the same command to continue.`,
    { ...failure.details, ...progress }
  );
}

export function pointSummary(point: RestorePoint, recovered: boolean): RestorePointSummary {
  return { id: point.id, path: restorePointRelativePath(point.repo, point.id), state: point.state, recovered };
}

// The workspace file of a result, by name and by path.
export function workspaceFields(taskRoot: string, manifest: Manifest): { workspaceFile: string; workspacePath: string } {
  return {
    workspaceFile: workspaceFileName(manifest),
    workspacePath: path.join(taskRoot, workspaceFileName(manifest))
  };
}

export function statusLines(entries: ReturnType<typeof statusEntries>): string[] {
  return entries.filter((entry) => entry.status !== '!!').map((entry) => `${entry.status} ${entry.file}`);
}

export function sameList(left: string[], right: string[]): boolean {
  const sortedRight = [...right].sort();
  return left.length === right.length && [...left].sort().every((value, index) => value === sortedRight[index]);
}

// HEAD, current branch and porcelain status as they are right now.
export function observeCheckout(repoPath: string): { head: string | null; branch: string | null; status: string[] } {
  const { commit, branch } = worktreeHead(repoPath);
  const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], repoPath).stdout;
  return { head: commit, branch, status: statusLines(statusEntries(status)) };
}

function expectedStatus(point: RestorePoint): string[] {
  return point.status.filter((line) => !point.discarded.includes(line.slice(3)));
}

export function assertMatchesPoint(point: RestorePoint, observed: ReturnType<typeof observeCheckout>, hint: string): void {
  if (observed.head !== point.head.sha || observed.branch !== point.head.branch || !sameList(observed.status, expectedStatus(point))) {
    throw blockingError('The checkout does not match its restore point.', hint, {
      repo: point.repo,
      restorePoint: point.id,
      expected: { head: point.head, status: expectedStatus(point) },
      observed
    });
  }
}

// Empty directories between the checkout and the task's repos/ directory, repos/
// included, so that a workspace without repositories looks like one that never had any.
export async function removeEmptyParents(taskRoot: string, repoLogicalPath: string): Promise<void> {
  const segments = repoLogicalPath.split('/');
  for (let length = segments.length - 1; length >= 1; length -= 1) {
    const directory = path.join(taskRoot, ...segments.slice(0, length));
    const entries = await fs.readdir(directory).catch(() => null);
    if (entries && entries.length > 0) {
      return;
    }
    if (entries) {
      await fs.rmdir(directory);
    }
  }
}

// Whether remove-repo takes this entry (checkoutOf refuses the rest).
function canRemove(name: string, repo: ManifestRepo): boolean {
  try {
    checkoutOf(name, repo);
    return true;
  } catch {
    return false;
  }
}

/** One check that keeps the final doctor from passing: an `error` check, or a `repairable` one. */
export interface FailingCheck {
  repo?: string;
  check: string;
  state: string;
}

function failingChecks(doctor: Record<string, unknown>): FailingCheck[] {
  return (doctor.checks as Array<Record<string, unknown>>)
    .filter((check) => check.state === 'error' || check.state === 'repairable')
    .map((check) => ({ ...(typeof check.repo === 'string' ? { repo: check.repo } : {}), check: String(check.check), state: String(check.state) }));
}

/**
 * Fails when the final doctor of a lifecycle command does not pass. `details` keep `taskRoot` and `doctor`, and add
 * `failingChecks` (`{ repo?, check, state }` of the checks that gate) and what the command had already done
 * (`progress`: for remove-repo the removed repos, the restore points and the pending repos), since that work stands
 * when the gate fails. `repos` are the repos the task still holds: with them the hint names the one `remove-repo` call
 * that takes out every repo whose checkout directory is gone, and `doctor --repair` when something is repairable.
 */
export async function assertDoctorAllows(
  taskRoot: string,
  command: string,
  progress?: Record<string, unknown>,
  repos?: Record<string, ManifestRepo>
): Promise<Record<string, unknown>> {
  const doctor = await doctorTask(taskRoot);
  if (!doctorAllowsLifecycle(doctor)) {
    const task = path.basename(taskRoot);
    const failing = failingChecks(doctor);
    const steps: string[] = [];
    if (progress) {
      steps.push('The removal is done: the repos in details.removedRepos stay removed, and running remove-repo again for them changes nothing.');
    }
    const missing = [...new Set(failing.filter((check) => check.check === 'repo-path' && repos?.[check.repo as string]).map((check) => check.repo as string))];
    if (repos && missing.length > 0 && missing.every((name) => canRemove(name, repos[name]))) {
      const missingFlags = missing.map((name) => `--repo ${name}`).join(' ');
      steps.push(`These repos have no checkout directory: ${missing.join(', ')}. Take them all out in one call with \`${cliName()} remove-repo ${task} ${missingFlags} --json\`.`);
    }
    if (failing.some((check) => check.state === 'repairable')) {
      steps.push(`Fix the repairable checks with \`${cliName()} doctor ${task} --repair --execute --json\`.`);
    }
    steps.push(`Run \`${cliName()} doctor ${task} --json\` for details before using this workspace.`);
    throw validationError(`Task doctor failed after ${command}.`, steps.join(' '), { taskRoot, doctor, failingChecks: failing, ...progress });
  }
  return doctor;
}
