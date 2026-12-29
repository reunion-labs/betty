import path from 'node:path';
import type { Command } from 'commander';
import { cliName } from '../../distribution.js';
import { validationError } from '../../errors.js';
import { doctorTask, endTask } from '../../task.js';
import { previewTerminating, reapTerminating } from '../../reclaim.js';
import { doctorRoot } from '../../root-doctor.js';
import { resolveTask } from '../../task-resolver.js';
import { action } from '../action.js';
import { parseHookExecutor } from '../options.js';
import { rootFrom } from '../root.js';
import type { CliRuntime } from '../runtime.js';

// The drift checks of the core (`dirty`, `branch`, `base-ancestor`, and `origin` of a dangerously-cursor-source
// checkout); a checkout provider may add drift checks of its own, hence "such as".
const DRIFT_KINDS =
  'such as uncommitted changes, another branch, a base commit that HEAD no longer contains, or a source checkout whose origin is not the registered remote';

// A doctor whose failing checks are all drift leaves a usable workspace that no repair changes, which is the normal
// state while work is in progress, so the hint says that instead of asking for a repair (also after an execute, whose
// repairs leave drift alone). A plain doctor whose other failing checks the repair can all fix names the repair;
// anything else needs the checks read. A check is fixed only by its repair action: a plugin's check may be
// `repairable` and bring none, and the repair would leave it failing.
function doctorFailureHint(taskRoot: string, repairMode: string | undefined, result: Record<string, unknown>): string {
  const failing = (result.checks as Array<Record<string, unknown>>).filter((check) => check.state !== 'pass');
  const notDrift = failing.filter((check) => check.state !== 'drift');
  if (notDrift.length === 0) {
    return `The workspace is usable: every failing check is drift (${DRIFT_KINDS}), which no repair changes and work can continue with. Do not discard work to clear it.`;
  }
  if (repairMode === undefined && notDrift.every((check) => check.state === 'repairable' && check.repairAction)) {
    const doctor = `${cliName()} doctor ${path.basename(taskRoot)}`;
    const repair = `preview with \`${doctor} --repair --dry-run --json\`, then run \`${doctor} --repair --execute --json\``;
    return notDrift.length === failing.length
      ? `Every failing check is repairable: ${repair}.`
      : `The workspace is usable. Fix the repairable checks: ${repair}. The other failing checks are drift (${DRIFT_KINDS}), which no repair changes; do not discard work to clear them.`;
  }
  return 'Inspect the checks and repair the task before continuing.';
}

// `doctor`, `end` and `gc`: check and repair a task, tear it down, and reclaim leftover sentinels.
export function registerTeardown(program: Command, runtime: Required<CliRuntime>): void {
  program
    .command('doctor')
    .description('Check a task workspace and report its health (--repair previews or applies the safe repairs); without a task, list what is left over or damaged in the agent root')
    .argument('[task]', 'the task to check; leave it out to check the agent root')
    .option('--repair', 'plan or execute repairs for repairable checks')
    .option('--dry-run', 'show the repair plan without changing files')
    .option('--execute', 'apply the repair plan and run doctor again')
    .action((task: string | undefined, opts: { repair?: boolean; dryRun?: boolean; execute?: boolean }) => {
      const repairMode = opts.dryRun ? 'dry-run' : opts.execute ? 'execute' : undefined;
      const validRepairFlags = opts.repair ? Boolean(repairMode) && !(opts.dryRun && opts.execute) : !opts.dryRun && !opts.execute;
      return action(
        program,
        runtime,
        'doctor',
        async (ctx) => {
          if (task === undefined) {
            if (opts.repair || repairMode) {
              throw validationError('Doctor without a task repairs nothing.', 'Pass the task to repair, or leave out --repair, --dry-run and --execute to list what is left over or damaged in the agent root. That only reads, and gives the command for the next step with each entry.');
            }
            return doctorRoot(rootFrom(program));
          }
          if (!validRepairFlags) {
            throw validationError('Doctor repair requires --repair with exactly one of --dry-run or --execute.');
          }
          const taskRoot = await resolveTask(rootFrom(program), task);
          ctx.setTaskRoot(taskRoot);
          const result = await doctorTask(taskRoot, repairMode ? { repair: repairMode } : {});
          if (repairMode !== 'dry-run' && result.ok !== true) {
            throw validationError('Task doctor failed.', doctorFailureHint(taskRoot, repairMode, result), result);
          }
          return result;
        },
        { implicitTaskLog: validRepairFlags && repairMode === 'execute' }
      );
    });

  program
    .command('end')
    .description('Tear down a task workspace: without --execute it only previews (same as --dry-run); --execute removes the task')
    .argument('<task>')
    .option('--dry-run', 'preview the teardown plan without changing anything (the default without --execute)')
    .option('--execute', 'run the teardown: archive protected files, then remove the task worktrees, branches and directory')
    .option('--archive-untracked', 'archive protected untracked files that would otherwise block --execute')
    .option('--archive-unpushed', 'save commits that no remote-tracking branch contains as Git bundles in the archive')
    .option('--hook-executor <executor>', 'explicit caller or runner execution for synchronous prompt Hooks')
    .option('--confirm <token>', 'confirm that the caller prompts returned with this token were performed')
    .option('--reclaim-sync', 'wait for disk reclamation before returning (default: reclaim in the background)')
    .action(
      (
        task: string,
        opts: {
          dryRun?: boolean;
          execute?: boolean;
          archiveUntracked?: boolean;
          archiveUnpushed?: boolean;
          reclaimSync?: boolean;
          hookExecutor?: string;
          confirm?: string;
        }
      ) => {
        return action(
          program,
          runtime,
          'end',
          async (ctx) => {
            if (opts.dryRun && opts.execute) {
              throw validationError('--dry-run and --execute cannot be used together.');
            }
            const root = rootFrom(program);
            const taskRoot = await resolveTask(root, task);
            ctx.setTaskRoot(taskRoot);
            const result = await endTask(root, taskRoot, Boolean(opts.execute), {
              archiveUntracked: Boolean(opts.archiveUntracked),
              archiveUnpushed: Boolean(opts.archiveUnpushed),
              reclaim: opts.reclaimSync ? 'sync' : 'background',
              hookExecutor: parseHookExecutor(opts.hookExecutor),
              confirm: opts.confirm
            });
            // After a successful teardown the task root is renamed to a sentinel and
            // reclaimed, so persist the command log into the durable archive instead
            // of recreating the removed task directory under its original name.
            if (typeof result.archiveRoot === 'string') {
              ctx.setTaskRoot(result.archiveRoot);
            }
            return result;
          },
          { implicitTaskLog: Boolean(opts.execute) && !opts.dryRun, logDirInResult: true }
        );
      }
    );

  program
    .command('gc')
    .description('Reclaim leftover *.terminating-* task and archive sentinels')
    .option('--dry-run', 'list the sentinels gc would remove or skip and whether each staging directory still holds protected files, without removing anything')
    .option('--delete-protected', 'also remove the staging directories that hold protected files, which gc skips by default (never one whose task is locked by a live process)')
    .action((opts: { dryRun?: boolean; deleteProtected?: boolean }) => {
      const options = { deleteProtected: Boolean(opts.deleteProtected) };
      return action(program, runtime, 'gc', () => (opts.dryRun ? previewTerminating(rootFrom(program), options) : reapTerminating(rootFrom(program), options)));
    });
}
