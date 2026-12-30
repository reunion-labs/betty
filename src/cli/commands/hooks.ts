import path from 'node:path';
import type { Command } from 'commander';
import { validationError } from '../../errors.js';
import { taskElsewhere } from '../../task-home.js';
import { resolveTask } from '../../task-resolver.js';
import { HOOK_EVENTS, planHooks, publicHookPlan, readRepoHookConfigs, readUserHookConfigs, type HookConfig, type HookEvent } from '../../hooks-config.js';
import { HOOK_STATUSES, listHookRuns, readRun, resolveHookRun, waitForHook, waitForTaskHooks } from '../../hooks-store.js';
import { selectHookRuns } from '../../hooks-status.js';
import { listHookLocks, unlockHookWorkspace } from '../../hooks-lock.js';
import { parseRetentionDays, pruneHookRecords } from '../../hooks-prune.js';
import { retryHook } from '../../hooks.js';
import { readHookOperation } from '../../hooks-operation-store.js';
import { resolveHookOperation } from '../../hooks-operation.js';
import { resolveActiveTask } from '../../locate.js';
import { readManifest } from '../../manifest.js';
import { action } from '../action.js';
import { collect, parseHookStatuses, parseLimit, parseTimeout } from '../options.js';
import { rootFrom } from '../root.js';
import type { CliRuntime } from '../runtime.js';

// The manifest id of the active task that `selector` names exactly (directory name, slug or id), or null.
async function activeTaskId(root: string, selector: string): Promise<string | null> {
  try {
    return (await readManifest((await resolveActiveTask(root, selector)).taskRoot)).task.id;
  } catch {
    return null;
  }
}

// The manifest id of the active task that `--task` names as other task commands do. A path can also name an ended task or
// one of another agent root, which has its runs: a list without them would look as if no Hook ran, or as if all had ended.
async function selectedTaskId(root: string, task: string): Promise<string> {
  const taskRoot = await resolveTask(root, task);
  const { id } = (await readManifest(taskRoot)).task;
  const elsewhere = await taskElsewhere(root, taskRoot, id);
  if (elsewhere) throw validationError(elsewhere.message, elsewhere.hint, elsewhere.details);
  return id;
}

// `hooks`: inspect and plan lifecycle Hooks, and observe, retry and resolve their durable runs, operations and locks.
export function registerHooks(program: Command, runtime: Required<CliRuntime>): void {
  const hooks = program.command('hooks').description('Inspect and manage durable local lifecycle Hook runs');
  hooks.command('inspect').description('Read and validate the lifecycle Hook configuration of a repo directory, or of the user when none is given')
    .argument('[repo-dir]', 'default: hooks.json and hooks.d/ in the user configuration directory')
    .action((repoDir: string | undefined) => action(program, runtime, 'hooks inspect', async () => {
      const describe = (config: HookConfig) => ({ configPath: config.configPath, digest: config.digest, hooks: config.hooks,
        ...(config.subdirectory !== undefined ? { subdirectory: config.subdirectory } : {}),
        resources: config.files.map((file) => ({ path: file.relativePath, bytes: file.contents.length, mode: file.mode })) });
      const result = (main: HookConfig | null | undefined, configs: HookConfig[]) => ({ ...(main ? describe(main) : { configPath: null, hooks: [] }), configs: configs.map(describe) });
      if (repoDir === undefined) {
        const { main, configs, integrationsDir, skipped } = await readUserHookConfigs();
        return { ...result(main, configs), integrationsDir, skipped };
      }
      const configs = await readRepoHookConfigs(path.resolve(repoDir));
      return result(configs.find((config) => config.subdirectory === undefined), configs);
    }, { implicitTaskLog: false }));
  hooks.command('plan').description('Show the Hooks that a lifecycle event would run for a task, read-only').argument('<task>')
    .requiredOption('--event <event>', `lifecycle event: ${HOOK_EVENTS.join(', ')}`)
    .action((task: string, opts: { event: string }) => action(program, runtime, 'hooks plan', async () => {
      if (!HOOK_EVENTS.includes(opts.event as HookEvent)) throw validationError('Unknown lifecycle Hook event.', undefined, { events: HOOK_EVENTS });
      const root = rootFrom(program);
      const taskRoot = await resolveTask(root, task);
      return { dryRun: true, event: opts.event, plan: publicHookPlan(await planHooks(root, taskRoot, await readManifest(taskRoot), opts.event as HookEvent)) };
    }, { implicitTaskLog: false }));
  hooks.command('status').description('Show one Hook run, or list the runs of a task (readiness is unverified)').argument('[run-id]')
    .option('--task-id <id>', 'list the runs of this exact manifest task id, also of an ended task')
    .option('--task <task>', 'the runs of an active task, named as other task commands name it (directory name, slug or id)')
    .option('--status <status>', `in a list, only the runs in this status, repeatable: ${HOOK_STATUSES.join(', ')}`, collect, [])
    .option('--limit <n>', 'in a list, only the newest n runs; total is their number without the limit')
    .action((id: string | undefined, opts: { taskId?: string; task?: string; status: string[]; limit?: string }) => action(program, runtime, 'hooks status', async () => {
      if (id && opts.taskId) throw validationError('Choose a run ID or --task-id.');
      if (opts.task !== undefined && (id || opts.taskId !== undefined)) throw validationError('Choose one of a run ID, --task-id or --task.');
      if (id && (opts.status.length > 0 || opts.limit !== undefined)) throw validationError('--status and --limit select from a list of runs and cannot be used with a run ID.');
      const statuses = parseHookStatuses(opts.status), limit = parseLimit(opts.limit);
      const root = rootFrom(program);
      if (id) return readRun(root, id);
      if (opts.task !== undefined) {
        return { ...selectHookRuns(await listHookRuns(root, await selectedTaskId(root, opts.task)), statuses, limit), readiness: 'unverified' };
      }
      const runs = await listHookRuns(root, opts.taskId);
      // --task-id is the exact manifest id, because runs outlive their task. A slug or directory name matches no run:
      // say so, rather than answer as if no Hook ran.
      const resolvedTaskId = opts.taskId && runs.length === 0 ? await activeTaskId(root, opts.taskId) : null;
      if (resolvedTaskId && resolvedTaskId !== opts.taskId) {
        return {
          ...selectHookRuns(runs, statuses, limit), readiness: 'unverified', resolvedTaskId,
          warning: `No Hook run has the task id ${opts.taskId}, which names the active task whose manifest id is ${resolvedTaskId}. --task-id takes the manifest id: use --task-id ${resolvedTaskId}, or --task ${opts.taskId}.`
        };
      }
      return { ...selectHookRuns(runs, statuses, limit), readiness: 'unverified' };
    }, { implicitTaskLog: false }));
  hooks.command('wait').description('Wait for a Hook run to finish and return it, or with --task for all runs of a task; a timeout does not cancel a Hook').argument('[run-id]')
    .option('--task <task>', 'wait until no Hook run of this active task is queued or running, and list its runs (directory name, slug or id)')
    .option('--timeout <seconds>', 'observation timeout; does not cancel the Hook', '600')
    .action((id: string | undefined, opts: { task?: string; timeout: string }) => action(program, runtime, 'hooks wait', async () => {
      const root = rootFrom(program), timeout = parseTimeout(opts.timeout);
      if (id !== undefined && opts.task === undefined) return waitForHook(root, id, timeout);
      if (id !== undefined || opts.task === undefined) throw validationError('Choose a run ID or --task.', 'Pass the ID of one Hook run, or --task <task> to wait for all runs of a task.');
      return { runs: await waitForTaskHooks(root, await selectedTaskId(root, opts.task), timeout), readiness: 'unverified' };
    }, { implicitTaskLog: false }));
  hooks.command('retry').description('Retry a failed Hook run explicitly, under an idempotency key').argument('<run-id>').requiredOption('--key <key>', 'idempotency key for this explicit retry')
    .option('--ack-unknown', 'accept possible duplicate effects of an interrupted run')
    .action((id: string, opts: { key: string; ackUnknown?: boolean }) => action(program, runtime, 'hooks retry', () => retryHook(rootFrom(program), id, opts.key, Boolean(opts.ackUnknown)), { implicitTaskLog: false }));
  hooks.command('resolve').description('Mark an interrupted Hook run resolved by hand; a read-only plan unless --execute').argument('<run-id>').requiredOption('--note <text>', 'evidence that no process still uses the workspace')
    .option('--execute', 'record manual resolution; this does not kill a process or undo effects')
    .action((id: string, opts: { note: string; execute?: boolean }) => action(program, runtime, 'hooks resolve', async () => ({
      dryRun: !opts.execute, run: await resolveHookRun(rootFrom(program), id, opts.note, Boolean(opts.execute))
    }), { implicitTaskLog: false }));
  hooks.command('operation').description('Show a durable Hook operation: its phase, frozen input and saved result').argument('<operation-id>')
    .action((id: string) => action(program, runtime, 'hooks operation', () => readHookOperation(rootFrom(program), id), { implicitTaskLog: false }));
  hooks.command('abandon').description('Release an interrupted operation after inspecting it; a read-only plan unless --execute').argument('<operation-id>').requiredOption('--note <text>', 'evidence that the interrupted operation and its effects have been inspected')
    .option('--execute', 'release the logical reservation without replay, cancellation, or rollback')
    .action((id: string, opts: { note: string; execute?: boolean }) => action(program, runtime, 'hooks abandon', async () => ({
      dryRun: !opts.execute, operation: await resolveHookOperation(rootFrom(program), id, opts.note, Boolean(opts.execute))
    }), { implicitTaskLog: false }));
  hooks.command('locks').description('List the Hook workspace locks with their owner, task, run and pid').action(() => action(program, runtime, 'hooks locks', async () => ({ locks: await listHookLocks(rootFrom(program)) }), { implicitTaskLog: false }));
  hooks.command('unlock').description('Remove a stale Hook workspace lock whose owner is dead; a read-only plan unless --execute')
    .requiredOption('--task-id <id>', 'manifest task id of the lock, as hooks locks reports it')
    .requiredOption('--lock-id <id>', 'exact lock id, as hooks locks reports it')
    .requiredOption('--note <text>', 'evidence that the interrupted operation and processes were inspected')
    .option('--execute', 'remove an exact stale lock; never kills or replays a process')
    .action((opts: { taskId: string; lockId: string; note: string; execute?: boolean }) => action(program, runtime, 'hooks unlock',
      () => unlockHookWorkspace(rootFrom(program), opts.taskId, opts.lockId, opts.note, Boolean(opts.execute)), { implicitTaskLog: false }));
  hooks.command('prune').description('Delete the Hook records of ended tasks past the retention; a read-only preview unless --execute').option('--older-than <days>', 'retain ended tasks with Hook activity within this many days', '30')
    .option('--execute', 'delete the listed records; default is a read-only preview')
    .action((opts: { olderThan: string; execute?: boolean }) => action(program, runtime, 'hooks prune',
      () => pruneHookRecords(rootFrom(program), parseRetentionDays(opts.olderThan), Boolean(opts.execute)), { implicitTaskLog: false }));
}
