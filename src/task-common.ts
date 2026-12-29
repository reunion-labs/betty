import crypto from 'node:crypto';
import { checkoutProviders, checkoutType } from './checkout-providers.js';
import type { DepsMode } from './deps.js';
import { planHooks, type HookEvent, type HookExecutor } from './hooks-config.js';
import type { PlannedHookEvent } from './hooks-order.js';
import type { LocalPullResult } from './repo-pull.js';
import { ensureRepoParentDirectories } from './manifest.js';
import { rootStorage } from './paths.js';
import type { Manifest, ManifestRepo, RepoBackend, RepoRegistryEntry, ResolvedRepoSource } from './types.js';

export function taskId(): string {
  return crypto.randomBytes(4).toString('hex');
}

export function doctorAllowsLifecycle(result: Record<string, unknown>): boolean {
  const summary = result.summary as Record<string, unknown> | undefined;
  return result.operational === true && Number(summary?.repairable || 0) === 0;
}

export function stringArrayFromRuntime(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function businessRuntime(repo: ManifestRepo): string[] {
  return stringArrayFromRuntime(repo.runtime.businesses);
}

// The selection flags that name an existing repo the way the task holds it, for the add-repo and start commands a hint
// prints: its checkout and business membership must match the request (assertExistingRepoSelectionCompatible,
// assertResumeCheckoutCompatible). A repo that joined through businesses, as every provider repo does, is selected
// through each of them in the recorded order; `--repo` selects a full checkout with no business.
export function repoSelectionFlags(name: string, repo: ManifestRepo): string[] {
  const businesses = businessRuntime(repo);
  return businesses.length > 0 ? businesses.map((business) => `--business-repo ${business}/${name}`) : [`--repo ${name}`];
}

export function sourceContext(root: string, repoName: string, entry: RepoRegistryEntry): { repoName: string; entry: RepoRegistryEntry; configDirName: string } {
  return { repoName, entry, configDirName: rootStorage(root).configDirName };
}

export function manifestRepoSource(repo: ManifestRepo): ResolvedRepoSource {
  return {
    canonical: repo.source.canonical,
    value: repo.source.value,
    type: repo.source.type,
    preference: repo.source.preference,
    git_url: repo.source.git_url,
    local_path: repo.source.local_path
  };
}

export async function prepareRepoPathParents(taskRoot: string, repoPaths: string[]): Promise<void> {
  for (const repoPath of repoPaths) {
    await ensureRepoParentDirectories(taskRoot, repoPath);
  }
}

// Call before caller confirmation, Hook dispatch, and any persistence, so a
// missing or unusable checkout tool leaves no task directory, manifest change, or
// Hook run behind. Each provider checks the repos it owns.
export function preflightCheckouts(command: 'start' | 'add-repo' | 'restore-repo', repos: Manifest['repos']): void {
  for (const provider of checkoutProviders()) {
    const owned = Object.entries(repos).filter(([, repo]) => checkoutType(repo) === provider.type).map(([name]) => name);
    if (owned.length > 0) {
      provider.preflight({ command, repos: owned });
    }
  }
}

export interface StartTaskLocalRefreshEntry extends LocalPullResult {
  repo: string;
}

export interface StartTaskLocalRefresh {
  enabled: boolean;
  repos: StartTaskLocalRefreshEntry[];
}

export interface TaskRepoMutationOptions {
  deps?: DepsMode;
  depsExplicit?: boolean;
  hookExecutor?: HookExecutor;
  confirm?: string;
  dryRun?: boolean;
  repoBackend?: RepoBackend;
  refreshLocal?: boolean;
  businessRepoPairs?: string[];
  businessAllNames?: string[];
  noRepos?: boolean;
  /** `start --instructions` and `--instructions-file`: the normalized text for `task.instructions`, never empty. */
  instructions?: string;
  /** `--seed-path`: local repositories whose objects seed a mirror that is created for the repo of that name. */
  seedPaths?: Record<string, string>;
}

// Repo Hooks of checkouts that do not exist yet are planned after
// materialization, so these steps list global Hooks and say so.
export async function globalHookEvents(root: string, taskRoot: string, manifest: Manifest, events: HookEvent[], executor?: HookExecutor): Promise<PlannedHookEvent[]> {
  const planned: PlannedHookEvent[] = [];
  for (const event of events) planned.push({ event, plan: await planHooks(root, taskRoot, manifest, event, { repos: [], executor }), repoHooksLater: true });
  return planned;
}
