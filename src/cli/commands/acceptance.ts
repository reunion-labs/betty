import type { Command } from 'commander';
import { CliError } from '../../errors.js';
import { resolveTask } from '../../task-resolver.js';
import { createLogChainAcceptance, evaluateAcceptance, runAcceptance } from '../../acceptance.js';
import { action } from '../action.js';
import { inferTaskRoot } from '../command-log.js';
import { rootFrom } from '../root.js';
import type { CliRuntime } from '../runtime.js';

// `acceptance`: create, run and evaluate the log-chain acceptance scenario.
export function registerAcceptance(program: Command, runtime: Required<CliRuntime>): void {
  const acceptance = program.command('acceptance').description('Create, run and evaluate the log-chain acceptance scenario');
  acceptance
    .command('create')
    .description('Create the isolated fixture repos and task of an acceptance scenario (only log-chain exists)')
    .argument('<scenario>')
    .action((scenario: string) => {
      return action(program, runtime, 'acceptance create', async (ctx) => {
        if (scenario !== 'log-chain') {
          throw new CliError('VALIDATION_ERROR', 'Only log-chain acceptance scenario is supported.', 1);
        }
        const result = await createLogChainAcceptance(rootFrom(program));
        const inferred = inferTaskRoot(result);
        if (inferred) {
          ctx.setTaskRoot(inferred);
        }
        return result;
      });
    });
  acceptance
    .command('run')
    .description('Have a coding agent surface diagnose the acceptance task and save its output')
    .argument('<task>')
    .requiredOption('--surface <surface>', 'surface to run on: codex or cursor-cli')
    .option('--output-dir <path>', 'directory for the run output (default: a new directory under the task context/runs/)')
    .action((task: string, opts: { surface: string; outputDir?: string }) => {
      return action(program, runtime, 'acceptance run', async (ctx) => {
        if (opts.surface !== 'codex' && opts.surface !== 'cursor-cli') {
          throw new CliError('VALIDATION_ERROR', '--surface must be codex or cursor-cli', 1);
        }
        const taskRoot = await resolveTask(rootFrom(program), task);
        ctx.setTaskRoot(taskRoot);
        return runAcceptance(taskRoot, opts.surface, opts.outputDir);
      });
    });
  acceptance.command('evaluate').description('Evaluate the output of an acceptance run directory').argument('<run-dir>').action((runDir: string) => {
    return action(program, runtime, 'acceptance evaluate', () => evaluateAcceptance(runDir));
  });
}
