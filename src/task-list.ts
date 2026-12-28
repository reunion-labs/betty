import fs from 'node:fs/promises';
import path from 'node:path';
import { checkoutPlan } from './checkout-providers.js';
import { validationError } from './errors.js';
import { resolveActiveTask } from './locate.js';
import { readManifest } from './manifest.js';
import { businessRuntime } from './task-common.js';
import { scanTasks, taskEntryOrFailure, type ScannedTask } from './task-query.js';
import type { Manifest } from './types.js';

// The options of `ls`: which tasks it lists and which fields of each. Without them it prints what `scanTasks` finds.

/** Every field `--fields` takes: the ones of a plain listing, in their order, then the ones that are only read when they are named. */
export const LIST_FIELDS = [
  'name', 'id', 'slug', 'workspaceName', 'workspaceFile', 'workspacePath', 'root', 'createdAt', 'repoCount', 'parentId',
  'repos', 'businesses', 'realPath', 'lastActivityAt'
] as const;
export type ListField = typeof LIST_FIELDS[number];

export interface ListOptions {
  /** Keeps the tasks whose directory name, slug or workspace name contains this text, in any case. */
  match?: string;
  /** Keeps the direct child tasks of this task. */
  parent?: string;
  /** Keeps the newest tasks, at most this many, newest first. */
  limit?: number;
  /** Prints only these fields, in this order. */
  fields?: readonly ListField[];
}

export function parseListFields(value: string | undefined): ListField[] | undefined {
  if (value === undefined) return undefined;
  const names = value.split(',').map((name) => name.trim());
  const unknown = names.filter((name) => !(LIST_FIELDS as readonly string[]).includes(name));
  if (unknown.length > 0) {
    throw validationError('Unknown ls field.', `Separate the fields with commas. Use any of ${LIST_FIELDS.join(', ')}.`, { unknown, fields: LIST_FIELDS });
  }
  return names as ListField[];
}

export function parseMatch(value: string | undefined): string | undefined {
  if (value === '') {
    throw validationError('Invalid --match value.', 'Pass a part of the directory name, slug or workspace name of a task.', { value });
  }
  return value;
}

// A task whose manifest cannot be read has a directory name and nothing else.
function matches({ name, manifest }: ScannedTask, text: string): boolean {
  const wanted = text.toLowerCase();
  return [name, manifest?.task.slug, manifest?.task.workspace_name].some((value) => value?.toLowerCase().includes(wanted));
}

// The children of the task `input` names, which has to be an active one, as children end before their parent. Its id is
// compared first, as it is: a child whose manifest could not be read when the parent ended is left without one.
async function childrenOf(root: string, tasks: ScannedTask[], input: string): Promise<ScannedTask[]> {
  const withParent = (id: string) => tasks.filter(({ manifest }) => manifest?.task.parent_id === id);
  const byId = withParent(input.trim());
  if (byId.length > 0) return byId;
  const { logicalTaskRoot } = await resolveActiveTask(root, input);
  return withParent((await readManifest(logicalTaskRoot)).task.id);
}

// Newest first; tasks created at the same time by directory name, then a creation time that is no date, and last the
// tasks whose manifest cannot be read.
function compareNewest(left: ScannedTask, right: ScannedTask): number {
  const unreadable = (task: ScannedTask) => (task.manifest ? 0 : 1);
  const created = (task: ScannedTask) => {
    const time = Date.parse(String(task.manifest?.task.created_at));
    return Number.isNaN(time) ? Number.MIN_SAFE_INTEGER : time;
  };
  return unreadable(left) - unreadable(right) || created(right) - created(left) || left.name.localeCompare(right.name, 'en');
}

function isMissing(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code as string);
}

/**
 * When the task was last worked on, as far as its records say: the newest of its creation and the modification times of
 * `context/current-task.md` and the files directly in `context/notes/`. Commands that only read a task change none of
 * them. The command logs in `context/runs/` are left out, because running a command is not work on the task, and so are
 * the checkouts, which would take too long, every other file under `context/`, and the child tasks. Null when one of
 * these files cannot be looked at, so that an older time is not taken for the last one, and when nothing has a time.
 */
async function lastActivityAt(taskRoot: string, manifest: Manifest): Promise<string | null> {
  const context = path.join(taskRoot, 'context');
  const notes = path.join(context, 'notes');
  const absent = <T>(value: T) => (error: unknown): T => {
    if (isMissing(error)) return value;
    throw error;
  };
  const modified = (file: string) => fs.stat(file).then((stat) => (stat.isFile() ? stat.mtimeMs : Number.NaN), absent(Number.NaN));
  try {
    const names = await fs.readdir(notes).catch(absent<string[]>([]));
    const times = await Promise.all([path.join(context, 'current-task.md'), ...names.map((name) => path.join(notes, name))].map(modified));
    const known = [Date.parse(manifest.task.created_at), ...times].filter((time) => !Number.isNaN(time));
    return known.length > 0 ? new Date(Math.max(...known)).toISOString() : null;
  } catch {
    return null;
  }
}

function listedRepos(manifest: Manifest): Array<Record<string, unknown>> {
  return Object.entries(manifest.repos).map(([name, repo]) => ({
    name, path: repo.path, taskBranch: repo.task_branch, baseRef: repo.base_ref, checkout: checkoutPlan(repo), readOnly: repo.read_only
  }));
}

// The manifest records businesses per repo, not per task: a repo can come from several, and one can bring several repos.
function listedBusinesses(manifest: Manifest): string[] {
  return [...new Set(Object.values(manifest.repos).flatMap(businessRuntime))];
}

// `parentId` stays absent for a task without a parent, as in the plain listing.
async function selectFields(entry: Record<string, unknown>, taskRoot: string, manifest: Manifest, fields: readonly ListField[]): Promise<Record<string, unknown>> {
  const readers: Partial<Record<ListField, () => unknown>> = {
    repos: () => listedRepos(manifest),
    businesses: () => listedBusinesses(manifest),
    realPath: () => fs.realpath(taskRoot),
    lastActivityAt: () => lastActivityAt(taskRoot, manifest)
  };
  const selected: Record<string, unknown> = {};
  for (const field of fields) {
    const read = readers[field];
    const value = read ? await read() : entry[field];
    if (value !== undefined) selected[field] = value;
  }
  return selected;
}

/**
 * What `ls` prints. The tasks are filtered first, then cut to the limit, and only what is left has its fields selected.
 * Only `limit` changes the order of the listing. A task whose manifest cannot be read keeps its whole
 * `{ name, root, error }` whatever the fields: without the error it would look like any other task.
 */
export async function listSelectedTasks(root: string, { match, parent, limit, fields }: ListOptions = {}): Promise<Array<Record<string, unknown>>> {
  let tasks = await scanTasks(root);
  if (parent !== undefined) tasks = await childrenOf(root, tasks, parent);
  if (match !== undefined) tasks = tasks.filter((task) => matches(task, match));
  if (limit !== undefined) tasks = tasks.sort(compareNewest).slice(0, limit);
  if (fields === undefined) return tasks.map((task) => task.entry);
  const listed: Array<Record<string, unknown>> = [];
  for (const { name, taskRoot, manifest, entry } of tasks) {
    const selected = manifest ? await taskEntryOrFailure(name, taskRoot, () => selectFields(entry, taskRoot, manifest, fields)) : entry;
    if (selected) listed.push(selected);
  }
  return listed;
}
