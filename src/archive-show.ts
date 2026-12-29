import path from 'node:path';
import { indexById, readArchiveIndex, selectArchives, type ArchiveSelection } from './archived-tasks.js';
import { archiveItem, archiveMeter, mayBeThere, protectedContents, readArchive, type ArchiveItem, type ArchiveSizeLimits, type FullArchive } from './archive-store.js';
import type { TreeSize } from './context-size.js';
import { cliName } from './distribution.js';
import { SUBCODES, subcodeDetails } from './error-subcodes.js';
import { configError, type CliError } from './errors.js';
import { manifestRelativePath } from './manifest.js';
import { shellWord } from './shell.js';
import { END_RECORD_FILE } from './task-end-record.js';
import { taskSurfaceFiles } from './task-end-plan.js';
import { resolveTask } from './task-resolver.js';

/** A repo of an ended task; null for what is not known. */
export interface ArchivedRepo {
  name: string;
  /** Relative to the task root. */
  path: string | null;
  taskBranch: string | null;
  /** The branch and the commit that were checked out at the end. */
  branch: string | null;
  head: string | null;
  /** The commit that the task branch started from. */
  baseSha: string | null;
  hasUnpushedCommits: boolean | null;
}

export interface ArchiveShowResult extends Omit<ArchiveItem, 'repos'> {
  [key: string]: unknown;
  parentId: string | null;
  repos: ArchivedRepo[] | null;
  /** Absolute paths, null for what is not there. */
  paths: Record<'context' | 'currentTask' | 'manifest' | 'agents' | 'endRecord', string | null>;
  bundles: string[];
  size: TreeSize;
  /** For a path inside the former task or the archive: where that is now. */
  file: { path: string; archivedPath: string | null } | null;
}

// end-record.json has what the checkouts were at the end; the manifest only what they started from.
function archivedRepos({ manifest, repoNames, endRecord }: FullArchive): ArchivedRepo[] | null {
  const recorded = new Map(endRecord?.repos.map((repo) => [repo.name, repo]));
  return repoNames && repoNames.map((name) => {
    const [atEnd, repo] = [recorded.get(name), manifest?.repos[name]];
    return {
      name,
      path: atEnd?.path ?? repo?.path ?? null,
      taskBranch: atEnd?.task_branch ?? repo?.task_branch ?? null,
      branch: atEnd?.branch ?? null,
      head: atEnd?.head ?? null,
      baseSha: atEnd?.base_ref_resolved_sha ?? repo?.base_ref_resolved_sha ?? null,
      hasUnpushedCommits: atEnd?.has_unpushed_commits ?? null
    };
  });
}

const isWithin = (file: string, directory: string) => file === directory || file.startsWith(`${directory}/`);

// Where `end` put a file of the task: context/ and the generated files stay where they were, a protected file of a repo
// goes to protected-untracked/<repo>/, and anything else in the task root to task-files/.
function archivedLocation(file: string, { manifest }: FullArchive, repos: ArchivedRepo[] | null): string {
  const surfaces = manifest ? taskSurfaceFiles(manifest) : ['AGENTS.md', 'CLAUDE.md', '.cursor/rules/task-context.mdc'];
  if (isWithin(file, 'context') || surfaces.some((surface) => isWithin(surface, file))) {
    return file;
  }
  const repo = repos?.find((candidate) => candidate.path !== null && isWithin(file, candidate.path));
  return repo ? path.posix.join('protected-untracked', repo.name, file.slice(repo.path!.length)) : path.posix.join('task-files', file);
}

// What to say about an input that names no archive: the task is active, its archive has been deleted, or neither.
async function notFoundError(root: string, input: string, { deleted }: ArchiveSelection): Promise<CliError> {
  const cli = cliName();
  const active = await resolveTask(root, input).catch(() => null);
  const [latest] = deleted;
  const hint = active !== null
    ? `This task has not ended: \`${cli} status ${shellWord(path.basename(active))} --json\` shows it.`
    : latest !== undefined
      ? `The task has ended${latest.endedAt === null ? '' : ` at ${latest.endedAt}`} and is in archive/index.jsonl, but its archive has been deleted since: there is no directory archive/${latest.id} any more.`
      : `Pass the id, the slug, the directory name task-<slug>-<id> or the former path of an ended task. \`${cli} archive ls --match <text> --json\` searches them.`;
  return configError(`Archived task not found: ${input}`, hint, {
    input,
    ...(active === null ? {} : { taskRoot: active }),
    ...(deleted.length === 0 ? {} : { deleted: deleted.map(({ id, slug, endedAt }) => ({ id, slug, endedAt })) }),
    ...subcodeDetails(SUBCODES.taskNotFound, false)
  });
}

/** `archive show`: one ended task, and where a file of it is now. */
export async function showArchive(root: string, input: string, sizeLimits: ArchiveSizeLimits = {}): Promise<ArchiveShowResult> {
  const wanted = input.trim();
  if (!wanted) {
    throw configError('Task argument is required.', 'Pass the id, slug, directory name or former path of an ended task.', { input });
  }
  const selection = await selectArchives(root, wanted);
  const [task, ...others] = selection.tasks;
  if (!task) {
    throw await notFoundError(root, wanted, selection);
  }
  if (others.length > 0) {
    throw configError(
      `Ambiguous archived task: ${wanted}`,
      `Several ended tasks had this slug. Pass the id of one: details.archived lists the most recent ones, newest first, and \`${cliName()} archive ls --match ${shellWord(wanted)} --json\` all of them.`,
      { input: wanted, archived: selection.tasks, ...subcodeDetails(SUBCODES.taskAmbiguous, false) }
    );
  }
  const archive = await readArchive(root, task.id, indexById(await readArchiveIndex(root)).get(task.id) ?? null);
  const { archiveRoot, manifest } = archive;
  const { repos: _names, error, ...item } = await archiveItem(archive);
  const repos = archivedRepos(archive);
  const there = async (relative: string) => {
    const target = path.join(archiveRoot, relative);
    return (await mayBeThere(target)) ? target : null;
  };
  const { path: given } = selection;
  return {
    ...item,
    parentId: manifest?.task.parent_id ?? null,
    repos,
    paths: {
      context: await there('context'),
      currentTask: await there('context/current-task.md'),
      manifest: await there(manifestRelativePath),
      agents: await there('AGENTS.md'),
      endRecord: await there(END_RECORD_FILE)
    },
    bundles: (await protectedContents(archiveRoot)).find((content) => content.kind === 'unpushed')?.items ?? [],
    size: archiveMeter(sizeLimits)(archiveRoot),
    file: given && given.inside !== '' ? { path: given.inside, archivedPath: await there(given.base === 'archive' ? given.inside : archivedLocation(given.inside, archive, repos)) } : null,
    ...(error === undefined ? {} : { error })
  };
}
