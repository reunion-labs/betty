import type { Command } from 'commander';
import type { CliError } from '../errors.js';

// The top-level commands a failed plugin does not block: `plugins` and `doctor` report the failure and `update` keeps
// recovery reachable (docs/plugins.md, "Every command except `plugins`, `doctor` and `update` fails closed").
const FAIL_OPEN_COMMANDS = ['plugins', 'doctor', 'update'];

// Fails every other command closed with the plugin failure, from Commander's `preAction` hook (see runCli).
export function installPluginGate(program: Command, blocked: CliError): void {
  program.hook('preAction', (_program, actionCommand) => {
    let top = actionCommand;
    while (top.parent && top.parent !== program) top = top.parent;
    if (!FAIL_OPEN_COMMANDS.includes(top.name())) throw blocked;
  });
}
