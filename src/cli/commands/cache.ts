import type { Command } from 'commander';
import { readRegistry, requireRepo } from '../../registry.js';
import { cacheGc, fetchRegisteredCache, inspectCache, rebuildCache, unlockCache } from '../../cache.js';
import { backgroundFill, poolStatus, prunePool, setPool } from '../../pool-admin.js';
import { fillPool } from '../../pool-fill.js';
import { action } from '../action.js';
import { rootFrom } from '../root.js';
import type { CliRuntime } from '../runtime.js';

// `cache` and `pool`: the mirror cache and the pre-warmed worktree pool of large repos.
export function registerCacheAndPool(program: Command, runtime: Required<CliRuntime>): void {
  const cache = program.command('cache').description('Manage mirror cache');
  cache
    .command('gc')
    .description("Report each mirror's loose objects and packs; --execute packs and repacks them without pruning any Git object")
    .argument('[repos...]', 'mirror names (default: every mirror in the cache)')
    .option('--execute', 'run git maintenance (loose-objects, incremental-repack) on each mirror under its lock (default: report only)')
    .action((repos: string[], opts: { execute?: boolean }) => {
      return action(program, runtime, 'cache gc', () => cacheGc(rootFrom(program), { repos, execute: Boolean(opts.execute) }));
    });
  cache.command('inspect').description('List the cached mirrors with their size, last fetch and the active tasks that use them').action(() => {
    return action(program, runtime, 'cache inspect', () => inspectCache(rootFrom(program)));
  });
  cache.command('fetch').description('Create or refresh the mirror of a registered repo').argument('<repo>').action((repoName: string) => {
    return action(program, runtime, 'cache fetch', async () => {
      const registry = await readRegistry(rootFrom(program));
      return fetchRegisteredCache(rootFrom(program), repoName, requireRepo(registry, repoName));
    });
  });
  cache
    .command('rebuild')
    .description('Rebuild the mirror of a registered repo; a preview unless --execute, refused while active worktrees use it')
    .argument('<repo>')
    .option('--execute', 'rebuild the mirror (default: preview only)')
    .action((repoName: string, opts: { execute?: boolean }) => {
      return action(program, runtime, 'cache rebuild', async () => {
        const registry = await readRegistry(rootFrom(program));
        return rebuildCache(rootFrom(program), repoName, requireRepo(registry, repoName), Boolean(opts.execute));
      });
    });
  cache
    .command('unlock')
    .description('Remove the stale lock of a repo mirror left by a dead process')
    .argument('<repo>')
    .option('--force', 'remove the lock even if the recorded owner pid is still alive')
    .action((repoName: string, opts: { force?: boolean }) => {
      return action(program, runtime, 'cache unlock', () =>
        unlockCache(rootFrom(program), repoName, { force: Boolean(opts.force) })
      );
    });

  const pool = program.command('pool').description('Manage the pre-warmed worktree pool of large repos');
  pool
    .command('status')
    .description('Show the pool of each repo: configuration, entries, disk use and the last fill')
    .argument('[repos...]', 'repo names (default: every repo with a pool)')
    .action((repos: string[]) => {
      return action(program, runtime, 'pool status', () => poolStatus(rootFrom(program), repos), { implicitTaskLog: false });
    });
  pool
    .command('set')
    .description('Configure the pool of a repo and start filling it')
    .argument('<repo>')
    .option('--depth <n>', 'ready entries to keep; 0 turns the pool off')
    .option('--base-ref <ref>', 'ref the pool follows (default: the repo base ref; "default" resets it)')
    .option('--max-size <size>', 'disk cap of the pool, such as 80g; required with a depth above 0')
    .option('--max-drift <percent>', 'largest share of tracked files an entry may differ from a task base, 1-100 (default 10; "default" resets it)')
    .option('--no-fill', 'do not start a background fill')
    .action((repo: string, opts: { depth?: string; baseRef?: string; maxSize?: string; maxDrift?: string; fill: boolean }) => {
      return action(
        program,
        runtime,
        'pool set',
        () => setPool(rootFrom(program), repo, { depth: opts.depth, baseRef: opts.baseRef, maxSize: opts.maxSize, maxDrift: opts.maxDrift }, { fill: opts.fill }),
        { implicitTaskLog: false }
      );
    });
  pool
    .command('fill')
    .description('Build, advance and trim the pool of each repo to its configuration')
    .argument('[repos...]', 'repo names (default: every repo with a pool)')
    .option('--background', 'start a detached worker per repo and return immediately')
    .action((repos: string[], opts: { background?: boolean }) => {
      return action(
        program,
        runtime,
        'pool fill',
        () => (opts.background ? backgroundFill(rootFrom(program), repos) : fillPool(rootFrom(program), repos)),
        { implicitTaskLog: false }
      );
    });
  pool
    .command('prune')
    .description('List, or with --execute remove, leftover and unusable pool entries')
    .argument('[repos...]', 'repo names (default: every repo with a pool)')
    .option('--all', 'remove the ready entries of a configured pool too')
    .option('--execute', 'remove (default: only list what would be removed)')
    .option('--reclaim-sync', 'wait for the disk to be freed before returning')
    .action((repos: string[], opts: { all?: boolean; execute?: boolean; reclaimSync?: boolean }) => {
      return action(program, runtime, 'pool prune', () => prunePool(rootFrom(program), repos, opts), { implicitTaskLog: false });
    });
}
