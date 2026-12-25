import { ensureDir, exists, writeYaml } from './fsutil.js';
import { rootPaths } from './paths.js';
import { registerScannedRepos, scanRepos, withRegistryLock, type ScanAction } from './registry.js';
import { validationError } from './errors.js';
import { ensureConfig, repoBackendWarning } from './config.js';
import type { RepoBackend, RepoRegistryEntry } from './types.js';

interface InitRootOptions {
  repoDir?: string;
  repoNames?: string[];
  repoBackend?: RepoBackend;
  /** With `repoDir`: overwrite a registered repo's entry with the scan instead of keeping its settings. */
  replace?: boolean;
}

async function registerReposFromDir(root: string, repoDir: string, repoNames: string[]): Promise<Record<string, RepoRegistryEntry>> {
  const scanned = (await scanRepos(root, repoDir, false)).scanned;
  const selectedNames = repoNames.length > 0 ? repoNames : Object.keys(scanned);
  const missing = selectedNames.filter((name) => !scanned[name]);
  if (missing.length > 0) {
    throw validationError('Requested repos were not found in the scan directory.', 'Check --repo names or use repo add for custom paths.', {
      repoDir,
      missingRepos: missing,
      scannedRepos: Object.keys(scanned).sort()
    });
  }
  const selected: Record<string, RepoRegistryEntry> = {};
  for (const name of selectedNames.sort()) {
    selected[name] = scanned[name];
  }
  return selected;
}

export async function initRoot(root: string, options: InitRootOptions = {}): Promise<Record<string, unknown>> {
  const paths = rootPaths(root);
  await ensureDir(paths.configDir);
  await ensureDir(paths.mirrors);
  await ensureDir(paths.locks);
  await ensureDir(paths.metadata);
  await ensureDir(paths.tasks);
  await ensureDir(paths.archive);
  await withRegistryLock(root, async () => {
    if (!(await exists(paths.registry))) {
      await writeYaml(paths.registry, { repos: {} });
    }
  });
  const config = await ensureConfig(root, options.repoBackend);
  if (!options.repoDir && options.repoNames && options.repoNames.length > 0) {
    throw validationError('--repo requires --repo-dir during init.');
  }
  if (!options.repoDir && options.replace) {
    throw validationError('--replace requires --repo-dir during init.');
  }

  let registeredRepos: string[] = [];
  let repoActions: Record<string, ScanAction> | undefined;
  if (options.repoDir) {
    const selected = await registerReposFromDir(root, options.repoDir, options.repoNames || []);
    repoActions = (await registerScannedRepos(root, selected, options)).actions;
    registeredRepos = Object.keys(selected);
  }
  return {
    root,
    registry: paths.registry,
    config: paths.config,
    repoBackend: config.workspace.repo_backend,
    tasks: paths.tasks,
    mirrors: paths.mirrors,
    registeredRepos,
    ...(repoActions ? { repoActions } : {}),
    ...repoBackendWarning(config.workspace.repo_backend)
  };
}
