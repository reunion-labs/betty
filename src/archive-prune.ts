import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { indexById, readArchiveIndex, selectArchives, type ArchiveIndexEntry, type ArchivePath, type ArchivedTask } from './archived-tasks.js';
import { archiveItem, archiveMeter, errorFields, mayBeThere, protectedContents, readArchive, withoutLargest, type ArchiveItem, type ArchiveSize, type ArchiveSizeLimits, type ErrorFields, type FullArchive, type ProtectedContent } from './archive-store.js';
import { cliName } from './distribution.js';
import { SUBCODES, subcodeDetails, type SubcodeDetails } from './error-subcodes.js';
import { CliError, asCliError, blockingError, validationError } from './errors.js';
import { removeTree } from './fsutil.js';
import { acquireHookWorkspaceLock, listHookLocks, unfinishedRuns } from './hooks-lock.js';
import { latestHookOperation } from './hooks-operation-store.js';
import { processAlive } from './hooks-process.js';
import { runEndsByItself } from './hooks-store.js';
import { manifestRelativePath, readManifestIf } from './manifest.js';
import { rootPaths } from './paths.js';
import { PRUNED_ARCHIVE_INFIX, isTerminatingName } from './reclaim.js';
import { taskId } from './task-common.js';

// `archive prune` deletes for good, so it rather refuses than guesses: an archive is only deleted when it is named in a
// way that means this one now and later and leads to nothing else, when it is what it looks like, and when nothing works
// on it.

const DELETE_PROTECTED = '--delete-protected';

/** Why an archive is not deleted. Only the last one can be answered with an option. */
export type PruneProblemReason =
  | 'not-found' | 'slug' | 'inside-path' | 'path-elsewhere'
  | 'not-in-archive' | 'no-manifest' | 'manifest-unreadable' | 'id-mismatch'
  | 'task-active' | 'lock-held' | 'hook-running'
  | 'requires-delete-protected';

const DELETED = 'The archive of this task has been deleted already.';

// How long after its operation an `end` can still be writing its command log.
const END_LOG_MS = 60_000;

const BLOCKING: ReadonlySet<PruneProblemReason> = new Set(['task-active', 'lock-held', 'hook-running', 'requires-delete-protected']);

export type PruneProblem = {
  /** What was given, for an input that names no archive. */
  input?: string;
  id?: string;
  reason: PruneProblemReason;
  message: string;
  [detail: string]: unknown;
} & Partial<SubcodeDetails>;

export interface ArchivePruneOptions {
  execute?: boolean;
  deleteProtected?: boolean;
  sizeLimits?: ArchiveSizeLimits;
}

export interface PrunedArchive extends Omit<ArchiveItem, 'protected'> {
  protected: ProtectedContent[];
  size: ArchiveSize;
  /** The options that `--execute` needs to delete it. */
  requires: string[];
}

export interface ArchivePruneResult {
  [key: string]: unknown;
  dryRun: boolean;
  archives: PrunedArchive[];
  /** Only with `--execute`: the ids of the archives that are gone. */
  removed?: string[];
}

interface FailedPrune {
  id: string;
  archiveRoot: string;
  /** Where what is left of it may be, when the deletion had begun; null when the archive is as it was. */
  leftover: string | null;
  error: ErrorFields;
}

// The file or directory that a path leads to now, null when there is none. What cannot be looked at throws. The path is
// taken as the system takes it: `link/..` is the parent of what the link leads to, which is not what is left of the text.
async function fileAt(given: string): Promise<BigIntStats | null> {
  try {
    return await fs.stat(given, { bigint: true });
  } catch (error) {
    // A link that leads nowhere is still something.
    if (await mayBeThere(given)) {
      throw error;
    }
    return null;
  }
}

async function isSameFile(left: string, right: string): Promise<boolean> {
  const [first, second] = [await fileAt(left), await fileAt(right)];
  return first !== null && first.dev === second?.dev && first.ino === second.ino;
}

// Whether the input is about something other than the archive found for it, and what to say then. A name that was given
// for one directory must never delete another one that has the same id, as in a copy of an agent root.
async function elsewhere(root: string, input: string, { archiveRoot }: ArchivedTask, given: ArchivePath | null): Promise<string | null> {
  const here = `To delete ${archiveRoot}, pass its id`;
  try {
    // The index says where the root was when the task ended. While that root is still there, this one is a copy of it.
    if (given?.formerRoot && await fileAt(given.formerRoot) && !(await isSameFile(given.formerRoot, root))) {
      return `This is a path in another agent root, ${given.formerRoot}, which is still there. To delete something in that root, pass it as --root. ${here}.`;
    }
    if (await fileAt(input) === null) {
      // The former path of a task leads nowhere, and neither does a plain name. The path of an archive leads to it.
      return given?.base === 'archive' && given.formerRoot === null ? `This path does not lead to the archive. ${here}.` : null;
    }
    return await isSameFile(input, archiveRoot) || (given !== null && given.formerRoot === null && given.inside !== '')
      ? null
      : `This leads to something else, ${await fs.realpath(input)}. If that is an archive of another agent root, pass that root as --root. ${here}${given === null ? ' in another working directory' : ''}.`;
  } catch (error) {
    return `It cannot be looked up whether this leads to something else (${(error as Error).message}). ${here}.`;
  }
}

// The archive that an input names, or what is wrong with it. The input is taken as it is, without trimming it.
async function selectOne(root: string, input: string): Promise<{ id: string; elsewhere?: PruneProblem } | PruneProblem> {
  const { selector, tasks, path: given, deleted } = await selectArchives(root, input);
  const [task] = tasks;
  if (!task) {
    return {
      input,
      reason: 'not-found',
      message: deleted.length > 0 ? DELETED : 'No archive has this id, directory name or path.',
      ...subcodeDetails(SUBCODES.taskNotFound, false)
    };
  }
  if (selector === 'slug') {
    return { input, reason: 'slug', message: 'This is a slug, which several ended tasks can have, today or later. Pass the id.', ids: tasks.map(({ id }) => id) };
  }
  const ids = [task.id];
  const message = await elsewhere(root, input, task, given);
  const problem: PruneProblem | null = message === null ? null : { input, reason: 'path-elsewhere', message, ids };
  if (problem && given?.formerRoot) {
    return problem;
  }
  if (given && given.inside !== '') {
    return { input, reason: 'inside-path', message: 'This is a path inside of a task or an archive. Only a whole archive can be deleted.', ids };
  }
  // The directory of a task has its id at the end of its name. Without it, only a line of the index would say which
  // archive is meant.
  if (given && !(given.base === 'archive' ? given.name === task.id : given.name.endsWith(`-${task.id}`))) {
    return { input, reason: 'not-found', message: 'This path does not have the id of a task in it, so it does not prove which archive is meant. Pass the id.', ids, ...subcodeDetails(SUBCODES.taskNotFound, false) };
  }
  return { id: task.id, ...(problem ? { elsewhere: problem } : {}) };
}

// The task in tasks/ with the id of an archive, which an `end` leaves that was interrupted between its two renames: the
// archive can then have the only copy of the files that it moved out of the task. The name alone is enough, because the
// manifest may not be readable.
async function activeTaskWithId(root: string, id: string): Promise<string | null> {
  const { tasks } = rootPaths(root);
  for (const name of (await mayBeThere(tasks)) ? await fs.readdir(tasks) : []) {
    const taskRoot = path.join(tasks, name);
    if (!isTerminatingName(name) && (name.endsWith(`-${id}`) || await readManifestIf(taskRoot, (task) => task.id === id).catch(() => null))) {
      return taskRoot;
    }
  }
  return null;
}

// What is wrong with the directory itself, or null for a real archive of a task with this id.
async function directoryProblem(root: string, { id, archiveRoot, manifest, error }: FullArchive): Promise<PruneProblem | null> {
  const expected = path.join(await fs.realpath(rootPaths(root).archive), id);
  if ((await fs.lstat(archiveRoot)).isSymbolicLink() || (await fs.realpath(archiveRoot)) !== expected) {
    return { id, reason: 'not-in-archive', message: `${archiveRoot} is a symbolic link or lies elsewhere. Only a directory in archive/ itself is deleted.` };
  }
  if (!(await mayBeThere(path.join(archiveRoot, manifestRelativePath)))) {
    return { id, reason: 'no-manifest', message: `${archiveRoot} has no manifest, so it is no archive of a task. Delete it by hand if you know what it is.` };
  }
  if (!manifest) {
    return { id, reason: 'manifest-unreadable', message: `The manifest of ${archiveRoot} cannot be read, so it does not prove which task this is. Look at the directory and delete it by hand.`, error };
  }
  return manifest.task.id === id ? null : {
    id, reason: 'id-mismatch', message: `The manifest of ${archiveRoot} is that of another task, ${manifest.task.id}. Look at the directory and delete it by hand.`, manifestId: manifest.task.id
  };
}

// The process of the `end` that has just ended the task, while it is still there: it writes its command log into the
// archive after it has released its locks. An older operation says nothing, because its PID may be another process now.
async function endingProcess(root: string, id: string, slug: string): Promise<number | null> {
  const operation = await latestHookOperation(root, slug);
  const recent = operation?.manifest.task.id === id && Date.now() - Date.parse(operation.updatedAt) < END_LOG_MS;
  return recent && operation.pid !== process.pid && processAlive(operation.pid) ? operation.pid : null;
}

// What keeps the archive from being deleted now. `end` goes on writing into it after its commit point, under these two
// locks, and a workspace.destroy.after Hook may still read it. `ownLocks`: this process holds them.
async function activityProblems(root: string, id: string, slug: string, ownLocks: boolean): Promise<PruneProblem[]> {
  const problems: PruneProblem[] = [];
  const taskRoot = await activeTaskWithId(root, id);
  if (taskRoot !== null) {
    problems.push({ id, reason: 'task-active', message: `There is still an active task with this id, ${taskRoot}, so the archive may hold the only copy of files that an interrupted end moved out of it.`, taskRoot });
  }
  const owner = ownLocks ? undefined : (await listHookLocks(root)).find((lock) => [id, `operation:${slug}`].includes(lock.taskId) && processAlive(lock.pid));
  const pid = owner?.pid ?? await endingProcess(root, id, slug);
  if (pid !== null) {
    problems.push({ id, reason: 'lock-held', message: `A running process (PID ${pid}) works on the task, such as the end that wrote this archive. Run the command again once it has finished.`, pid, ...subcodeDetails(SUBCODES.lockHeld, true) });
  }
  const runs = await unfinishedRuns(root, id);
  if (runs.length > 0) {
    const endsByItself = runs.every(runEndsByItself);
    problems.push({
      id, reason: 'hook-running', runIds: runs.map((run) => run.id),
      message: endsByItself
        ? `Hooks of the task still run and may read the archive. Wait for each run with \`${cliName()} hooks wait <run-id> --json\`.`
        : `Hook runs of the task have not finished and do not end by themselves. Inspect each with \`${cliName()} hooks status <run-id> --json\` and record the outcome with \`${cliName()} hooks resolve <run-id> --note <evidence> --execute --json\`.`,
      ...subcodeDetails(SUBCODES.hookRunning, endsByItself)
    });
  }
  return problems;
}

interface Inspected {
  archive: FullArchive;
  contents: ProtectedContent[];
  problems: PruneProblem[];
}

async function inspect(root: string, id: string, indexed: ArchiveIndexEntry | null, options: ArchivePruneOptions, ownLocks = false): Promise<Inspected> {
  const archive = await readArchive(root, id, indexed);
  const inspected = await inspectArchive(root, archive, options, ownLocks).catch((error: unknown) => ({ error }));
  // Another `archive prune` can delete it meanwhile. Whatever was seen of it then, or failed, says nothing.
  if (!(await mayBeThere(archive.archiveRoot))) {
    return { archive, contents: [], problems: [{ id, reason: 'not-found', message: DELETED, ...subcodeDetails(SUBCODES.taskNotFound, false) }] };
  }
  if ('error' in inspected) {
    throw inspected.error;
  }
  return { archive, ...inspected };
}

async function inspectArchive(root: string, archive: FullArchive, options: ArchivePruneOptions, ownLocks: boolean): Promise<Omit<Inspected, 'archive'>> {
  const { id } = archive;
  const problem = await directoryProblem(root, archive);
  if (problem) {
    return { contents: [], problems: [problem] };
  }
  const problems = await activityProblems(root, id, archive.manifest!.task.slug, ownLocks);
  const contents = await protectedContents(archive.archiveRoot);
  if (contents.length > 0 && options.execute && !options.deleteProtected) {
    problems.push({ id, reason: 'requires-delete-protected', message: `The archive holds what may be the only copy of work, so it is only deleted with ${DELETE_PROTECTED}.`, protected: contents });
  }
  return { contents, problems };
}

/** `kept` says what was not deleted: other archives can be gone already when the last look at one finds something. */
function refusal(problems: PruneProblem[], kept: string): CliError {
  // One error has one subcode: that of the first problem, when it is that of all of them, or when all of them pass by
  // themselves, so that a caller knows to try again.
  const [{ subcode }] = problems;
  const retryable = problems.every((problem) => problem.retryable === true);
  const details = {
    problems,
    ...(subcode !== undefined && (retryable || problems.every((problem) => problem.subcode === subcode)) ? subcodeDetails(subcode, retryable) : {})
  };
  const hint = `${kept} details.problems has every reason.${problems.some((problem) => problem.reason === 'requires-delete-protected')
    ? ` Look at what each archive holds, and pass ${DELETE_PROTECTED} only when none of it is needed any more: there is no way back.` : ''}`;
  return problems.every((problem) => BLOCKING.has(problem.reason))
    ? blockingError('Archives cannot be deleted now.', hint, details)
    : validationError('The archives to delete are not valid.', hint, details);
}

// The rename ends the archive: from then on no command lists it, and what an interrupted deletion leaves is for `gc`.
// Both locks are held for the last look and the rename, in the order of `end`, and not while the disk is freed.
async function deleteArchive(root: string, { id, archiveRoot, manifest, indexed }: FullArchive, options: ArchivePruneOptions, leftover: string): Promise<void> {
  const releaseOperation = await acquireHookWorkspaceLock(root, `operation:${manifest!.task.slug}`, archiveRoot);
  try {
    const releaseWorkspace = await acquireHookWorkspaceLock(root, id, archiveRoot, null, { recoverTeardown: true });
    try {
      const { problems } = await inspect(root, id, indexed, options, true);
      if (problems.length > 0) {
        throw refusal(problems, 'This archive was not deleted.');
      }
      await fs.rename(archiveRoot, leftover);
    } finally {
      await releaseWorkspace();
    }
  } finally {
    await releaseOperation();
  }
  await removeTree(leftover);
}

/** `archive prune`: deletes the named archives, all of which are checked before the first one is touched. */
export async function pruneArchives(root: string, inputs: string[], options: ArchivePruneOptions = {}): Promise<ArchivePruneResult> {
  if (inputs.length === 0) {
    throw validationError('archive prune requires the archives to delete.', `Name each one by its id. \`${cliName()} archive ls --json\` lists them; there is no option to delete all of them or the old ones.`);
  }
  const ids = new Set<string>();
  const misleading: PruneProblem[] = [];
  const problems: PruneProblem[] = [];
  for (const input of inputs) {
    const selected = await selectOne(root, input);
    if ('reason' in selected) {
      problems.push(selected);
    } else {
      ids.add(selected.id);
      misleading.push(...(selected.elsewhere ? [selected.elsewhere] : []));
    }
  }
  const index = indexById(await readArchiveIndex(root));
  const inspected: Inspected[] = [];
  for (const id of ids) {
    const found = await inspect(root, id, index.get(id) ?? null, options);
    inspected.push(found);
    problems.push(...found.problems);
    // What is at the former path of an active task is that task, which is the better reason.
    if (!found.problems.some((problem) => problem.reason === 'task-active')) {
      problems.push(...misleading.filter((problem) => (problem.ids as string[]).includes(id)));
    }
  }
  if (problems.length > 0) {
    throw refusal(problems, 'Nothing was deleted.');
  }
  const measure = archiveMeter(options.sizeLimits);
  const archives: PrunedArchive[] = [];
  for (const { archive, contents } of inspected) {
    archives.push({ ...await archiveItem(archive), protected: contents, size: withoutLargest(measure(archive.archiveRoot)), requires: contents.length > 0 ? [DELETE_PROTECTED] : [] });
  }
  if (!options.execute) {
    return { dryRun: true, archives };
  }
  const removed: string[] = [];
  const failures: Array<{ failure: CliError; entry: FailedPrune }> = [];
  for (const { archive } of inspected) {
    const { id, archiveRoot } = archive;
    const leftover = `${archiveRoot}${PRUNED_ARCHIVE_INFIX}${Date.now()}-${taskId()}`;
    try {
      await deleteArchive(root, archive, options, leftover);
      removed.push(id);
    } catch (error) {
      // A `gc` that runs at the same time can remove the renamed archive first. It is gone, and that is what counts.
      if (!(await mayBeThere(archiveRoot)) && !(await mayBeThere(leftover))) {
        removed.push(id);
        continue;
      }
      const untouched = await fs.lstat(archiveRoot).then(() => true, () => false);
      failures.push({ failure: asCliError(error), entry: { id, archiveRoot, leftover: untouched ? null : leftover, error: errorFields(error) } });
    }
  }
  const result = { dryRun: false, archives, removed };
  const [first] = failures;
  if (!first) {
    return result;
  }
  // Every archive was attempted, and what was deleted is gone, so the error has the whole result, as that of cache gc.
  const failed = failures.map(({ entry }) => entry);
  throw new CliError(
    first.failure.code,
    `archive prune --execute: ${failed.length} of ${archives.length} archive${archives.length === 1 ? '' : 's'} could not be deleted (${failed.map(({ id }) => id).join(', ')}); error.details holds the whole result.`,
    first.failure.exitCode,
    [
      ...(failed.some(({ leftover }) => leftover === null) ? ['An archive whose leftover is null is as it was: fix what its error says and run the command again for it.'] : []),
      ...(failed.some(({ leftover }) => leftover !== null) ? [`What is left of an archive whose deletion had begun is in its leftover, and no command lists it as an archive any more: fix what its error says, then \`${cliName()} gc --json\` removes it.`] : [])
    ].join(' '),
    { ...result, failed }
  );
}
