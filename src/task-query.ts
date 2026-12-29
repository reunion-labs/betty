import fs from 'node:fs/promises';
import path from 'node:path';
import type { StatusRepoKey } from './reserved-names.js';
import { checkoutPlan as checkoutRuntime, checkoutProviders } from './checkout-providers.js';
import { asCliError, configError } from './errors.js';
import { exists } from './fsutil.js';
import { materializationType } from './materialization.js';
import { assertRepoPathsUsable, manifestRelativePath, readManifest, repoWorkingPath } from './manifest.js';
import { rootPaths } from './paths.js';
import { repoDelivery } from './repo-delivery.js';
import { TERMINATING_INFIX } from './reclaim.js';
import { git } from './shell.js';
import { workspaceFileName } from './templates.js';
import { businessRuntime } from './task-common.js';
import { sourceBranchPublicStatus } from './source-backend.js';
import type { Manifest } from './types.js';

function isTransientTaskDir(name: string): boolean {
  return name.includes(TERMINATING_INFIX);
}

export async function findTaskRootsBySlug(root: string, slug: string): Promise<string[]> {
  const tasksDir = rootPaths(root).tasks;
  if (!(await exists(tasksDir))) {
    return [];
  }
  const roots: string[] = [];
  for (const entry of await fs.readdir(tasksDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(`task-${slug}-`) || isTransientTaskDir(entry.name)) {
      continue;
    }
    const taskRoot = path.join(tasksDir, entry.name);
    if (!(await exists(path.join(taskRoot, 'context', 'manifest.yaml')))) {
      continue;
    }
    const manifest = await readManifest(taskRoot);
    if (manifest.task.slug === slug) {
      roots.push(taskRoot);
    }
  }
  return roots;
}

/** A directory in tasks/ that holds a task, by its name there. */
export interface TaskDirectory {
  name: string;
  taskRoot: string;
}

// The task directories `ls` looks at: sentinels (`isTransientTaskDir`) and directories without a manifest file are skipped.
export async function taskDirectories(root: string): Promise<TaskDirectory[]> {
  const tasksDir = rootPaths(root).tasks;
  if (!(await exists(tasksDir))) {
    return [];
  }
  const found: TaskDirectory[] = [];
  for (const entry of await fs.readdir(tasksDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || isTransientTaskDir(entry.name)) {
      continue;
    }
    const taskRoot = path.join(tasksDir, entry.name);
    if (await exists(path.join(taskRoot, 'context', 'manifest.yaml'))) {
      found.push({ name: entry.name, taskRoot });
    }
  }
  return found;
}

function taskEntry(name: string, taskRoot: string, manifest: Manifest): Record<string, unknown> {
  let workspaceFile: string;
  try {
    workspaceFile = workspaceFileName(manifest);
  } catch {
    // The manifest schema only asks for a non-empty slug; one such as "..." or "-" leaves no file name. A hand edit does that, so say where to repair it.
    const filePath = path.join(taskRoot, manifestRelativePath);
    throw configError(`Manifest slug leaves no workspace file name: ${JSON.stringify(manifest.task.slug)}.`, 'Give task.slug in context/manifest.yaml of the task a letter, digit or "_", and change nothing else in it; it is the source of truth of the task.', {
      filePath,
      slug: manifest.task.slug
    });
  }
  return {
    name,
    id: manifest.task.id,
    slug: manifest.task.slug,
    workspaceName: manifest.task.workspace_name,
    workspaceFile,
    workspacePath: path.join(taskRoot, workspaceFile),
    root: taskRoot,
    createdAt: manifest.task.created_at,
    repoCount: Object.keys(manifest.repos).length,
    ...(manifest.task.parent_id ? { parentId: manifest.task.parent_id } : {})
  };
}

/** Every task, failing on the first one whose manifest cannot be read (for a caller that needs every entry to be whole). */
export async function listTasks(root: string): Promise<Array<Record<string, unknown>>> {
  const result: Array<Record<string, unknown>> = [];
  for (const { name, taskRoot } of await taskDirectories(root)) {
    result.push(taskEntry(name, taskRoot, await readManifest(taskRoot)));
  }
  return result;
}

/**
 * The entry that `build` makes of a task, or, when it fails, `{ name, root, error }`, `error` having the members of the
 * `error` of a failure envelope: the directory name and root still say that it is a task. Null when the task went away
 * while it was read.
 */
export async function taskEntryOrFailure(name: string, taskRoot: string, build: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown> | null> {
  try {
    return await build();
  } catch (error: unknown) {
    // The directory was listed with its manifest. When the manifest is gone now, the task went away meanwhile (an
    // end --execute renames the task root): it is left out, as a directory without a manifest is.
    if (!(await exists(path.join(taskRoot, manifestRelativePath)))) {
      return null;
    }
    const failure = asCliError(error);
    return { name, root: taskRoot, error: { code: failure.code, message: failure.message, hint: failure.hint, details: failure.details } };
  }
}

/** A task directory with its entry in `ls`; `manifest` is null when it, or an entry from it, could not be read. */
export interface ScannedTask {
  name: string;
  taskRoot: string;
  manifest: Manifest | null;
  entry: Record<string, unknown>;
}

/** Every task in the order of the directory, one whose manifest cannot be read, parsed or validated included (see `taskEntryOrFailure`). */
export async function scanTasks(root: string): Promise<ScannedTask[]> {
  const tasks: ScannedTask[] = [];
  for (const { name, taskRoot } of await taskDirectories(root)) {
    let manifest: Manifest | null = null;
    const entry = await taskEntryOrFailure(name, taskRoot, async () => {
      const read = await readManifest(taskRoot);
      const built = taskEntry(name, taskRoot, read);
      manifest = read;
      return built;
    });
    if (entry) {
      tasks.push({ name, taskRoot, manifest, entry });
    }
  }
  return tasks;
}

/** The task and its repos; the command `status` adds the Hook runs, which are recorded in the agent root (`taskHookStatus`). */
export async function statusTask(taskRoot: string): Promise<{ task: Manifest['task']; repos: Record<string, unknown> }> {
  const manifest = await readManifest(taskRoot);
  assertRepoPathsUsable(taskRoot, Object.values(manifest.repos).map((repo) => repo.path));
  const repos: Record<string, unknown> = {};
  for (const [name, repo] of Object.entries(manifest.repos)) {
    const repoPath = repoWorkingPath(taskRoot, repo);
    const branch = git(['branch', '--show-current'], repoPath, true).stdout.trim();
    const head = git(['rev-parse', '--short', 'HEAD'], repoPath, true).stdout.trim();
    // The first of the two status columns can be a space, also in the first line.
    const statusArgs = ['status', '--porcelain'];
    const statusResult = git(statusArgs, repoPath, true);
    const dirty = statusResult.stdout.trimEnd();
    const dirtyLines = dirty ? dirty.split('\n') : [];
    const originResult = git(['remote', 'get-url', 'origin'], repoPath, true);
    const plan = checkoutRuntime(repo);
    const core: Record<StatusRepoKey, unknown> = {
      path: repoPath,
      logicalPath: repo.path,
      branch,
      head,
      dirty: dirtyLines,
      origin: originResult.status === 0 ? originResult.stdout.trim() : null,
      source: repo.source,
      materialization: materializationType(repo),
      sourceBranch: sourceBranchPublicStatus(name, repo, { currentBranch: branch || null, dirty: dirtyLines }),
      checkout: plan,
      businesses: businessRuntime(repo),
      runtime: repo.runtime,
      lastFetch: repo.fetch,
      delivery: repoDelivery(repoPath, repo, statusArgs, statusResult)
    };
    // A provider's block goes between `businesses` and `runtime`, after the keys the core owns (the loader rejects a runtimeKey that is one of them).
    const { runtime, lastFetch, delivery, ...leading } = core;
    repos[name] = {
      ...leading,
      ...Object.fromEntries(checkoutProviders().map((provider) => [provider.runtimeKey, plan.type === provider.type ? plan : null])),
      runtime,
      lastFetch,
      delivery
    };
  }
  return { task: manifest.task, repos };
}
