import type { Command } from 'commander';
import { depsRemoved } from '../../deps.js';
import { action } from '../action.js';
import { collect } from '../options.js';
import type { CliRuntime } from '../runtime.js';

// `deps`: the removed dependency installer, whose subcommands only report that it is gone, whatever operands they get.
export function registerDeps(program: Command, runtime: Required<CliRuntime>): void {
  const deps = program.command('deps').description('Removed dependency installer; use explicit lifecycle Hooks');
  for (const name of ['status', 'wait', 'retry', 'run']) {
    deps.command(name).description('Removed: reports that the dependency installer is gone').argument('<task>').allowExcessArguments()
      .option('--timeout <seconds>', 'legacy option, ignored')
      .option('--repo <name>', 'legacy option', collect, [])
      .option('--force', 'legacy option, ignored')
      .action(() => action(program, runtime, `deps ${name}`, async () => depsRemoved(), { implicitTaskLog: false }));
  }
}
