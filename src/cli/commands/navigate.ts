import type { Command } from 'commander';
import { validationError } from '../../errors.js';
import { openTask, withOpenDeprecation } from '../../open.js';
import { openTaskInIde } from '../../ide-open.js';
import { locateTask } from '../../locate.js';
import { openRemoteTask } from '../../remote-open.js';
import { action } from '../action.js';
import { rootFrom } from '../root.js';
import type { CliRuntime } from '../runtime.js';

// The flags of `values` that were given, in the order listed, for the details of a flag-conflict error.
function givenFlags(values: Record<string, string | undefined>): string[] {
  return Object.entries(values).filter(([, value]) => value !== undefined).map(([flag]) => flag);
}

// `locate` and `open`: resolve a task read-only, and open it in a terminal, a remote App or the connected IDE. `open` is
// deprecated and frozen: it keeps working and gets no new features.
export function registerNavigate(program: Command, runtime: Required<CliRuntime>): void {
  program.command('locate')
    .description('Read-only exact active task resolution with canonical paths')
    .argument('<task>')
    .action((task: string) => action(program, runtime, 'locate',
      () => locateTask(rootFrom(program), task), { implicitTaskLog: false }));

  program
    .command('open')
    .description('Deprecated: open a task in a local terminal, a remote App or the connected IDE; use locate and your own terminal or editor instead')
    .argument('<task>')
    .option('--target <id>', 'configured SSH target (requires --app)')
    .option('--app <id>', 'configured remote App (requires --target)')
    .option('--ide <name>', 'open the full task workspace in the connected IDE from its Remote-SSH integrated terminal (supported: cursor)')
    .option('--agent <profile>', 'launch a coding agent profile (omit to only open a terminal)')
    .option('--terminal <name>', 'terminal adapter name (default: user config or platform default)')
    .option('--mode <mode>', 'tab or window (default: user config or tab)')
    .option('--dry-run', 'compute and return the launch plan without opening a terminal')
    .action((task: string, opts: { target?: string; app?: string; ide?: string; agent?: string; terminal?: string; mode?: string; dryRun?: boolean }) => {
      // implicitTaskLog: false — opening a terminal must never write into the
      // workspace. Task results are not persisted under context/runs; an explicit
      // --log-dir still captures the envelope if the user asks for it.
      return action(
        program,
        runtime,
        'open',
        async () => {
          if (opts.ide !== undefined) {
            // The in-session IDE branch uses the terminal's own IPC binding; it is
            // orthogonal to local terminal adapters and to client-driven --target/
            // --app remote opens, so the flag sets cannot mix.
            const conflicting = givenFlags({ '--target': opts.target, '--app': opts.app, '--agent': opts.agent, '--terminal': opts.terminal, '--mode': opts.mode });
            if (conflicting.length > 0) {
              throw validationError('IDE open rejects --target, --app, --agent, --terminal and --mode.',
                'Use one open branch per call: --ide alone (with --dry-run first) opens the connected IDE from its Remote-SSH integrated terminal; --target with --app opens a task on an SSH host from the graphical client; --agent, --terminal and --mode launch a local terminal.',
                { conflicting });
            }
            return withOpenDeprecation(await openTaskInIde(rootFrom(program), task, { ide: opts.ide, dryRun: Boolean(opts.dryRun) }));
          }
          if (opts.target !== undefined || opts.app !== undefined) {
            const conflicting = givenFlags({ '--agent': opts.agent, '--terminal': opts.terminal, '--mode': opts.mode });
            if (!opts.target || !opts.app || conflicting.length > 0) {
              const missing = [...(opts.target ? [] : ['--target']), ...(opts.app ? [] : ['--app'])];
              throw validationError('Remote open requires both --target and --app and rejects --agent, --terminal and --mode.',
                'Pass both --target <id> and --app <id> (keys under remote_targets and remote_apps in launch.yaml) and drop --agent, --terminal and --mode: the remote App opens the task itself.',
                { missing, conflicting });
            }
            return withOpenDeprecation(await openRemoteTask(task, { target: opts.target, app: opts.app, dryRun: Boolean(opts.dryRun) }));
          }
          if (opts.mode !== undefined && opts.mode !== 'tab' && opts.mode !== 'window') {
            throw validationError('Invalid --mode value.', 'Use tab or window.', { mode: opts.mode });
          }
          return withOpenDeprecation(await openTask(rootFrom(program), task, {
            agent: opts.agent,
            terminal: opts.terminal,
            mode: opts.mode as 'tab' | 'window' | undefined,
            dryRun: Boolean(opts.dryRun)
          }));
        },
        { implicitTaskLog: false }
      );
    });
}
