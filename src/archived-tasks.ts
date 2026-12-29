import fs from 'node:fs/promises';
import path from 'node:path';
import { cliName } from './distribution.js';
import { SUBCODES, subcodeDetails } from './error-subcodes.js';
import { configError, type CliError } from './errors.js';
import { manifestRelativePath, parseManifestHeader } from './manifest.js';
import { rootPaths } from './paths.js';
import { isTerminatingName } from './reclaim.js';
import { shellWord } from './shell.js';

// `end --execute` moves a task to <root>/archive/<id>, so a selector that finds no active task may name an ended one.
// This is looked up only once a command fails for that reason, reads only, and never fails itself: whatever cannot be
// read leaves the plain "not found".

export interface ArchivedTask {
  id: string;
  slug?: string;
  archiveRoot: string;
  endedAt?: string;
}

const MAX_ARCHIVED = 5;

async function realPath(target: string): Promise<string> {
  return fs.realpath(target).catch(() => target);
}

// The directory name that `input` gives: the input itself, or, for a path, the last part of one directly under tasks/
// (the task root as it was). Null for any other path.
async function taskDirectoryName(tasksDir: string, input: string): Promise<string | null> {
  if (path.basename(input) === input) {
    return input;
  }
  const target = path.resolve(input);
  return (await realPath(path.dirname(target))) === (await realPath(tasksDir)) ? path.basename(target) : null;
}

// The archive directory of a task id. An id comes from the caller or from the index, so it must be a plain name; a
// `*.terminating-*` directory is the staging of an unfinished `end`, not an archive.
async function archiveRootOf(root: string, id: string): Promise<string | null> {
  if (['', '.', '..'].includes(id) || path.basename(id) !== id || isTerminatingName(id)) {
    return null;
  }
  const archiveRoot = path.join(rootPaths(root).archive, id);
  const stat = await fs.stat(archiveRoot).catch(() => null);
  return stat?.isDirectory() ? archiveRoot : null;
}

async function archivedById(root: string, id: string): Promise<ArchivedTask | null> {
  const archiveRoot = await archiveRootOf(root, id);
  if (archiveRoot === null) {
    return null;
  }
  const manifest = await fs.readFile(path.join(archiveRoot, manifestRelativePath), 'utf8').catch(() => '');
  const slug = parseManifestHeader(manifest)?.slug;
  return { id, ...(slug === undefined ? {} : { slug }), archiveRoot };
}

/** One line of archive/index.jsonl; null for what the line does not say. Lines of versions up to 0.3.0 have no `taskRoot`. */
export interface ArchiveIndexEntry {
  id: string;
  slug: string | null;
  workspaceName: string | null;
  createdAt: string | null;
  endedAt: string | null;
  archiveRoot: string | null;
  taskRoot: string | null;
  repos: string[] | null;
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** `value` when it is a time that can be read, else null. */
export function timeOf(value: unknown): string | null {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
}

/** Newest first; a task whose end time is not known comes last. */
export function byEndTime(left: { endedAt?: string | null }, right: { endedAt?: string | null }): number {
  return Date.parse(right.endedAt ?? '1970-01-01') - Date.parse(left.endedAt ?? '1970-01-01');
}

// One line of the index, or null when it is damaged.
function parseIndexLine(line: string): ArchiveIndexEntry | null {
  let entry: Record<string, unknown> | null;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof entry?.id !== 'string') {
    return null;
  }
  return {
    id: entry.id,
    slug: textOf(entry.slug),
    workspaceName: textOf(entry.workspaceName),
    createdAt: textOf(entry.createdAt),
    endedAt: timeOf(entry.endedAt),
    archiveRoot: textOf(entry.archiveRoot),
    taskRoot: textOf(entry.taskRoot),
    repos: Array.isArray(entry.repos) ? entry.repos.filter((name): name is string => typeof name === 'string') : null
  };
}

async function indexText(root: string): Promise<string> {
  return fs.readFile(path.join(rootPaths(root).archive, 'index.jsonl'), 'utf8').catch(() => '');
}

/** The lines of the index that can be read, the most recently ended first. A task can have several, and its archive may be gone. */
export async function readArchiveIndex(root: string): Promise<ArchiveIndexEntry[]> {
  return (await indexText(root)).split('\n').map(parseIndexLine).filter((entry) => entry !== null).sort(byEndTime);
}

/** The newest line of each task. */
export function indexById(index: ArchiveIndexEntry[]): Map<string, ArchiveIndexEntry> {
  return new Map([...index].reverse().map((entry) => [entry.id, entry]));
}

// The index grows by one line per ended task and is never pruned, so only the lines that contain the slug are parsed.
// A task that an early version ended has no line: the manifests of the archives without one are asked as well.
async function archivedBySlug(root: string, slug: string): Promise<ArchivedTask[]> {
  const index = await indexText(root);
  const quoted = JSON.stringify(slug);
  const entries = index
    .split('\n')
    .filter((line) => line.includes(quoted))
    .map(parseIndexLine)
    .filter((entry) => entry?.slug === slug)
    .map((entry) => entry!)
    .sort(byEndTime);
  const found = new Map<string, ArchivedTask>();
  for (const { id, endedAt } of entries) {
    // The archive may have been deleted since, and the root moved: the directory is looked up, not taken from the line.
    const archiveRoot = found.has(id) ? null : await archiveRootOf(root, id);
    if (archiveRoot !== null) {
      found.set(id, { id, slug, archiveRoot, ...(endedAt === null ? {} : { endedAt }) });
    }
    if (found.size === MAX_ARCHIVED) {
      return [...found.values()];
    }
  }
  for (const id of await fs.readdir(rootPaths(root).archive).catch(() => [])) {
    const unlisted = found.has(id) || index.includes(`"id":${JSON.stringify(id)}`) ? null : await archivedById(root, id);
    if (unlisted?.slug === slug) {
      found.set(id, unlisted);
    }
  }
  return [...found.values()].slice(0, MAX_ARCHIVED);
}

type NameSelector = 'id' | 'directory' | 'slug';

// The ended tasks with a name: an id first, then a task directory name, then a slug.
async function archivedByName(root: string, name: string): Promise<{ selector: NameSelector; tasks: ArchivedTask[] }> {
  const byId = await archivedById(root, name);
  if (byId) {
    return { selector: 'id', tasks: [byId] };
  }
  const directory = /^task-(.+)-([^-]+)$/.exec(name);
  const byDirectory = directory && await archivedById(root, directory[2]);
  if (byDirectory && (byDirectory.slug === undefined || byDirectory.slug === directory[1])) {
    return { selector: 'directory', tasks: [byDirectory] };
  }
  return { selector: 'slug', tasks: await archivedBySlug(root, name) };
}

/**
 * The ended tasks that `input` names, as a task id, a task directory name (`task-<slug>-<id>`), the path of such a
 * directory under tasks/, or a slug: the most recently ended first, at most five. A directory name with the id of a task
 * and another slug names no task; the slug can only be compared when the archived manifest can be read.
 */
export async function findArchivedTasks(root: string, input: string): Promise<ArchivedTask[]> {
  const name = await taskDirectoryName(rootPaths(root).tasks, input);
  return name === null ? [] : (await archivedByName(root, name)).tasks;
}

/** The former path of a task or the path of an archive, or one inside of either. */
export interface ArchivePath {
  base: 'task' | 'archive';
  /** The name of the directory of the task or the archive. */
  name: string;
  /** What comes behind that directory, `''` when nothing does. */
  inside: string;
  /**
   * For a path outside of this root, which only the index knows: the root that it was in when the task ended. The rest
   * of the selection assumes that this root was moved from there. After a copy, both are there, and the path is not one
   * of this root.
   */
  formerRoot: string | null;
}

/** What `archive show` and `archive prune` were given. */
export interface ArchiveSelection {
  /** How the name, or the directory that a path names, was found. */
  selector: NameSelector;
  /** As `findArchivedTasks` gives them. */
  tasks: ArchivedTask[];
  /** Null when the input is a plain name. */
  path: ArchivePath | null;
  /** When there is no such archive: the index lines of the archives that have been there, at most five. */
  deleted: ArchiveIndexEntry[];
}

interface Place {
  /** The directory in tasks/ or archive/ that the input names, null for a path elsewhere. */
  name: string | null;
  base: 'task' | 'archive';
  inside: string;
  /** The path without symbolic links, null when the input is a plain name. */
  target: string | null;
}

// Resolves the symbolic links of the part of the path that exists.
async function canonicalPath(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return path.join(await canonicalPath(path.dirname(target)), path.basename(target));
  }
}

async function placeOf(root: string, input: string): Promise<Place> {
  if (path.basename(input) === input) {
    return { name: input, base: 'task', inside: '', target: null };
  }
  const given = path.resolve(input);
  const target = await canonicalPath(given);
  const { tasks, archive } = rootPaths(root);
  const [realTasks, realArchive] = [await realPath(tasks), await realPath(archive)];
  for (let entry = given; path.dirname(entry) !== entry; entry = path.dirname(entry)) {
    const parent = await realPath(path.dirname(entry));
    if (parent === realTasks || parent === realArchive) {
      return { name: path.basename(entry), base: parent === realTasks ? 'task' : 'archive', inside: path.relative(entry, given), target };
    }
  }
  return { name: null, base: 'task', inside: '', target };
}

/** The name of the directory that a task had in tasks/; null when the slug is not known. */
export function taskNameOf(id: string, slug: string | null): string | null {
  return slug === null ? null : `task-${slug}-${id}`;
}

// Where the task was. A line without `taskRoot` has the archive directory, which was next to tasks/ in the same root.
function formerTaskRoot(entry: ArchiveIndexEntry): string | null {
  const name = taskNameOf(entry.id, entry.slug);
  return entry.taskRoot ?? (entry.archiveRoot === null || name === null ? null : path.join(path.dirname(path.dirname(entry.archiveRoot)), 'tasks', name));
}

// The index line of the task whose former path, or whose archive directory at that time, is `target` or above it. This
// finds a task by an old path after its root has been moved.
async function indexedPath(index: ArchiveIndexEntry[], target: string): Promise<{ entry: ArchiveIndexEntry; path: ArchivePath } | null> {
  const parents = new Map<string, string>();
  for (const entry of index) {
    for (const [base, recorded] of [['task', formerTaskRoot(entry)], ['archive', entry.archiveRoot]] as const) {
      if (recorded === null) {
        continue;
      }
      const parent = path.dirname(recorded);
      if (!parents.has(parent)) {
        parents.set(parent, await canonicalPath(parent));
      }
      const directory = path.join(parents.get(parent)!, path.basename(recorded));
      if (target === directory || target.startsWith(`${directory}${path.sep}`)) {
        return { entry, path: { base, name: path.basename(directory), inside: path.relative(directory, target), formerRoot: path.dirname(path.dirname(recorded)) } };
      }
    }
  }
  return null;
}

/**
 * The archives that `input` names, by the rules of `findArchivedTasks`. It also takes the path of an archive, a path
 * inside of a former task or an archive, and, from the index, a path of the place where the root was before.
 */
export async function selectArchives(root: string, input: string): Promise<ArchiveSelection> {
  const place = await placeOf(root, input);
  if (place.name !== null) {
    const byName = place.base === 'task'
      ? await archivedByName(root, place.name)
      : { selector: 'id' as const, tasks: [await archivedById(root, place.name)].filter((task) => task !== null) };
    if (byName.tasks.length > 0) {
      return { ...byName, path: place.target === null ? null : { base: place.base, name: place.name, inside: place.inside, formerRoot: null }, deleted: [] };
    }
  }
  const index = await readArchiveIndex(root);
  const indexed = place.target === null ? null : await indexedPath(index, place.target);
  const moved = indexed && await archivedById(root, indexed.entry.id);
  if (indexed && moved) {
    return { selector: indexed.path.base === 'task' ? 'directory' : 'id', tasks: [moved], path: indexed.path, deleted: [] };
  }
  const names = (entry: ArchiveIndexEntry) => entry === indexed?.entry
    || (place.name !== null && [entry.id, entry.slug, taskNameOf(entry.id, entry.slug)].includes(place.name));
  return { selector: 'slug', tasks: [], path: null, deleted: index.filter(names).slice(0, MAX_ARCHIVED) };
}

/** The error of a selector that names no active task. For an ended task it says where the files are instead of `hint`. */
export async function taskNotFoundError(root: string, input: string, hint: string, details: Record<string, unknown>): Promise<CliError> {
  const message = `Task not found: ${input}`;
  const archived = await findArchivedTasks(root, input);
  if (archived.length === 0) {
    return configError(message, hint, { ...details, ...subcodeDetails(SUBCODES.taskNotFound, false) });
  }
  const [latest] = archived;
  const where = archived.length === 1
    ? `This task has ended and is no longer active; its files are in ${latest.archiveRoot}.`
    : `The tasks with this slug have ended and are no longer active; the files of the most recent one are in ${latest.archiveRoot}, and details.archived lists the tasks, newest first.`;
  const show = `\`${cliName()} archive show ${shellWord(latest.id)} --json\` says what ${archived.length === 1 ? 'it' : 'that one'} ended with and finds a file by its former path.`;
  return configError(message, `${where} ${show}`, { ...details, ...subcodeDetails(SUBCODES.taskArchived, false), archived });
}
