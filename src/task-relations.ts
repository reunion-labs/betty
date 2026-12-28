import fs from 'node:fs/promises';
import path from 'node:path';
import { asCliError } from './errors.js';
import { exists } from './fsutil.js';
import { manifestRelativePath, readManifest, readManifestIf } from './manifest.js';
import { rootPaths } from './paths.js';
import { TERMINATING_INFIX } from './reclaim.js';
import type { Manifest } from './types.js';

export interface ActiveTask {
  name: string;
  root: string;
  manifest: Manifest;
}

export interface TaskRef {
  id: string;
  slug: string;
  name: string;
  root: string;
}

export function taskRef(task: ActiveTask): TaskRef {
  return { id: task.manifest.task.id, slug: task.manifest.task.slug, name: task.name, root: task.root };
}

// Parent/child relations are derived from the active manifests only; the parent
// keeps no child list. A manifest that cannot be read proves no relation, so it
// is skipped instead of failing every command that looks for relatives.
export async function activeTasks(root: string): Promise<ActiveTask[]> {
  return scanActiveTasks(root, readManifest);
}

// The active tasks whose task block passes `accept`. Only those are read in
// full; the others are ruled out from their manifest header (readManifestIf).
async function activeTasksWhere(root: string, accept: (task: Manifest['task']) => boolean): Promise<ActiveTask[]> {
  return scanActiveTasks(root, (taskRoot) => readManifestIf(taskRoot, accept));
}

/** A task directory whose manifest is there but cannot be read, parsed or validated, with the codes of the error `ls` gives for it. */
export interface UnreadableManifest {
  name: string;
  code: string;
  subcode?: string;
}

/** Every task of the root whose relations are not known because its manifest cannot be read. */
export async function unreadableManifests(root: string): Promise<UnreadableManifest[]> {
  const unreadable: UnreadableManifest[] = [];
  await scanActiveTasks(root, readManifest, async (name, taskRoot, error) => {
    // A directory without a manifest is no task, or one that ended meanwhile.
    if (await exists(path.join(taskRoot, manifestRelativePath))) {
      const { code, details } = asCliError(error);
      unreadable.push({ name, code, ...(typeof details?.subcode === 'string' ? { subcode: details.subcode } : {}) });
    }
  });
  return unreadable;
}

// `read` gives the manifest of a task to keep, or null to leave it out.
async function scanActiveTasks(
  root: string,
  read: (taskRoot: string) => Promise<Manifest | null>,
  onFailure?: (name: string, taskRoot: string, error: unknown) => Promise<void>
): Promise<ActiveTask[]> {
  const tasksDir = rootPaths(root).tasks;
  if (!(await exists(tasksDir))) {
    return [];
  }
  const tasks: ActiveTask[] = [];
  const entries = (await fs.readdir(tasksDir, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.includes(TERMINATING_INFIX)) {
      continue;
    }
    const taskRoot = path.join(tasksDir, entry.name);
    try {
      const manifest = await read(taskRoot);
      if (manifest) {
        tasks.push({ name: entry.name, root: taskRoot, manifest });
      }
    } catch (error) {
      // Missing or malformed manifest: not a task whose identity can be trusted.
      await onFailure?.(entry.name, taskRoot, error);
    }
  }
  return tasks;
}

// Task ids are random, so more than one match only happens when a task directory
// was copied by hand; such a parent is treated as not active.
export async function findActiveTaskById(root: string, id: string): Promise<ActiveTask | null> {
  const matches = await activeTasksWhere(root, (task) => task.id === id);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * The active task of this root with the id, when `taskRoot` is its directory, by any path; otherwise null. The entry
 * under tasks/ is returned, so results name a directory that works as a selector even when `taskRoot` goes through a
 * symbolic link.
 */
export async function activeTaskAt(root: string, taskRoot: string, id: string): Promise<ActiveTask | null> {
  const listed = await findActiveTaskById(root, id);
  return listed && (await fs.realpath(listed.root)) === (await fs.realpath(taskRoot)) ? listed : null;
}

export async function activeChildTasks(root: string, parentId: string): Promise<ActiveTask[]> {
  return activeTasksWhere(root, (task) => task.parent_id === parentId);
}
