import path from 'node:path';
import { lstatSync } from 'node:fs';
import fs from 'node:fs/promises';
import YAML, { isScalar } from 'yaml';
import { z } from 'zod';
import { checkoutProviders } from './checkout-providers.js';
import { configError } from './errors.js';
import { atomicWrite, exists, parseSchema, readYaml, writeFileContent, type YamlFile } from './fsutil.js';
import { materializationType, sourceMaterializationPath } from './materialization.js';
import type { CheckoutProvider } from './plugin-api.js';
import { isSafeRepoPathSegment } from './repo-layout.js';
import { checkFileContent, contentAt, dynamicSchema } from './schema-check.js';
import type { Manifest, ManifestRepo } from './types.js';

export const manifestRelativePath = path.join('context', 'manifest.yaml');

const fullCheckoutRuntimeSchema = z.object({ type: z.literal('full') }).passthrough();

const sourceBranchStatusSchema = z
  .object({
    status: z.enum(['switched', 'skipped']),
    reason: z.string().nullable(),
    message: z.string().min(1),
    current_branch: z.string().nullable(),
    task_branch: z.string().min(1),
    base_ref: z.string().min(1),
    base_ref_resolved_sha: z.string().nullable(),
    dirty: z.array(z.string())
  })
  .strict();

const materializationRuntimeSchema = {
  worktree: z.object({ type: z.literal('worktree') }).passthrough(),
  source: z
    .object({
      type: z.literal('dangerously-cursor-source'),
      cursor_only: z.literal(true),
      source_path: z.string().min(1),
      branch_status: sourceBranchStatusSchema.optional()
    })
    .passthrough()
};

const businessesRuntimeSchema = z.array(z.string().min(1)).optional();

let runtimeSchemaMemo: { providers: CheckoutProvider[]; schema: z.ZodTypeAny } | undefined;

// The arms depend on the checkout providers loaded now, so the union is rebuilt
// whenever they change: checkoutProviders() returns a new array on each call,
// but the same frozen guarded providers while the plugin registry is the same.
function manifestRuntimeSchema(): z.ZodTypeAny {
  const providers = checkoutProviders();
  const memo = runtimeSchemaMemo;
  if (memo && memo.providers.length === providers.length && memo.providers.every((provider, index) => provider === providers[index])) {
    return memo.schema;
  }
  runtimeSchemaMemo = { providers, schema: buildManifestRuntimeSchema(providers) };
  return runtimeSchemaMemo.schema;
}

// A type no loaded plugin provides still parses (generic arm), so status, ls and
// end work on tasks whose provider is missing; commands that need the provider refuse it.
function buildManifestRuntimeSchema(providers: CheckoutProvider[]): z.ZodTypeAny {
  const types = new Set(['full', ...providers.map((provider) => provider.type)]);
  return z.union([
    z
      .object({
        checkout: fullCheckoutRuntimeSchema,
        materialization: materializationRuntimeSchema.worktree,
        businesses: businessesRuntimeSchema
      })
      .passthrough(),
    z
      .object({
        checkout: fullCheckoutRuntimeSchema,
        materialization: materializationRuntimeSchema.source,
        businesses: businessesRuntimeSchema
      })
      .passthrough(),
    ...providers.map((provider) =>
      z
        .object({
          checkout: z.object({ type: z.literal(provider.type) }).passthrough(),
          materialization: z.object({ type: z.literal(provider.type) }).passthrough(),
          [provider.runtimeKey]: provider.runtimeSchema,
          businesses: businessesRuntimeSchema
        })
        .passthrough()
    ),
    z
      .object({
        checkout: z.object({ type: z.string().min(1).refine((type) => !types.has(type)) }).passthrough(),
        materialization: z.object({ type: z.string().min(1) }).passthrough(),
        businesses: businessesRuntimeSchema
      })
      .passthrough()
  ]);
}

export const manifestRepoSchema = z.object({
  source: z
    .object({
      canonical: z.string().min(1),
      value: z.string().min(1),
      type: z.enum(['local_path', 'git_url']),
      preference: z.enum(['local-first', 'git-url-first']),
      git_url: z.string().nullable(),
      local_path: z.string().nullable()
    })
    .strict(),
  cache: z.string().min(1),
  path: z.string().min(1),
  base_ref: z.string().min(1),
  base_ref_resolved_sha: z.string().nullable(),
  task_branch: z.string().min(1),
  read_only: z.boolean(),
  runtime: dynamicSchema(manifestRuntimeSchema) as z.ZodType<Record<string, unknown>>,
  fetch: z
    .object({
      last_at: z.string().nullable(),
      last_status: z.string()
    })
    .strict(),
}).strict();

const manifestTaskSchema = z
  .object({
    id: z.string().min(1),
    slug: z.string().min(1),
    workspace_name: z.string().min(1).nullable(),
    created_at: z.string().min(1),
    // Absent on pre-feature manifests; treated as "no snapshot" by readers.
    personal_prompt: z.string().nullable().optional(),
    // Absent on a task without any: see the type.
    instructions: z.string().nullable().optional(),
    parent_id: z.string().min(1).optional()
  })
  .strict();

const MANIFEST_SCHEMA_VERSION = 3;
export const manifestSchema = z.object({
  schema_version: z.literal(MANIFEST_SCHEMA_VERSION),
  task: manifestTaskSchema,
  defaults: z
    .object({
      freshness_window_seconds: z.number().int().nonnegative()
    })
    .strict(),
  repos: z.record(z.string(), manifestRepoSchema)
}).strict();

function assertSafeRepoPath(repoName: string, repoPath: string, filePath: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(repoName) || repoName === '.' || repoName === '..') {
    throw configError('Manifest repo name contains unsafe path characters.', undefined, {
      filePath,
      repo: repoName
    });
  }
  const segments = repoPath.split('/');
  const unsafe =
    path.isAbsolute(repoPath) ||
    /^[A-Za-z]:[\\/]/.test(repoPath) ||
    repoPath.includes('\\') ||
    segments.length < 2 ||
    segments[0] !== 'repos' ||
    segments.slice(1).some((segment) => !isSafeRepoPathSegment(segment));
  if (unsafe) {
    throw configError('Manifest repo path is outside the allowed task repo root.', undefined, {
      filePath,
      repo: repoName,
      path: repoPath,
      expected: 'repos/<safe-git-path-segments>'
    });
  }
}

function assertNonOverlappingRepoPaths(repos: Manifest['repos'], filePath: string): void {
  const paths = Object.entries(repos).map(([repo, value]) => ({ repo, path: value.path }));
  for (let index = 0; index < paths.length; index += 1) {
    for (let otherIndex = index + 1; otherIndex < paths.length; otherIndex += 1) {
      const left = paths[index];
      const right = paths[otherIndex];
      if (
        left.path === right.path ||
        left.path.startsWith(`${right.path}/`) ||
        right.path.startsWith(`${left.path}/`)
      ) {
        throw configError('Manifest repo paths overlap.', undefined, {
          filePath,
          repos: [left.repo, right.repo],
          paths: [left.path, right.path]
        });
      }
    }
  }
}

const MANIFEST_LABEL = 'Manifest';

// The manifest is the source of truth of a task: the hint asks for the smallest repair.
const MANIFEST_FILE: YamlFile = {
  label: MANIFEST_LABEL,
  schemaVersion: MANIFEST_SCHEMA_VERSION,
  hint: 'Fix context/manifest.yaml of the task (details.line and details.column, or details.issues, say where) and change nothing else in it; it is the source of truth of the task.'
};

function validateManifest(value: unknown, filePath: string, file: YamlFile = { label: MANIFEST_LABEL }): Manifest {
  const data = parseSchema(manifestSchema, value, filePath, file);
  for (const [repoName, repo] of Object.entries(data.repos)) {
    assertSafeRepoPath(repoName, repo.path, filePath);
  }
  assertNonOverlappingRepoPaths(data.repos, filePath);
  return data;
}

export async function readManifest(taskRoot: string): Promise<Manifest> {
  const filePath = path.join(taskRoot, manifestRelativePath);
  if (!(await exists(filePath))) {
    throw configError(`Manifest not found: ${filePath}`);
  }
  return validateManifest(await readYaml<unknown>(filePath, null, MANIFEST_FILE), filePath, MANIFEST_FILE);
}

const manifestHeaderSchema = z.object({ schema_version: z.literal(MANIFEST_SCHEMA_VERSION), task: manifestTaskSchema });

// The task block of a manifest, read from the text before its first top-level
// `defaults:` or `repos:` key: writeManifest emits schema_version and task
// first, and a key at column 0 ends every block value before it. Null when that
// text gives no valid task block (keys reordered, YAML that only parses whole,
// a malformed file): the caller then knows nothing and must read in full.
// A line starts only at the beginning of the text or after LF (CRLF included).
// The yaml package the core parses with breaks no line at a lone CR, U+2028 or
// U+2029 (unlike the YAML 1.2 specification, which breaks at a lone CR), and
// writeManifest leaves the last two raw inside a prompt, so the multiline `^`
// of a RegExp, which matches after each of them, would cut inside the task
// block. LF ends a line for every YAML parser, so with a parser that also broke
// at those characters the cut could only fall later than its own line break,
// and the text before the cut would still hold the whole task block.
export function parseManifestHeader(text: string): Manifest['task'] | null {
  const cut = text.search(/(?:^|(?<=\n))(?:defaults|repos):/);
  if (cut < 0) {
    return null;
  }
  let value: unknown;
  try {
    // Errors still throw; warnings are left to the full read, which prints them once as before.
    value = YAML.parse(text.slice(0, cut), { logLevel: 'error' });
  } catch {
    return null;
  }
  const parsed = checkFileContent(manifestHeaderSchema, value);
  return parsed.success ? parsed.data.task : null;
}

async function readManifestHeader(taskRoot: string): Promise<Manifest['task'] | null> {
  let text: string;
  try {
    text = await fs.readFile(path.join(taskRoot, manifestRelativePath), 'utf8');
  } catch {
    return null;
  }
  return parseManifestHeader(text);
}

// readManifest for a scan that wants only the tasks whose task block passes
// `accept`: null when the manifest cannot pass. The header is a pre-filter, not
// a verdict: a valid manifest has the same task block in its header, so only a
// header that reads and fails `accept` skips the full read. Every other
// manifest, including one whose header cannot be read, gets readManifest and
// throws when malformed exactly as before, so each scan keeps its own policy.
export async function readManifestIf(taskRoot: string, accept: (task: Manifest['task']) => boolean): Promise<Manifest | null> {
  const header = await readManifestHeader(taskRoot);
  if (header && !accept(header)) {
    return null;
  }
  const manifest = await readManifest(taskRoot);
  return accept(manifest.task) ? manifest : null;
}

// The top-level keys of a manifest, where the `task` block begins or ends.
const TOP_LEVEL_LINE = /^(?:schema_version|task|defaults|repos):/;

/**
 * Whether the text of a manifest gives `parentId` as `task.parent_id`, also when readManifest refuses it. As long as it
 * is YAML, only that value counts. It is compared as it is written, because an id of digits without quotes is a number
 * to YAML. In a text that is no YAML, what the parser makes of it counts, and also a line `parent_id: <id>` in the
 * `task` block with the indentation of its first line: the lines of a prompt, which can say the same, are indented more.
 */
export function statesParent(text: string, parentId: string): boolean {
  const document = YAML.parseDocument(text);
  const value = document.getIn(['task', 'parent_id'], true);
  if (isScalar(value) && value.source === parentId) {
    return true;
  }
  if (document.errors.length === 0) {
    return false;
  }
  let inTask = false;
  let indentation: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (TOP_LEVEL_LINE.test(line)) {
      inTask = line.startsWith('task:');
      indentation = null;
      continue;
    }
    const [, indent, rest] = /^([ \t]*)(.*)$/s.exec(line)!;
    if (!inTask || indent === '' || rest === '' || rest!.startsWith('#')) {
      continue;
    }
    indentation ??= indent!;
    // A quote that is not closed can be what is wrong with the text.
    const stated = /^["']?parent_id["']?\s*:\s+["']?([^\s"'#]+)["']?\s*(?:#.*)?$/.exec(rest!);
    if (indent === indentation && stated?.[1] === parentId) {
      return true;
    }
  }
  return false;
}

// The entries that come back from a restore point with keys that this version does not know, as they were in the manifest.
const returningEntries = new WeakMap<Manifest, Map<string, string>>();

/** The next time that this manifest is written with the repo, its entry gets the unknown keys of `entry`, a YAML text. */
export function returnRepoEntry(manifest: Manifest, repoName: string, entry: string): void {
  returningEntries.set(manifest, (returningEntries.get(manifest) ?? new Map<string, string>()).set(repoName, entry));
}

/** The entry of a repo as it is in the manifest file, as a YAML text, or null when this version knows all that is in it. */
export async function repoEntryWithUnknownKeys(taskRoot: string, repoName: string): Promise<string | null> {
  const text = await fs.readFile(path.join(taskRoot, manifestRelativePath), 'utf8');
  const read = checkFileContent(manifestSchema, YAML.parse(text, { logLevel: 'error' }));
  return read.success && read.unknown.some(({ path: [top, name] }) => top === 'repos' && name === repoName)
    ? YAML.stringify(contentAt(YAML.parse(text, { intAsBigInt: true, logLevel: 'error' }), ['repos', repoName]), { lineWidth: 0 })
    : null;
}

export async function writeManifest(taskRoot: string, manifest: Manifest): Promise<void> {
  const filePath = path.join(taskRoot, manifestRelativePath);
  const returning = [...returningEntries.get(manifest) ?? []].filter(([repoName]) => manifest.repos[repoName] !== undefined);
  await writeFileContent(filePath, manifestSchema, validateManifest(manifest, filePath), MANIFEST_FILE,
    returning.map(([repoName, text]) => ({ path: ['repos', repoName], text })));
}

/**
 * Replaces the snapshot of the personal prompt, `''` with `null`, and nothing else. `prompt sync` does this to many tasks
 * in one go, so a manifest that somebody edited by hand, as `task.instructions` asks for, keeps its comments, quoting and
 * order of keys, which writeManifest would drop. Nothing is written before the returned function is called: by then the new
 * text is known to be a valid manifest.
 */
export async function preparePersonalPromptSnapshot(taskRoot: string, prompt: string): Promise<() => Promise<void>> {
  const filePath = path.join(taskRoot, manifestRelativePath);
  // A key that this version does not know can have a whole number that is too large for a number of JavaScript.
  const document = YAML.parseDocument(await fs.readFile(filePath, 'utf8'), { intAsBigInt: true });
  document.setIn(['task', 'personal_prompt'], document.createNode(prompt || null));
  const text = document.toString({ lineWidth: 0 });
  // The text keeps the keys that this version does not know, which are no reason to refuse it.
  const content: unknown = YAML.parse(text);
  const read = checkFileContent(manifestSchema, content);
  validateManifest(read.success ? read.known : content, filePath);
  return () => atomicWrite(filePath, text);
}

function assertValidRefComponent(value: string, label: string): void {
  const invalid =
    value.length === 0 ||
    !/^[A-Za-z0-9._\-]+$/.test(value) ||
    value === '.' ||
    value === '..' ||
    value.startsWith('-') ||
    value.startsWith('.') ||
    value.endsWith('.') ||
    value.endsWith('.lock');
  if (invalid) {
    throw configError(`Cannot construct a valid git branch from ${label}.`, 'Use slugs, repo names, and task ids made of [A-Za-z0-9._-] without leading "-" / "." or trailing "." / ".lock".', {
      [label]: value
    });
  }
}

// Every repo of a task gets the same branch. Each repo has its own mirror (or
// its own clone), so the name exists once in each, and two repos of one task
// cannot share a network remote path: their checkout paths are derived from it
// and must not overlap.
//
// A slug keeps two dots in a row (see slugify), so that a task without repos under such a name still resolves; Git
// refuses them anywhere in a branch name, and the branch is built only where a task gets a repo, so the refusal is here.
export function taskBranch(slug: string, id: string): string {
  assertValidRefComponent(slug, 'task-slug');
  if (slug.includes('..')) {
    throw configError(
      'Cannot construct a valid git branch from task-slug.',
      'Git refuses two dots in a row in a branch name. Choose a task name without two dots in a row and run the command again with it (start and child create take the name as an argument). A task that already has this slug cannot take a repo, because add-repo has no option for the branch name; create it again under another name with its repos.',
      { 'task-slug': slug }
    );
  }
  return existingTaskBranch(slug, id);
}

// The name resume compares the branches of an existing task with: the component checks of taskBranch without the rule
// on two dots, since resume creates no branch and a task without repos under such a slug is resumed.
export function existingTaskBranch(slug: string, id: string): string {
  assertValidRefComponent(slug, 'task-slug');
  assertValidRefComponent(id, 'task-id');
  return `task/${slug}/${id}`;
}

// The per-repo name every task branch had before taskBranch dropped the repo
// segment. Existing manifests keep it; only resume compares against it.
export function legacyTaskBranch(slug: string, repo: string, id: string): string {
  return `task/${slug}/${repo}/${id}`;
}

// A repo name used to be checked as a branch component; a new task still
// refuses the names that check refused.
export function assertValidRepoName(repo: string): void {
  assertValidRefComponent(repo, 'repo-name');
}

export function resolveRepoPath(taskRoot: string, repoPath: string): string {
  const segments = repoPath.split('/');
  if (
    path.isAbsolute(repoPath) ||
    /^[A-Za-z]:[\\/]/.test(repoPath) ||
    repoPath.includes('\\') ||
    segments.length < 2 ||
    segments[0] !== 'repos' ||
    segments.slice(1).some((segment) => !isSafeRepoPathSegment(segment))
  ) {
    throw configError('Resolved repo path is outside the task repos directory.', undefined, {
      taskRoot,
      repoPath
    });
  }
  const resolved = path.resolve(taskRoot, repoPath);
  for (let index = 1; index <= segments.length; index += 1) {
    const candidate = path.join(taskRoot, ...segments.slice(0, index));
    if (lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw configError('Resolved repo path contains a symbolic-link segment.', undefined, {
        taskRoot,
        repoPath,
        segmentPath: candidate
      });
    }
  }
  return resolved;
}

function repoPathsOverlapCaseInsensitively(leftPath: string, rightPath: string): boolean {
  const left = leftPath.toLowerCase();
  const right = rightPath.toLowerCase();
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function assertRepoPathsUsable(taskRoot: string, repoPaths: string[]): void {
  for (let index = 0; index < repoPaths.length; index += 1) {
    const repoPath = repoPaths[index];
    resolveRepoPath(taskRoot, repoPath);
    const conflict = repoPaths
      .slice(index + 1)
      .find((candidate) => repoPathsOverlapCaseInsensitively(repoPath, candidate));
    if (conflict) {
      throw configError('Manifest repo paths collide when compared case-insensitively.', undefined, {
        taskRoot,
        paths: [repoPath, conflict]
      });
    }
  }
}

function assertRepoDirectorySegment(
  stat: ReturnType<typeof lstatSync> | undefined,
  taskRoot: string,
  repoPath: string,
  segmentPath: string
): void {
  if (stat?.isSymbolicLink()) {
    throw configError('Resolved repo path contains a symbolic-link segment.', undefined, {
      taskRoot,
      repoPath,
      segmentPath
    });
  }
  if (!stat?.isDirectory()) {
    throw configError('Resolved repo path contains a non-directory segment.', undefined, {
      taskRoot,
      repoPath,
      segmentPath
    });
  }
}

export async function ensureRepoParentDirectories(taskRoot: string, repoPath: string): Promise<string> {
  resolveRepoPath(taskRoot, repoPath);
  const segments = repoPath.split('/');
  for (let length = 1; length < segments.length; length += 1) {
    resolveRepoPath(taskRoot, repoPath);
    const segmentPath = path.join(taskRoot, ...segments.slice(0, length));
    let stat = lstatSync(segmentPath, { throwIfNoEntry: false });
    if (!stat) {
      await fs.mkdir(segmentPath);
      stat = lstatSync(segmentPath, { throwIfNoEntry: false });
    }
    assertRepoDirectorySegment(stat, taskRoot, repoPath, segmentPath);
  }
  return resolveRepoPath(taskRoot, repoPath);
}

function runtimeRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function repoWorkingPath(taskRoot: string, repo: ManifestRepo): string {
  const materialization = runtimeRecord(repo.runtime.materialization);
  if (materializationType(repo) === 'dangerously-cursor-source') {
    if (materialization.type !== 'dangerously-cursor-source' || typeof materialization.source_path !== 'string') {
      throw configError('Dangerously cursor source repo is missing its source path.', undefined, {
        taskRoot,
        repoPath: repo.path,
        materializationType: materialization.type,
        materialization
      });
    }
    return sourceMaterializationPath(repo) as string;
  }
  return resolveRepoPath(taskRoot, repo.path);
}
