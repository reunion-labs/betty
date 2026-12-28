import fs from 'node:fs/promises';
import path from 'node:path';
import { SUBCODES, subcodeDetails } from './error-subcodes.js';
import { configError, type CliError } from './errors.js';
import { manifestRelativePath, parseManifestHeader } from './manifest.js';
import { rootPaths } from './paths.js';
import { isTerminatingName } from './reclaim.js';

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

interface IndexEntry {
  id: string;
  slug: string;
  endedAt?: string;
  time: number;
}

// One line of archive/index.jsonl, or null when it is damaged or of another slug.
function parseIndexLine(line: string, slug: string): IndexEntry | null {
  let entry: { id?: unknown; slug?: unknown; endedAt?: unknown } | null;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof entry?.id !== 'string' || entry.slug !== slug) {
    return null;
  }
  const time = typeof entry.endedAt === 'string' ? Date.parse(entry.endedAt) : Number.NaN;
  return Number.isNaN(time) ? { id: entry.id, slug, time: 0 } : { id: entry.id, slug, endedAt: entry.endedAt as string, time };
}

// The index grows by one line per ended task and is never pruned, so only the lines that contain the slug are parsed.
async function archivedBySlug(root: string, slug: string): Promise<ArchivedTask[]> {
  const index = await fs.readFile(path.join(rootPaths(root).archive, 'index.jsonl'), 'utf8').catch(() => '');
  const quoted = JSON.stringify(slug);
  const entries = index
    .split('\n')
    .filter((line) => line.includes(quoted))
    .map((line) => parseIndexLine(line, slug))
    .filter((entry) => entry !== null)
    .sort((left, right) => right.time - left.time);
  const found = new Map<string, ArchivedTask>();
  for (const { id, endedAt } of entries) {
    // The archive may have been deleted since, and the root moved: the directory is looked up, not taken from the line.
    const archiveRoot = found.has(id) ? null : await archiveRootOf(root, id);
    if (archiveRoot !== null) {
      found.set(id, { id, slug, archiveRoot, ...(endedAt === undefined ? {} : { endedAt }) });
    }
    if (found.size === MAX_ARCHIVED) {
      break;
    }
  }
  return [...found.values()];
}

/**
 * The ended tasks that `input` names, as a task id, a task directory name (`task-<slug>-<id>`), the path of such a
 * directory under tasks/, or a slug: the most recently ended first, at most five. A directory name with the id of a task
 * and another slug names no task; the slug can only be compared when the archived manifest can be read.
 */
export async function findArchivedTasks(root: string, input: string): Promise<ArchivedTask[]> {
  const name = await taskDirectoryName(rootPaths(root).tasks, input);
  if (name === null) {
    return [];
  }
  const byId = await archivedById(root, name);
  if (byId) {
    return [byId];
  }
  const directory = /^task-(.+)-([^-]+)$/.exec(name);
  const byDirectory = directory && await archivedById(root, directory[2]);
  if (byDirectory && (byDirectory.slug === undefined || byDirectory.slug === directory[1])) {
    return [byDirectory];
  }
  return archivedBySlug(root, name);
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
  return configError(message, where, { ...details, ...subcodeDetails(SUBCODES.taskArchived, false), archived });
}
