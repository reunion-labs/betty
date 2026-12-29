import type { Command } from 'commander';
import { childStatus } from '../../child-status.js';
import { createChildTask, returnChildResults } from '../../child.js';
import { action } from '../action.js';
import { inferTaskRoot } from '../command-log.js';
import { CONTEXT_OPTION_TEXT, collect, parseHookExecutor, readContextOptions } from '../options.js';
import { rootFrom } from '../root.js';
import type { CliRuntime } from '../runtime.js';

// `child`: create one-level child tasks from a parent task, compare them with it and hand their results back.
export function registerChild(program: Command, runtime: Required<CliRuntime>): void {
  const child = program.command('child').description('Create one-level child tasks from a parent task and hand their results back');
  child
    .command('create')
    .description('Create a child task whose repos start at the exact commits of the parent checkouts')
    .argument('<parent>')
    .argument('<slug>')
    .option('--repo <name>', 'parent repo to include in the child task', collect, [])
    .option('--input <path>', 'file or directory inside the parent task context/ to copy into context/inherited/', collect, [])
    .option('--repo-local-file <repo=path>', 'Git-ignored file of a selected parent checkout to copy to the same path', collect, [])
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
    .option('--workspace-name <name>', CONTEXT_OPTION_TEXT.workspaceName)
    .option('--hook-executor <executor>', 'explicit caller or runner execution for synchronous prompt Hooks')
    .option('--confirm <token>', 'confirm that the caller prompts returned with this token were performed')
    .option('--dry-run', 'show the child creation plan without mutation or Hook execution')
    .action((parent: string, slug: string, opts: Record<string, unknown>) => {
      return action(program, runtime, 'child create', async (ctx) => {
        const result = await createChildTask(rootFrom(program), parent, slug, {
          repos: opts.repo as string[],
          inputs: opts.input as string[],
          repoLocalFiles: opts.repoLocalFile as string[],
          seed: await readContextOptions(opts, runtime.stdin),
          hookExecutor: parseHookExecutor(opts.hookExecutor),
          confirm: opts.confirm as string | undefined,
          dryRun: Boolean(opts.dryRun)
        });
        // Every result, a dry run's too, has a taskRoot; a failure throws.
        ctx.setTaskRoot(inferTaskRoot(result)!);
        return result;
      }, { implicitTaskLog: !opts.dryRun });
    });
  child
    .command('status')
    .description('Compare the commits of each repo of a child task with what the parent task has checked out now, read-only')
    .argument('<child>')
    .action((childTask: string) => action(program, runtime, 'child status', () => childStatus(rootFrom(program), childTask), { implicitTaskLog: false }));
  child
    .command('return')
    .description("Copy selected files from a child task's context/ into its parent's context/child-results/<child>/")
    .argument('<child>')
    .option('--path <path>', 'file or directory relative to the child task context/', collect, [])
    .option('--replace', 'replace destinations that an earlier return already created')
    .option('--dry-run', 'show the copy plan without copying')
    .action((childTask: string, opts: { path: string[]; replace?: boolean; dryRun?: boolean }) => {
      return action(program, runtime, 'child return', async (ctx) => {
        const result = await returnChildResults(rootFrom(program), childTask, opts.path, { replace: Boolean(opts.replace), dryRun: Boolean(opts.dryRun) });
        ctx.setTaskRoot((result.parent as { root: string }).root);
        return result;
      }, { implicitTaskLog: !opts.dryRun });
    });
}
