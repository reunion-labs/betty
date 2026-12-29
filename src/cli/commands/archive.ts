import type { Command } from 'commander';
import { listArchives, type ArchiveListOptions } from '../../archive-list.js';
import { pruneArchives } from '../../archive-prune.js';
import { showArchive } from '../../archive-show.js';
import { validationError } from '../../errors.js';
import { parseMatch } from '../../task-list.js';
import { action } from '../action.js';
import { parseLimit } from '../options.js';
import { rootFrom } from '../root.js';
import type { CliRuntime } from '../runtime.js';

function parseSort(value: string): ArchiveListOptions['sort'] {
  if (value !== 'ended' && value !== 'size') {
    throw validationError('Invalid --sort value.', 'Use ended (newest first, the default) or size (largest first).', { value });
  }
  return value;
}

// `archive`: the ended tasks in archive/. implicitTaskLog: false: the results name archives, and an ended task gets no
// more command logs.
export function registerArchive(program: Command, runtime: Required<CliRuntime>): void {
  const archive = program.command('archive').description('Find, inspect and delete the archives of ended tasks');
  archive
    .command('ls')
    .description('List the archives of ended tasks, the most recently ended first, read-only')
    .option('--match <text>', 'only those with this text in the id, slug, task directory name or workspace name, in any case')
    .option('--repo <name>', 'only those of tasks that had this repo')
    .option('--sort <order>', 'ended (newest first, the default) or size (largest first, includes --size)')
    .option('--size', 'measure each listed archive, which can take a while')
    .option('--limit <n>', 'only the first n')
    .action((opts: { match?: string; repo?: string; sort?: string; size?: boolean; limit?: string }) => {
      return action(program, runtime, 'archive ls', async () => listArchives(rootFrom(program), {
        match: opts.match === undefined ? undefined : parseMatch(opts.match),
        repo: opts.repo,
        sort: opts.sort === undefined ? undefined : parseSort(opts.sort),
        size: opts.size,
        limit: parseLimit(opts.limit)
      }), { implicitTaskLog: false });
    });
  archive
    .command('show')
    .description('Show what an ended task left and where a file of it is now, read-only')
    .argument('<task>', 'id, slug, directory name task-<slug>-<id>, former path of the task or of a file in it, or path in archive/')
    .action((task: string) => action(program, runtime, 'archive show', () => showArchive(rootFrom(program), task), { implicitTaskLog: false }));
  archive
    .command('prune')
    .description('Delete the named archives for good; without --execute it only previews')
    .argument('[tasks...]', 'id, directory name task-<slug>-<id>, former task path or archive path of each; no slug')
    .option('--execute', 'delete them, after all of them have been checked')
    .option('--delete-protected', 'also delete archives that hold what may be the only copy of work: unpushed commits, protected untracked files, files of the task root, restore points')
    .action((tasks: string[], opts: { execute?: boolean; deleteProtected?: boolean }) => action(program, runtime, 'archive prune',
      () => pruneArchives(rootFrom(program), tasks, { execute: Boolean(opts.execute), deleteProtected: Boolean(opts.deleteProtected) }), { implicitTaskLog: false }));
}
