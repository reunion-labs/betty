import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { SUBCODES, subcodeDetails } from './error-subcodes.js';
import { blockingError, configError, validationError, type CliError } from './errors.js';
import { acquireDirLock, ensureDir, exists, isWritableDirectory, readValidatedYaml, schemaIssues, writeFileContent, type YamlFile, type LockOwner } from './fsutil.js';
import { guardKeys } from './guarded-keys.js';
import { checkSchema } from './schema-check.js';
import { rootPaths } from './paths.js';
import { mirrorPath } from './cache.js';
import { readPoolConfig, type PoolRepoConfig } from './pool-config.js';
import { git } from './shell.js';
import type { RepoRegistry, RepoRegistryEntry, RepoSourcePreference, ResolvedRepoSource } from './types.js';
import { cliName } from './distribution.js';

const repoRegistryEntrySchema = z
  .object({
    git_url: z.string().min(1).optional(),
    local_path: z.string().min(1).optional(),
    source_preference: z.enum(['local-first', 'git-url-first']),
    base_ref: z.string().min(1).optional(),
    read_only: z.boolean(),
    hooks: z.boolean().optional()
  })
  .strict()
  .refine((entry) => Boolean(entry.local_path || entry.git_url), {
    message: 'Repo registry entry must define local_path, git_url, or both.'
  });

// The version may be left out and is 1 then. This CLI never writes it, because versions up to 0.4.0 refuse a registry that
// has it; what is in the file already stays. Only a version 2 would have to be written.
const REGISTRY_SCHEMA_VERSION = 1;
const repoRegistrySchema = guardKeys(z
  .object({
    schema_version: z.literal(REGISTRY_SCHEMA_VERSION).optional(),
    repos: z.record(z.string(), repoRegistryEntrySchema)
  })
  .strict()
  .transform(({ repos }) => ({ repos })), [{ path: ['repos', '*'], key: 'hooks' }]);

// What a reader of repos.yaml says about a file it cannot use: the same hint for a syntax error and a schema error.
function registryFile(root: string): YamlFile {
  return {
    label: 'Repo registry',
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    hint: `Fix <agent-root>/${rootPaths(root).storage.configDirName}/repos.yaml (details.line and details.column, or details.issues, say where), or move it away and register the repos again with \`${cliName()} repo scan <dir> --write --json\` or \`${cliName()} repo add <name> --local-path <path> --json\`.`
  };
}

export async function readRegistry(root: string): Promise<RepoRegistry> {
  return readValidatedYaml(rootPaths(root).registry, repoRegistrySchema, { repos: {} }, registryFile(root));
}

// Replaces the file atomically but does not lock: a caller that reads the registry first and writes it back changes it
// with `updateRegistry`, or another process's change in between is lost.
export async function writeRegistry(root: string, registry: RepoRegistry): Promise<void> {
  await ensureDir(rootPaths(root).configDir);
  await writeFileContent(rootPaths(root).registry, repoRegistrySchema, registry, registryFile(root));
}

const REGISTRY_LOCK_TIMEOUT_MS = 10_000;
// Processes that register repos at the same time poll quickly (each holds the lock for a few milliseconds), and give a
// lock directory that has no owner file yet a moment to get one before they call it abandoned.
const REGISTRY_LOCK_POLL_MS = 25;
const REGISTRY_LOCK_OWNERLESS_GRACE_MS = 2_000;
// The registry lock is held for the few milliseconds of a read-modify-write, so a holder that is still there after this
// long is a crashed one whose pid was reused.
const REGISTRY_LOCK_STALE_TTL_MS = 30_000;

/**
 * The timeout of a root file lock. Another try may get the lock whatever its state is: a live holder ends within
 * milliseconds, and each try reclaims a lock whose process is gone, that has no owner file or that is too old. The one
 * exception is a config directory that this user cannot write, where a lock can neither be reclaimed nor taken.
 * Exported for its tests: a wait does not end on a lock that it can reclaim.
 */
export function rootFileLockTimeoutError(lockDir: string, owner: LockOwner | null, what: string, files: string): CliError {
  const directory = path.dirname(lockDir);
  const retryable = isWritableDirectory(directory);
  return blockingError(
    `Timed out waiting for the ${what} lock: ${lockDir}`,
    retryable
      ? `Another ${cliName()} command is changing ${files} (the holder is in details.owner). Retry in a moment; a lock whose process is gone, or that is older than 30 seconds, is reclaimed by the next command.`
      : `This user cannot write ${directory}, so the lock can neither be reclaimed nor taken. Make the directory writable, then run the command again.`,
    { lockDir, owner, ...subcodeDetails(SUBCODES.lockHeld, retryable) }
  );
}

/**
 * Runs `work` while holding `<config dir>/<lockName>`, the lock of every read-modify-write of one root file. All root
 * files use the registry lock's timing; `what` and `files` only word the timeout error.
 */
export async function withRootFileLock<T>(
  root: string,
  lockName: string,
  what: string,
  files: string,
  work: () => Promise<T>
): Promise<T> {
  const release = await acquireDirLock(path.join(rootPaths(root).configDir, lockName), {
    timeoutMs: REGISTRY_LOCK_TIMEOUT_MS,
    pollMs: REGISTRY_LOCK_POLL_MS,
    ownerlessGraceMs: REGISTRY_LOCK_OWNERLESS_GRACE_MS,
    staleTtlMs: REGISTRY_LOCK_STALE_TTL_MS,
    timeoutError: (lockDir, owner) => rootFileLockTimeoutError(lockDir, owner, what, files)
  });
  try {
    return await work();
  } finally {
    await release();
  }
}

/** Runs `work` while holding `<config dir>/repos.lock`, the lock of every read-modify-write of the registry. */
export async function withRegistryLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  return withRootFileLock(root, 'repos.lock', 'repo registry', 'the registry', work);
}

/**
 * Reads the registry, lets `update` change it, and writes the result back, all under the registry lock, so concurrent
 * updates in several processes all land. `update` returns the registry to write, or nothing to leave the file alone.
 */
export async function updateRegistry(root: string, update: (registry: RepoRegistry) => RepoRegistry | void): Promise<void> {
  await withRegistryLock(root, async () => {
    const updated = update(await readRegistry(root));
    if (updated) {
      await writeRegistry(root, updated);
    }
  });
}

export function requireRepo(registry: RepoRegistry, name: string): RepoRegistryEntry {
  const entry = registry.repos[name];
  if (!entry) {
    // The usual cause is a misspelt name, so the error lists the names it could have been.
    throw configError(
      `Repo "${name}" is not registered`,
      `Check the repo name: details.registered lists the registered repos. To register a new one, run \`${cliName()} repo scan <dir> --write\`.`,
      { repo: name, registered: Object.keys(registry.repos).sort() }
    );
  }
  return validateRepoEntry(name, entry);
}

/** What `repo ls` and `repo show` say about one registered repo; the registry's own field names, with the defaults filled in. */
export interface RepoSummary {
  repo: string;
  git_url: string | null;
  local_path: string | null;
  source_preference: RepoSourcePreference;
  base_ref: string | null;
  read_only: boolean;
  /** false when the entry has `hooks: false`. */
  hooks: boolean;
  /** Whether the repo's mirror exists under `cache/mirrors`. */
  mirror: boolean;
  /** Whether the repo has a worktree pool (a `depth` above 0 in the pool config). */
  pool: boolean;
}

export interface RepoDetail extends RepoSummary {
  mirror_path: string;
  /** The repo's entry in the pool config as written, or null when it has none. */
  pool_config: PoolRepoConfig | null;
}

async function summarizeRepo(
  root: string,
  name: string,
  entry: RepoRegistryEntry,
  poolConfig: PoolRepoConfig | undefined
): Promise<RepoDetail> {
  const mirror = mirrorPath(root, name);
  return {
    repo: name,
    git_url: entry.git_url ?? null,
    local_path: entry.local_path ?? null,
    source_preference: entry.source_preference,
    base_ref: entry.base_ref ?? null,
    read_only: entry.read_only,
    hooks: entry.hooks !== false,
    mirror: await exists(mirror),
    pool: (poolConfig?.depth ?? 0) > 0,
    mirror_path: mirror,
    pool_config: poolConfig ?? null
  };
}

/** The registered repos by name, for `repo ls`. Read-only: it changes no file, takes no lock and runs no Git. */
export async function listRepos(root: string): Promise<RepoSummary[]> {
  const registry = await readRegistry(root);
  const pool = await readPoolConfig(root);
  const names = Object.keys(registry.repos).sort();
  const details = await Promise.all(names.map((name) => summarizeRepo(root, name, registry.repos[name], pool.repos[name])));
  return details.map(({ mirror_path: _mirrorPath, pool_config: _poolConfig, ...summary }) => summary);
}

/** One registered repo, for `repo show`; an unregistered name is the usual error with `details.registered`. */
export async function showRepo(root: string, name: string): Promise<RepoDetail> {
  const entry = requireRepo(await readRegistry(root), name);
  return summarizeRepo(root, name, entry, (await readPoolConfig(root)).repos[name]);
}

function detectBaseRef(repoPath: string): string {
  const originHead = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repoPath, true);
  if (originHead.status === 0 && originHead.stdout.trim().startsWith('origin/')) {
    return originHead.stdout.trim().replace(/^origin\//, '');
  }
  const branch = git(['branch', '--show-current'], repoPath, true);
  if (branch.status === 0 && branch.stdout.trim()) {
    return branch.stdout.trim();
  }
  return 'main';
}

function detectGitUrl(repoPath: string): string | undefined {
  const remote = git(['remote', 'get-url', 'origin'], repoPath, true);
  return remote.status === 0 && remote.stdout.trim() ? remote.stdout.trim() : undefined;
}

function validateRepoEntry(name: string, entry: RepoRegistryEntry): RepoRegistryEntry {
  const result = checkSchema(repoRegistryEntrySchema, entry);
  if (!result.success) {
    throw configError('Repo registry entry schema validation failed.', undefined, {
      repo: name,
      issues: schemaIssues(result.issues)
    });
  }
  return result.data;
}

async function isGitWorktree(repoPath: string | undefined): Promise<boolean> {
  return Boolean(repoPath) && (await exists(path.join(repoPath as string, '.git')));
}

export async function resolveRepoSource(name: string, entry: RepoRegistryEntry): Promise<ResolvedRepoSource> {
  const validated = validateRepoEntry(name, entry);
  const preference = validated.source_preference;
  const gitUrl = validated.git_url || null;
  const localPath = validated.local_path ? path.resolve(validated.local_path) : null;
  const canonical = (gitUrl || localPath) as string;
  const resolved = await pickRepoSource({ canonical, preference, git_url: gitUrl, local_path: localPath });
  if (resolved) {
    return resolved;
  }
  throw configError('Repo local_path is not an available Git worktree and no git_url fallback is configured.', undefined, {
    repo: name,
    local_path: localPath,
    git_url: gitUrl,
    source_preference: preference
  });
}

/**
 * The source that the recorded fields of `source` resolve to now, by the rule of resolveRepoSource: a task made while
 * the local clone was there gets the git_url once the clone is gone, and the local clone again once it is back. A
 * source neither of whose fields is available is returned as it is; the clone or fetch then reports it.
 */
export async function currentRepoSource(source: ResolvedRepoSource): Promise<ResolvedRepoSource> {
  return (await pickRepoSource(source)) ?? source;
}

// The local clone while `<local_path>/.git` exists, and the git_url, in the order of the preference; null when neither
// is there.
async function pickRepoSource(fields: Pick<ResolvedRepoSource, 'canonical' | 'preference' | 'git_url' | 'local_path'>): Promise<ResolvedRepoSource | null> {
  const { canonical, preference, git_url: gitUrl, local_path: localPath } = fields;
  const useLocal = async (): Promise<ResolvedRepoSource | null> =>
    localPath !== null && (await isGitWorktree(localPath))
      ? { canonical, value: localPath, type: 'local_path', preference, git_url: gitUrl, local_path: localPath }
      : null;
  const useGitUrl = (): ResolvedRepoSource | null =>
    gitUrl !== null ? { canonical, value: gitUrl, type: 'git_url', preference, git_url: gitUrl, local_path: localPath } : null;
  return preference === 'git-url-first' ? (useGitUrl() ?? (await useLocal())) : ((await useLocal()) ?? useGitUrl());
}

export async function addRepo(
  root: string,
  name: string,
  options: {
    gitUrl?: string;
    localPath?: string;
    sourcePreference?: RepoSourcePreference;
    baseRef?: string;
    readOnly?: boolean;
    hooks?: boolean;
    /** Register only a name that is not registered yet; the same registration again changes nothing. */
    ifAbsent?: boolean;
  }
): Promise<{ repo: string; entry: RepoRegistryEntry; action?: 'added' | 'unchanged' }> {
  if (!options.localPath && !options.gitUrl) {
    throw validationError('Repo add requires --local-path, --git-url, or both.');
  }
  if (options.sourcePreference && !['local-first', 'git-url-first'].includes(options.sourcePreference)) {
    throw validationError('Invalid --source-preference value.', 'Use local-first or git-url-first.', {
      source_preference: options.sourcePreference
    });
  }
  const localPath = options.localPath ? path.resolve(options.localPath) : undefined;
  const localIsWorktree = await isGitWorktree(localPath);
  if (localPath && !localIsWorktree && !options.gitUrl) {
    throw validationError('Repo local_path is not an available Git worktree.', 'Provide a valid local path or pass --git-url.', {
      repo: name,
      local_path: localPath
    });
  }
  const entry: RepoRegistryEntry = {
    ...(options.gitUrl ? { git_url: options.gitUrl } : {}),
    ...(localPath ? { local_path: localPath } : {}),
    source_preference: options.sourcePreference ?? 'local-first',
    ...(options.baseRef ? { base_ref: options.baseRef } : {}),
    read_only: options.readOnly ?? false,
    ...(options.hooks === false ? { hooks: false } : {})
  };
  if (localIsWorktree) {
    entry.base_ref = entry.base_ref || detectBaseRef(localPath as string);
    entry.git_url = entry.git_url || detectGitUrl(localPath as string);
  }
  const validated = validateRepoEntry(name, entry);
  let result: { repo: string; entry: RepoRegistryEntry; action?: 'added' | 'unchanged' } = { repo: name, entry: validated };
  await updateRegistry(root, (registry) => {
    const existing = registry.repos[name];
    if (options.ifAbsent && existing) {
      assertSameRegistration(name, existing, validated, {
        base_ref: options.baseRef,
        source_preference: options.sourcePreference,
        local_path: localPath
      });
      result = { repo: name, entry: existing, action: 'unchanged' };
      return undefined;
    }
    registry.repos[name] = validated;
    if (options.ifAbsent) {
      result = { repo: name, entry: validated, action: 'added' };
    }
    return registry;
  });
  return result;
}

// `repo add --if-absent` accepts an entry that is already there only when it says what the request says: the same
// remote (the `git_url` strings are compared as written: an https and an ssh spelling of one repository differ), the
// same read-only and hooks settings, and every setting the caller gave explicitly (--base-ref, --source-preference,
// --local-path). Settings the caller left out are not compared: the defaults a request would get do not count.
function assertSameRegistration(name: string, existing: RepoRegistryEntry, requested: RepoRegistryEntry, explicit: Partial<RepoRegistryEntry>): void {
  if (existing.git_url !== requested.git_url) {
    throw validationError(
      `Repo "${name}" is already registered with a different git_url.`,
      `Register the repo under another name, or change the registered entry with \`${cliName()} repo add ${name} ...\` without --if-absent.`,
      { repo: name, registered_git_url: existing.git_url ?? null, requested_git_url: requested.git_url ?? null }
    );
  }
  const differences: Record<string, { registered: unknown; requested: unknown }> = {};
  if (existing.read_only !== requested.read_only) {
    differences.read_only = { registered: existing.read_only, requested: requested.read_only };
  }
  if ((existing.hooks === false) !== (requested.hooks === false)) {
    differences.hooks_disabled = { registered: existing.hooks === false, requested: requested.hooks === false };
  }
  for (const field of ['base_ref', 'source_preference', 'local_path'] as const) {
    if (explicit[field] !== undefined && explicit[field] !== existing[field]) {
      differences[field] = { registered: existing[field] ?? null, requested: explicit[field] };
    }
  }
  if (Object.keys(differences).length > 0) {
    throw validationError(
      `Repo "${name}" is already registered with different settings.`,
      `Change them with \`${cliName()} repo add ${name} ...\` without --if-absent, or pass the registered settings.`,
      { repo: name, git_url: existing.git_url ?? null, differences }
    );
  }
}

/** What `repo scan --write` and `init --repo-dir` did with one repo: registered it, changed its entry, or found it as it was. */
export type ScanAction = 'added' | 'updated' | 'unchanged';

export interface ScanOptions {
  /** Overwrite a registered entry with what the scan detects, as the scan did before it kept the user's settings. */
  replace?: boolean;
}

export async function scanRepos(
  root: string,
  dir: string,
  write: boolean,
  options: ScanOptions = {}
): Promise<{ scanned: Record<string, RepoRegistryEntry>; registry?: RepoRegistry; actions?: Record<string, ScanAction> }> {
  if (options.replace && !write) {
    throw validationError('--replace needs --write.', `Add --write to overwrite the registered entries with the scan, or drop --replace to preview: \`${cliName()} repo scan <dir> --json\`.`);
  }
  const absolute = path.resolve(dir);
  if (!(await exists(absolute))) {
    throw validationError(`Scan directory does not exist: ${absolute}`);
  }
  const scanned: Record<string, RepoRegistryEntry> = {};
  for (const entry of await fs.readdir(absolute, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const repoPath = path.join(absolute, entry.name);
    if (!(await exists(path.join(repoPath, '.git')))) {
      continue;
    }
    const scannedEntry: RepoRegistryEntry = {
      local_path: repoPath,
      base_ref: detectBaseRef(repoPath),
      source_preference: 'local-first',
      read_only: false
    };
    const gitUrl = detectGitUrl(repoPath);
    if (gitUrl) {
      scannedEntry.git_url = gitUrl;
    }
    scanned[entry.name] = scannedEntry;
  }
  if (!write) {
    return { scanned };
  }
  const merged = await registerScannedRepos(root, scanned, options);
  return { scanned, registry: merged.registry, actions: merged.actions };
}

export interface ScanMerge {
  registry: RepoRegistry;
  actions: Record<string, ScanAction>;
}

const ENTRY_FIELDS = ['git_url', 'local_path', 'base_ref', 'source_preference', 'read_only'] as const;

// The entries of one repo are the same when these fields are; a scan never changes `hooks`.
function sameEntry(left: RepoRegistryEntry, right: RepoRegistryEntry): boolean {
  return ENTRY_FIELDS.every((field) => left[field] === right[field]);
}

// What a scan can detect is where the clone is and what its origin says. Whether a repo is read-only, which source it
// prefers, which base it follows and where its authoritative remote is are the user's choices, and detection cannot tell
// them from its own guesses (the current branch stands in for a missing origin/HEAD): a registered entry keeps them, takes
// the clone's current path, and takes the clone's origin only when it had no git_url (a clone without origin never drops
// one). `replace` writes the detection instead; both keep a registry entry's `hooks: false`, which scanning cannot detect.
function scannedEntry(existing: RepoRegistryEntry | undefined, detected: RepoRegistryEntry, replace: boolean | undefined): RepoRegistryEntry {
  if (!existing) {
    return detected;
  }
  if (replace) {
    return existing.hooks === false ? { ...detected, hooks: false } : detected;
  }
  return { ...existing, local_path: detected.local_path, ...(!existing.git_url && detected.git_url ? { git_url: detected.git_url } : {}) };
}

// Merges the repos a scan found into the registry; `actions` says per repo what became of it.
function mergeScannedRepos(registry: RepoRegistry, scanned: Record<string, RepoRegistryEntry>, options: ScanOptions = {}): ScanMerge {
  const repos = { ...registry.repos };
  const actions: Record<string, ScanAction> = {};
  for (const [name, detected] of Object.entries(scanned)) {
    const existing = registry.repos[name];
    const entry = scannedEntry(existing, detected, options.replace);
    actions[name] = !existing ? 'added' : sameEntry(existing, entry) ? 'unchanged' : 'updated';
    repos[name] = entry;
  }
  return { registry: { ...registry, repos }, actions };
}

/** Merges the repos of a scan into the registry file under the registry lock. A scan that finds every repo as registered leaves an existing file as it is. */
export async function registerScannedRepos(root: string, scanned: Record<string, RepoRegistryEntry>, options: ScanOptions = {}): Promise<ScanMerge> {
  let merged!: ScanMerge;
  // A scan that finds nothing still creates a missing repos.yaml, as it always did.
  const present = await exists(rootPaths(root).registry);
  await updateRegistry(root, (current) => {
    merged = mergeScannedRepos(current, scanned, options);
    return present && Object.values(merged.actions).every((action) => action === 'unchanged') ? undefined : merged.registry;
  });
  return merged;
}
