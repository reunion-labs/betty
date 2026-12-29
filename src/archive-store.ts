import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { taskNameOf, timeOf, type ArchiveIndexEntry } from './archived-tasks.js';
import { measureTree, type TreeSize, type TreeSizeLimits } from './context-size.js';
import { asCliError } from './errors.js';
import { manifestRelativePath, parseManifestHeader, readManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { isTerminatingName } from './reclaim.js';
import { END_RECORD_FILE, type EndRecordRepo } from './task-end-record.js';
import type { Manifest } from './types.js';

// What the `archive` commands read of archive/<task-id>/. The directory says that there is an archive; the index and
// end-record.json only add what the manifest does not say, or what it says when it cannot be read.

/** What an archive can hold the only copy of. The names are those of the directories. */
export const PROTECTED_KINDS = ['unpushed', 'protected-untracked', 'task-files', 'restore-points'] as const;
export type ProtectedKind = (typeof PROTECTED_KINDS)[number];

const PROTECTED_DIRECTORIES: Record<ProtectedKind, string> = {
  unpushed: 'unpushed',
  'protected-untracked': 'protected-untracked',
  'task-files': 'task-files',
  'restore-points': 'context/restore-points'
};

/** The members of `error` in a failure envelope. */
export interface ErrorFields {
  code: string;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
}

export function errorFields(error: unknown): ErrorFields {
  const { code, message, hint, details } = asCliError(error);
  return { code, message, hint, details };
}

/** A repo as end-record.json has it; null for what the file does not say. */
type RecordedRepo = Pick<EndRecordRepo, 'name'> & { [Key in Exclude<keyof EndRecordRepo, 'name'>]: EndRecordRepo[Key] | null };

interface EndRecord {
  slug: string | null;
  endedAt: string | null;
  repos: RecordedRepo[];
}

export interface Archive {
  id: string;
  archiveRoot: string;
  /** Null when it cannot be read; `error` then says why. */
  task: Manifest['task'] | null;
  error: ErrorFields | null;
  /** From the manifest, or from the index when the manifest was not read as a whole. */
  repoNames: string[] | null;
  indexed: ArchiveIndexEntry | null;
  endRecord: EndRecord | null;
}

/** One archive in `archive ls`; null for what is not known. */
export interface ArchiveItem {
  id: string;
  slug: string | null;
  workspaceName: string | null;
  createdAt: string | null;
  endedAt: string | null;
  archiveRoot: string;
  taskRoot: string | null;
  taskName: string | null;
  repos: string[] | null;
  protected: ProtectedKind[];
  error?: ErrorFields;
}

/** The size of a whole archive, without the part that only `archive show` gives. */
export type ArchiveSize = Omit<TreeSize, 'largest'>;

/** Whether something is there. Only a missing entry counts as absent: what cannot be looked at counts as there. */
export async function mayBeThere(target: string): Promise<boolean> {
  return fs.lstat(target).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT' && error.code !== 'ENOTDIR');
}

/**
 * The directories in archive/, except those that an unfinished `end` or `archive prune` left, which `gc` looks after:
 * the archives, which have a manifest, and the others. A symbolic link to a directory counts as one.
 */
export async function scanArchives(root: string): Promise<{ archives: string[]; ignored: string[] }> {
  const { archive } = rootPaths(root);
  let entries: Dirent[];
  try {
    entries = await fs.readdir(archive, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { archives: [], ignored: [] };
    }
    throw error;
  }
  const archives: string[] = [];
  const ignored: string[] = [];
  for (const { name } of entries.filter((entry) => !entry.isFile() && !isTerminatingName(entry.name)).sort((left, right) => left.name.localeCompare(right.name))) {
    const directory = path.join(archive, name);
    if ((await fs.stat(directory).catch(() => null))?.isDirectory()) {
      ((await mayBeThere(path.join(directory, manifestRelativePath))) ? archives : ignored).push(name);
    }
  }
  return { archives, ignored };
}

const textOr = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

// The file is read leniently: it only adds to what is known, so a damaged one, or a member of another type, is as good
// as none.
async function readEndRecord(archiveRoot: string): Promise<EndRecord | null> {
  let record: Record<string, unknown> | null;
  try {
    record = JSON.parse(await fs.readFile(path.join(archiveRoot, END_RECORD_FILE), 'utf8'));
  } catch {
    return null;
  }
  const repos = (Array.isArray(record?.repos) ? record.repos : []) as Array<Record<string, unknown> | null>;
  return {
    slug: textOr(record?.slug),
    endedAt: timeOf(record?.ended_at),
    repos: repos.flatMap((repo) => (typeof repo?.name !== 'string' ? [] : [{
      name: repo.name,
      path: textOr(repo.path),
      task_branch: textOr(repo.task_branch),
      branch: textOr(repo.branch),
      head: textOr(repo.head),
      base_ref_resolved_sha: textOr(repo.base_ref_resolved_sha),
      has_unpushed_commits: typeof repo.has_unpushed_commits === 'boolean' ? repo.has_unpushed_commits : null
    }]))
  };
}

/** An archive whose manifest was read as a whole. */
export interface FullArchive extends Archive {
  manifest: Manifest | null;
}

export async function readArchive(root: string, id: string, indexed: ArchiveIndexEntry | null): Promise<FullArchive> {
  const archiveRoot = path.join(rootPaths(root).archive, id);
  let manifest: Manifest | null = null;
  let error: ErrorFields | null = null;
  try {
    manifest = await readManifest(archiveRoot);
  } catch (failure) {
    error = errorFields(failure);
  }
  const endRecord = await readEndRecord(archiveRoot);
  const repoNames = manifest ? Object.keys(manifest.repos) : indexed?.repos ?? endRecord?.repos.map((repo) => repo.name) ?? null;
  return { id, archiveRoot, task: manifest?.task ?? null, error, repoNames, indexed, endRecord, manifest };
}

/**
 * An archive as `archive ls` needs it. To parse a manifest as a whole takes several times as long as everything else, and
 * a root can have hundreds, so for an archive that is in the index only the task block is read, and the names of the
 * repos come from the index. Damage below the task block then goes unnoticed here; `readArchive` finds it.
 */
export async function readArchiveHead(root: string, id: string, indexed: ArchiveIndexEntry | null): Promise<Archive> {
  if (indexed?.repos && indexed.endedAt !== null) {
    const archiveRoot = path.join(rootPaths(root).archive, id);
    const text = await fs.readFile(path.join(archiveRoot, manifestRelativePath), 'utf8').catch(() => '');
    // A file that was cut off has no `repos:`.
    const task = /^repos:/m.test(text) ? parseManifestHeader(text) : null;
    if (task) {
      return { id, archiveRoot, task, error: null, repoNames: indexed.repos, indexed, endRecord: null };
    }
  }
  return readArchive(root, id, indexed);
}

// Whether a directory has anything but directories in it. What cannot be read counts as something, and so does a
// symbolic link or a file in its place.
async function holdsAnything(target: string): Promise<boolean> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(target, { withFileTypes: true });
  } catch {
    // Also a link to a disk that is not there now.
    return mayBeThere(target);
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || await holdsAnything(path.join(target, entry.name))) {
      return true;
    }
  }
  return false;
}

export async function protectedKinds(archiveRoot: string): Promise<ProtectedKind[]> {
  const kinds: ProtectedKind[] = [];
  for (const kind of PROTECTED_KINDS) {
    if (await holdsAnything(path.join(archiveRoot, PROTECTED_DIRECTORIES[kind]))) {
      kinds.push(kind);
    }
  }
  return kinds;
}

/** What is in one of the protected directories. */
export interface ProtectedContent {
  kind: ProtectedKind;
  path: string;
  /** Null when they cannot all be counted: a directory cannot be read, a link leads nowhere, or there are too many. */
  files: number | null;
  /** The bundles in `unpushed/`, or the directories of the restore points. */
  items?: string[];
}

async function entriesOf(directory: string): Promise<string[]> {
  return (await fs.readdir(directory).catch(() => [])).sort().map((name) => path.join(directory, name));
}

export async function protectedContents(archiveRoot: string): Promise<ProtectedContent[]> {
  const contents: ProtectedContent[] = [];
  for (const kind of await protectedKinds(archiveRoot)) {
    const directory = path.join(archiveRoot, PROTECTED_DIRECTORIES[kind]);
    const { files, unreadable, truncated } = measureTree(archiveRoot, PROTECTED_DIRECTORIES[kind]);
    const items = kind === 'unpushed' ? await entriesOf(directory)
      // context/restore-points/<repo>/<restore-point-id>/
      : kind === 'restore-points' ? (await Promise.all((await entriesOf(directory)).map(entriesOf))).flat()
        : null;
    contents.push({ kind, path: directory, files: truncated || unreadable.length > 0 || files === 0 ? null : files, ...(items === null ? {} : { items }) });
  }
  return contents;
}

export async function archiveItem({ id, archiveRoot, task, error, repoNames, indexed, endRecord }: Archive): Promise<ArchiveItem> {
  const slug = task?.slug ?? indexed?.slug ?? endRecord?.slug ?? null;
  return {
    id,
    slug,
    workspaceName: task ? task.workspace_name : indexed?.workspaceName ?? null,
    createdAt: task?.created_at ?? indexed?.createdAt ?? null,
    endedAt: indexed?.endedAt ?? endRecord?.endedAt ?? null,
    archiveRoot,
    taskRoot: indexed?.taskRoot ?? null,
    taskName: taskNameOf(id, slug),
    repos: repoNames,
    protected: await protectedKinds(archiveRoot),
    ...(error === null ? {} : { error })
  };
}

export interface ArchiveSizeLimits extends TreeSizeLimits {
  /** For all archives of one command together. */
  maxTotalMs?: number;
}

/**
 * Measures archives one after the other, each within limits of its own and all of them within `maxTotalMs`. An archive
 * whose turn comes too late is `truncated` with nothing counted.
 */
export function archiveMeter({ maxEntries = 200_000, maxMs = 5000, maxTotalMs = 60_000, now = () => performance.now() }: ArchiveSizeLimits = {}): (archiveRoot: string) => TreeSize {
  const deadline = now() + maxTotalMs;
  return (archiveRoot) => measureTree(archiveRoot, '', { maxEntries, maxMs: Math.min(maxMs, deadline - now()), now });
}

export function withoutLargest({ bytes, files, unreadable, truncated }: TreeSize): ArchiveSize {
  return { bytes, files, unreadable, truncated };
}
