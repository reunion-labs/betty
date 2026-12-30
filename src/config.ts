import os from 'node:os';
import { z } from 'zod';
import { SUBCODES } from './error-subcodes.js';
import { validationError, type CliError } from './errors.js';
import { ensureDir, exists, readValidatedYaml, writeFileContent, type YamlFile } from './fsutil.js';
import { rootPaths } from './paths.js';
import { withRootFileLock } from './registry.js';
import type { RootConfig, RepoBackend } from './types.js';
import { cliName } from './distribution.js';

export const DEFAULT_REPO_BACKEND: RepoBackend = 'worktree';
// Every task worktree is checked out with Git parallel checkout
// (`checkout.workers`). Unless `workspace.checkout_workers` says otherwise the
// worker count is min(8, CPU cores). One measurement on a single machine, a
// 259k-file repository: 79-105 s serial, 49.5 s with 8 workers, 43-51 s with 18.
const DEFAULT_CHECKOUT_WORKERS_CAP = 8;
export const MAX_CHECKOUT_WORKERS = 64;
export function sourceBackendDeprecation(): string {
  return `The dangerously-cursor-source repo backend is deprecated and may be removed in a future major release; tasks that already use it keep working. Use the default worktree backend for new task repos: ${cliName()} config set repo-backend worktree.`;
}

export function repoBackendWarning(backend: RepoBackend): { warning?: string } {
  return backend === 'dangerously-cursor-source' ? { warning: sourceBackendDeprecation() } : {};
}

const repoBackendSchema = z.enum(['worktree', 'dangerously-cursor-source']);
const checkoutWorkersSchema = z.number().int().min(1).max(MAX_CHECKOUT_WORKERS);

const CONFIG_SCHEMA_VERSION = 2;
const configSchema = z
  .object({
    schema_version: z.literal(CONFIG_SCHEMA_VERSION),
    workspace: z
      .object({
        repo_backend: repoBackendSchema,
        checkout_workers: checkoutWorkersSchema.optional()
      })
      .strict()
  })
  .strict();

export function defaultConfig(): RootConfig {
  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    workspace: {
      repo_backend: DEFAULT_REPO_BACKEND
    }
  };
}

// What a reader of config.yaml says about a file it cannot use: the same hint for a syntax error and a schema error.
function configFile(root: string): YamlFile {
  return {
    label: 'Agent task config',
    schemaVersion: CONFIG_SCHEMA_VERSION,
    hint: `Fix <agent-root>/${rootPaths(root).storage.configDirName}/config.yaml (details.line and details.column, or details.issues, say where), or run \`${cliName()} init --repo-backend worktree --json\`, which replaces a config that does not parse or validate.`
  };
}

export function parseRepoBackend(value: unknown): RepoBackend {
  if (value === 'worktree' || value === 'dangerously-cursor-source') {
    return value;
  }
  throw validationError('Invalid repo backend value.', 'Use worktree, or the deprecated dangerously-cursor-source.', {
    repo_backend: value
  });
}

// `config set checkout-workers`: a whole number from 1 to MAX_CHECKOUT_WORKERS,
// or `auto`, which returns null and removes the setting so the default applies.
export function parseCheckoutWorkers(value: unknown): number | null {
  if (value === 'auto') {
    return null;
  }
  const workers = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : Number.NaN;
  if (!checkoutWorkersSchema.safeParse(workers).success) {
    throw validationError(
      'Invalid checkout workers value.',
      `Use a whole number from 1 to ${MAX_CHECKOUT_WORKERS} (1 turns parallel checkout off), or auto for min(${DEFAULT_CHECKOUT_WORKERS_CAP}, CPU cores).`,
      { checkout_workers: value }
    );
  }
  return workers;
}

export function defaultCheckoutWorkers(): number {
  return Math.max(1, Math.min(DEFAULT_CHECKOUT_WORKERS_CAP, os.availableParallelism()));
}

export function effectiveCheckoutWorkers(config: RootConfig): number {
  return config.workspace.checkout_workers ?? defaultCheckoutWorkers();
}

export async function readConfig(root: string): Promise<RootConfig> {
  return readValidatedYaml(rootPaths(root).config, configSchema, defaultConfig(), configFile(root));
}

// The Git parallel checkout worker count for task worktrees under this root.
export async function readCheckoutWorkers(root: string): Promise<number> {
  return effectiveCheckoutWorkers(await readConfig(root));
}

export async function writeConfig(root: string, config: RootConfig): Promise<void> {
  const paths = rootPaths(root);
  await ensureDir(paths.configDir);
  await writeFileContent(paths.config, configSchema, config, configFile(root));
}

// An explicit backend replaces an unreadable config but keeps the other
// settings, such as checkout_workers, of a valid one. Nothing is wrong with one
// that a newer version wrote, and to replace it would lose what it says.
async function configWithBackend(root: string, backend: RepoBackend): Promise<RootConfig> {
  const repoBackend = parseRepoBackend(backend);
  const current = await readConfig(root).catch((error: CliError) => {
    if (error.details?.subcode === SUBCODES.unsupportedFileVersion) {
      throw error;
    }
    return defaultConfig();
  });
  return { ...current, workspace: { ...current.workspace, repo_backend: repoBackend } };
}

function withConfigLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  return withRootFileLock(root, 'config.lock', 'config', 'the config', work);
}

// Writes only when the file is missing or a backend was passed, so a re-run of `init` cannot overwrite a
// concurrent `config set`; an existing file is validated but not rewritten.
export async function ensureConfig(root: string, backend?: RepoBackend): Promise<RootConfig> {
  return withConfigLock(root, async () => {
    const config = backend ? await configWithBackend(root, backend) : await readConfig(root);
    // Written as two statements, not `backend || !(await exists(...))`: v8 coverage instrumentation
    // miscounts a branch whose condition awaits inside a logical OR's short-circuited right side.
    const configFileExists = await exists(rootPaths(root).config);
    if (backend || !configFileExists) {
      await writeConfig(root, config);
    }
    return config;
  });
}

export interface ConfigResult {
  configPath: string;
  config: RootConfig;
  warning?: string;
}

function configResult(root: string, config: RootConfig): ConfigResult {
  return { configPath: rootPaths(root).config, config, ...repoBackendWarning(config.workspace.repo_backend) };
}

export async function setRepoBackend(root: string, backend: RepoBackend): Promise<ConfigResult> {
  return withConfigLock(root, async () => {
    const config = await readConfig(root);
    config.workspace.repo_backend = parseRepoBackend(backend);
    await writeConfig(root, config);
    return configResult(root, config);
  });
}

// A null count removes the setting; it is never written as a null value.
export async function setCheckoutWorkers(root: string, workers: number | null): Promise<ConfigResult> {
  return withConfigLock(root, async () => {
    const config = await readConfig(root);
    if (workers === null) {
      delete config.workspace.checkout_workers;
    } else {
      config.workspace.checkout_workers = workers;
    }
    await writeConfig(root, config);
    return configResult(root, config);
  });
}

export async function showConfig(root: string): Promise<ConfigResult> {
  return configResult(root, await readConfig(root));
}
