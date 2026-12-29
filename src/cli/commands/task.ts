import type { Command } from 'commander';
import { parseRepoBackend } from '../../config.js';
import { addReposToTask, startTask, statusTask } from '../../task.js';
import { LIST_FIELDS, listSelectedTasks, parseListFields, parseMatch } from '../../task-list.js';
import { removeReposFromTask, restoreReposToTask } from '../../repo-removal.js';
import { resolveTask } from '../../task-resolver.js';
import { parseDepsMode } from '../../deps.js';
import { taskHookStatus } from '../../hooks-status.js';
import { nonCodeArtifacts } from '../../distribution.js';
import { action } from '../action.js';
import { inferTaskRoot } from '../command-log.js';
import { CONTEXT_OPTION_TEXT, collect, parseBaseRefs, parseHookExecutor, parseLimit, parseSeedPaths, readContextOptions, readInstructions } from '../options.js';
import { rootFrom } from '../root.js';
import type { CliRuntime } from '../runtime.js';

// `start`, `add-repo`, `remove-repo`, `restore-repo`, `ls` and `status`: create a task, change its repos, list and show tasks.
export function registerTaskCommands(program: Command, runtime: Required<CliRuntime>): void {
  program
    .command('start')
    .description('Create the task workspace for a slug, or resume the active task with that slug; --dry-run previews it')
    .argument('<slug>')
    .option('--repo <name>', 'repo name from registry', collect, [])
    .option('--business-repo <business/repo>', 'business repo selection in exact <business>/<repo> format', collect, [])
    .option('--business-all <business>', 'select every repo registered under one business', collect, [])
    .option('--no-repos', `compatibility alias: a start without --repo, --business-repo or --business-all already creates a workspace without repositories (${nonCodeArtifacts().join('/')}-only work)`)
    .option('--goal <text>', CONTEXT_OPTION_TEXT.goal)
    .option('--background <text>', CONTEXT_OPTION_TEXT.background)
    .option('--success-criteria <text>', 'success criterion', collect, [])
    .option('--known-fact <text>', 'known fact', collect, [])
    .option('--constraint <text>', 'constraint', collect, [])
    .option('--expected-output <text>', CONTEXT_OPTION_TEXT.expectedOutput)
    .option('--open-question <text>', 'open question', collect, [])
    .option('--context-file <path>', CONTEXT_OPTION_TEXT.contextFile)
    .option('--context-stdin', CONTEXT_OPTION_TEXT.contextStdin)
    .option('--task-type <type>', CONTEXT_OPTION_TEXT.taskType)
    .option('--instructions <text>', 'rules for this one task, as Markdown: every session reads them in AGENTS.md. In contrast, --constraint and --context-file go into context/current-task.md, which users and agents edit as the work goes on')
    .option('--instructions-file <path>', 'read the --instructions text from a UTF-8 Markdown file')
    .option('--workspace-name <name>', CONTEXT_OPTION_TEXT.workspaceName)
    .option('--base-ref <repo=ref>', 'override the base ref for one repo in this task', collect, [])
    .option('--seed-path <repo=directory>', 'seed the mirror of one repo from a local clone, only when the mirror does not exist yet', collect, [])
    .option('--repo-backend <backend>', 'repo backend for new full-checkout task repos: worktree, or dangerously-cursor-source (deprecated)')
    .option('--deps <mode>', 'deprecated: only off is accepted; use explicit lifecycle Hooks')
    .option('--hook-executor <executor>', 'explicit caller or runner execution for synchronous prompt Hooks')
    .option('--confirm <token>', 'confirm that the caller prompts returned with this token were performed')
    .option('--dry-run', 'show the creation plan without mutation or Hook execution')
    .option(
      '--no-refresh-local',
      'skip the pre-start git fetch + ff-only merge on selected full checkout local_path worktrees (default: refresh enabled)'
    )
    .action((slug: string, opts: Record<string, unknown>) => {
      return action(program, runtime, 'start', async (ctx) => {
        const instructions = await readInstructions(opts);
        const result = await startTask(
          rootFrom(program),
          slug,
          opts.repo as string[],
          await readContextOptions(opts, runtime.stdin),
          {
            deps: opts.deps ? parseDepsMode(opts.deps) : undefined,
            depsExplicit: typeof opts.deps === 'string',
            hookExecutor: parseHookExecutor(opts.hookExecutor),
            confirm: opts.confirm as string | undefined,
            dryRun: Boolean(opts.dryRun),
            repoBackend: opts.repoBackend ? parseRepoBackend(opts.repoBackend) : undefined,
            refreshLocal: opts.refreshLocal !== false,
            businessRepoPairs: opts.businessRepo as string[],
            businessAllNames: opts.businessAll as string[],
            noRepos: opts.repos === false,
            instructions,
            seedPaths: parseSeedPaths(opts.seedPath as string[] | undefined)
          }
        );
        // Every result, a dry run's too, has a taskRoot; a failure throws.
        ctx.setTaskRoot(inferTaskRoot(result)!);
        return result;
      }, { implicitTaskLog: !opts.dryRun });
    });

  program
    .command('add-repo')
    .description('Add registered repos to an existing task workspace')
    .argument('<task>')
    .option('--repo <name>', 'repo name from registry', collect, [])
    .option('--business-repo <business/repo>', 'business repo selection in exact <business>/<repo> format', collect, [])
    .option('--business-all <business>', 'select every repo registered under one business', collect, [])
    .option('--base-ref <repo=ref>', 'override the base ref for one newly added repo', collect, [])
    .option('--seed-path <repo=directory>', 'seed the mirror of one repo from a local clone, only when the mirror does not exist yet', collect, [])
    .option('--repo-backend <backend>', 'repo backend for newly added full-checkout task repos: worktree, or dangerously-cursor-source (deprecated)')
    .option('--deps <mode>', 'deprecated: only off is accepted; use explicit lifecycle Hooks')
    .option('--hook-executor <executor>', 'explicit caller or runner execution for synchronous prompt Hooks')
    .option('--dry-run', 'show the creation plan without mutation or Hook execution')
    .option(
      '--no-refresh-local',
      'skip the pre-add git fetch + ff-only merge on newly selected full checkout local_path worktrees (default: refresh enabled)'
    )
    .action((task: string, opts: Record<string, unknown>) => {
      return action(program, runtime, 'add-repo', async (ctx) => {
        const root = rootFrom(program);
        const taskRoot = await resolveTask(root, task);
        ctx.setTaskRoot(taskRoot);
        return addReposToTask(
          root,
          taskRoot,
          opts.repo as string[],
          {
            baseRefs: parseBaseRefs(opts.baseRef as string[] | undefined)
          },
          {
            deps: opts.deps ? parseDepsMode(opts.deps) : undefined,
            depsExplicit: typeof opts.deps === 'string',
            hookExecutor: parseHookExecutor(opts.hookExecutor),
            dryRun: Boolean(opts.dryRun),
            repoBackend: opts.repoBackend ? parseRepoBackend(opts.repoBackend) : undefined,
            refreshLocal: opts.refreshLocal !== false,
            businessRepoPairs: opts.businessRepo as string[],
            businessAllNames: opts.businessAll as string[],
            seedPaths: parseSeedPaths(opts.seedPath as string[] | undefined)
          }
        );
      }, { implicitTaskLog: !opts.dryRun });
    });

  program
    .command('remove-repo')
    .description('Remove repos from an existing task workspace, keeping a restore point (no lifecycle Hooks run)')
    .argument('<task>')
    .option('--repo <name>', 'repo name in the task manifest', collect, [])
    .option('--force', 'remove a repo that has uncommitted, untracked or unpushed work, keeping that work in the restore point')
    .option('--dry-run', 'show the removal plan and blockers without changing anything')
    .action((task: string, opts: Record<string, unknown>) => {
      return action(program, runtime, 'remove-repo', async (ctx) => {
        const root = rootFrom(program);
        const taskRoot = await resolveTask(root, task);
        ctx.setTaskRoot(taskRoot);
        return removeReposFromTask(root, taskRoot, opts.repo as string[], {
          force: Boolean(opts.force),
          dryRun: Boolean(opts.dryRun)
        });
      }, { implicitTaskLog: !opts.dryRun });
    });

  program
    .command('restore-repo')
    .description('Restore repos removed with remove-repo from their restore points (no lifecycle Hooks run)')
    .argument('<task>')
    .option('--repo <name>', 'repo name that has a restore point', collect, [])
    .option('--restore-point <id>', 'restore this point instead of the latest one (needs exactly one --repo)')
    .option('--dry-run', 'show the restore steps without changing anything')
    .action((task: string, opts: Record<string, unknown>) => {
      return action(program, runtime, 'restore-repo', async (ctx) => {
        const root = rootFrom(program);
        const taskRoot = await resolveTask(root, task);
        ctx.setTaskRoot(taskRoot);
        return restoreReposToTask(root, taskRoot, opts.repo as string[], {
          dryRun: Boolean(opts.dryRun),
          restorePointId: opts.restorePoint as string | undefined
        });
      }, { implicitTaskLog: !opts.dryRun });
    });

  program
    .command('ls')
    .description('List tasks')
    .option('--match <text>', 'only tasks whose directory name, slug or workspace name contains the text, in any case')
    .option('--parent <task>', 'only the direct child tasks of this active task, named by its directory name, slug or id')
    .option('--limit <n>', 'only the n newest tasks, newest first')
    .option('--fields <names>', `only the named fields, in the order they are named, separated by commas; any of ${LIST_FIELDS.join(', ')}`)
    .action((opts: { match?: string; parent?: string; limit?: string; fields?: string }) => {
      return action(program, runtime, 'ls', async () =>
        listSelectedTasks(rootFrom(program), { match: parseMatch(opts.match), parent: opts.parent, limit: parseLimit(opts.limit), fields: parseListFields(opts.fields) }));
    });

  program.command('status').description('Show the paths, branch, HEAD, dirty files and origin of each repo of a task, and its latest Hook runs').argument('<task>').action((task: string) => {
    return action(
      program,
      runtime,
      'status',
      async () => {
        const root = rootFrom(program);
        const taskRoot = await resolveTask(root, task);
        const status = await statusTask(taskRoot);
        return { ...status, hooks: await taskHookStatus(root, taskRoot, status.task.id) };
      },
      { implicitTaskLog: false }
    );
  });
}
