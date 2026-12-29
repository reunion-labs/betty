import path from 'node:path';
import { mirrorPath } from './cache.js';
import type { ManifestRuntimeKey } from './reserved-names.js';
import { requireCheckoutProvider } from './checkout-providers.js';
import { validationError } from './errors.js';
import { assertValidRepoName, taskBranch } from './manifest.js';
import { deriveRepoTaskPath } from './repo-layout.js';
import { requireRepo, resolveRepoSource } from './registry.js';
import { sourceContext } from './task-common.js';
import type { ContextSeed, Manifest, ManifestRepo, RepoBackend, RepoCheckoutSelection, RepoRegistry } from './types.js';

export async function buildManifest(
  root: string,
  slug: string,
  id: string,
  selections: RepoCheckoutSelection[],
  registry: RepoRegistry,
  seed: ContextSeed,
  repoBackend: RepoBackend,
  personalPrompt: string,
  instructions?: string
): Promise<Manifest> {
  const manifest: Manifest = {
    schema_version: 3,
    task: {
      id,
      slug,
      workspace_name: seed.workspaceName || null,
      created_at: new Date().toISOString(),
      personal_prompt: personalPrompt || null,
      // Without a text there is no key: see the type.
      ...(instructions === undefined ? {} : { instructions })
    },
    defaults: {
      freshness_window_seconds: 300
    },
    repos: {}
  };
  const repoPaths = planRepoTaskPaths(selections, registry, manifest.repos);

  for (const selection of selections) {
    manifest.repos[selection.repo] = await buildManifestRepo(
      root,
      slug,
      id,
      selection,
      registry,
      seed.baseRefs,
      repoBackend,
      repoPaths[selection.repo]
    );
  }

  return manifest;
}

export async function buildManifestRepo(
  root: string,
  slug: string,
  id: string,
  selection: RepoCheckoutSelection,
  registry: RepoRegistry,
  baseRefs: Record<string, string> | undefined,
  repoBackend: RepoBackend,
  repoPath: string
): Promise<ManifestRepo> {
  const repoName = selection.repo;
  // The branch is built first: a slug Git cannot take is refused before the source of the repo is resolved.
  const branch = taskBranch(slug, id);
  const entry = requireRepo(registry, repoName);
  const provider = selection.checkout.type === 'full' ? undefined : requireCheckoutProvider(selection.checkout.type);
  const source = provider
    ? provider.resolveSource(sourceContext(root, repoName, entry))
    : repoBackend === 'dangerously-cursor-source'
      ? (() => {
          if (!entry.local_path) {
            throw validationError('Dangerously cursor source backend requires registry local_path.', 'Register a local_path for this repo or use the worktree backend.', {
              repo: repoName,
              repoBackend,
              registryEntry: entry
            });
          }
          const localPath = path.resolve(entry.local_path);
          return {
            canonical: entry.git_url ?? localPath,
            value: localPath,
            type: 'local_path' as const,
            preference: entry.source_preference,
            git_url: entry.git_url ?? null,
            local_path: localPath
          };
        })()
      : await resolveRepoSource(repoName, entry);
  const baseRef = baseRefs?.[repoName] || entry.base_ref || 'main';
  assertValidRepoName(repoName);
  const materialization =
    provider
      ? { materialization: { type: provider.type } }
      : repoBackend === 'dangerously-cursor-source'
        ? {
            materialization: {
              type: 'dangerously-cursor-source',
              cursor_only: true,
              source_path: source.local_path
            }
          }
        : { materialization: { type: repoBackend } };
  return {
    source,
    cache: mirrorPath(root, repoName),
    path: repoPath,
    base_ref: baseRef,
    base_ref_resolved_sha: null,
    task_branch: branch,
    read_only: entry.read_only,
    runtime: {
      ...({
        ...(selection.businesses.length > 0 ? { businesses: [...selection.businesses] } : {}),
        checkout: { type: selection.checkout.type },
        ...materialization
      } satisfies Partial<Record<ManifestRuntimeKey, unknown>>),
      ...(provider ? { [provider.runtimeKey]: provider.buildRuntime(selection.checkout) } : {})
    },
    fetch: {
      last_at: null,
      last_status: 'unknown'
    }
  };
}

export function repoPathsOverlap(leftPath: string, rightPath: string): boolean {
  const left = leftPath.toLowerCase();
  const right = rightPath.toLowerCase();
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function planRepoTaskPaths(
  selections: RepoCheckoutSelection[],
  registry: RepoRegistry,
  existingRepos: Manifest['repos']
): Record<string, string> {
  const candidates = Object.fromEntries(
    selections.map((selection) => [selection.repo, deriveRepoTaskPath(selection.repo, requireRepo(registry, selection.repo))])
  );
  const existingPaths = Object.values(existingRepos).map((repo) => repo.path);
  const candidateEntries = Object.entries(candidates);
  const conflict = candidateEntries.find(([repoName, repoPath], index) =>
    existingPaths.some((existingPath) => repoPathsOverlap(repoPath, existingPath)) ||
    candidateEntries.slice(index + 1).some(([, otherPath]) => repoPathsOverlap(repoPath, otherPath))
  );
  if (conflict) {
    throw validationError(
      'Repository checkout paths conflict after applying the Git remote layout.',
      'Use distinct repo registrations or Git remote paths so every checkout has a non-overlapping path.',
      {
        repo: conflict[0],
        candidates,
        existingPaths: Object.fromEntries(Object.entries(existingRepos).map(([name, repo]) => [name, repo.path]))
      }
    );
  }
  return candidates;
}
