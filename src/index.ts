#!/usr/bin/env node
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { CORE_FLAGS } from './reserved-names.js';
import { withFileWarnings } from './file-warnings.js';
import { unsupportedNodeError } from './node-version.js';
import { cliName, getDistribution } from './distribution.js';
import { firstPluginFailure, getPluginRegistry, loadPluginRegistry, setPluginRegistry } from './plugins.js';
import { endInterrupted } from './hooks-interrupt.js';
import { registerAcceptance } from './cli/commands/acceptance.js';
import { registerArchive } from './cli/commands/archive.js';
import { registerCacheAndPool } from './cli/commands/cache.js';
import { registerChild } from './cli/commands/child.js';
import { registerDeps } from './cli/commands/deps.js';
import { registerHooks } from './cli/commands/hooks.js';
import { registerInstallation } from './cli/commands/installation.js';
import { registerNavigate } from './cli/commands/navigate.js';
import { registerRegistry } from './cli/commands/registry.js';
import { registerRootConfig } from './cli/commands/root-config.js';
import { registerTaskCommands } from './cli/commands/task.js';
import { registerTeardown } from './cli/commands/teardown.js';
import { reportEarlyError } from './cli/early-error.js';
import { installPluginGate } from './cli/plugins-gate.js';
import { runtimeWithDefaults, type CliRuntime } from './cli/runtime.js';
import { UsageError, reportUsageError, routeUsageErrors } from './cli/usage-error.js';

// The entry the launcher imports, and the distribution API: what a package that wraps the core imports
// (docs/plugins.md, "Distributions").
export { setDistribution, type Distribution, type DistributionInput } from './distribution.js';
export { launch, runDistribution } from './launch.js';
export { runPostinstall } from './postinstall.js';
export { scheduleUpdate } from './update.js';
export { runWorker } from './worker.js';
export { workerCommand, type WorkerKind } from './worker-command.js';
// The types of the CLI entry, defined with the code under src/cli/ that uses them.
export type { ActionContext } from './cli/action.js';
export type { CliRuntime } from './cli/runtime.js';

export function createProgram(runtimeInput: CliRuntime = {}): Command {
  const runtime = runtimeWithDefaults(runtimeInput);
  const program = new Command();
  // Before any command is registered: subcommands copy these settings when they are created. An operand that a command
  // does not declare is a usage error instead of being dropped (`start fix-login api-service`, without `--repo`, used to
  // create a repository-free task); a variadic last argument still takes any number.
  routeUsageErrors(program, runtime);
  program.allowExcessArguments(false);
  program
    .name(cliName())
    .description('Manage isolated multi-repo Agent task workspaces')
    .version(getDistribution().version)
    .option(CORE_FLAGS.root, 'agent workspace root')
    .option(CORE_FLAGS.json, 'emit JSON output')
    .option(CORE_FLAGS.brief, 'shorten doctor reports: failing checks only, the personal prompt as its length')
    .option(CORE_FLAGS.autoUpdate, 'do not schedule a background update for this invocation')
    .option(CORE_FLAGS.logDir, 'write command logs to a directory');

  // Help lists the commands in the order they are registered. Each registrar adds a contiguous run of commands, so the
  // order of these calls is the order of the help.
  registerRootConfig(program, runtime);
  // A plugin whose CLI options could not be registered is now marked failed: build the program again without it.
  if (registerRegistry(program, runtime) === 'rebuild') return createProgram(runtimeInput);
  registerTaskCommands(program, runtime);
  registerChild(program, runtime);
  registerNavigate(program, runtime);
  registerTeardown(program, runtime);
  registerArchive(program, runtime);
  registerCacheAndPool(program, runtime);
  registerDeps(program, runtime);
  registerHooks(program, runtime);
  registerAcceptance(program, runtime);
  registerInstallation(program, runtime);

  return program;
}

export async function runCli(argv = process.argv, runtime: CliRuntime = {}): Promise<void> {
  const unsupported = unsupportedNodeError();
  if (unsupported) {
    reportEarlyError(argv.slice(2), runtimeWithDefaults(runtime), unsupported);
    return;
  }
  await withFileWarnings(() => runProgram(argv, runtime));
}

async function runProgram(argv: string[], runtime: CliRuntime): Promise<void> {
  // Plugins load before command registration. A failed plugin fails every command closed except the ones that
  // report it (`plugins`, `doctor`) and `update`, whose recovery must stay reachable. The gate is Commander's own
  // `preAction` hook, so it decides from what Commander parsed: help (`--help`, `-h`, `help <command>`) and `--version`
  // never reach an action, and a `-h` that is the value of an option is an argument, not a help request.
  const loaded = await loadPluginRegistry(argv.slice(2));
  setPluginRegistry(loaded);
  // Built before the gate: a plugin whose CLI options cannot be registered is marked failed here.
  const program = createProgram(runtime);
  const blocked = firstPluginFailure(getPluginRegistry());
  const options = argv.slice(2);
  if (blocked !== null) {
    installPluginGate(program, blocked);
  }
  try {
    await program.parseAsync(argv, { from: 'node' });
  } catch (error) {
    // A usage error comes before the plugin gate (Commander parses before `preAction`), so it stays a usage error.
    if (error instanceof UsageError) {
      await reportUsageError(program, runtimeWithDefaults(runtime), error);
      return;
    }
    if (blocked === null || error !== blocked) throw error;
    reportEarlyError(options, runtimeWithDefaults(runtime), blocked);
  }
  await endInterrupted();
}

/* c8 ignore next 4 - shebang entrypoint runs only when the installed bin is invoked directly. Tests exercise runCli() through the in-process API. */
const entrypoint = process.argv[1] ? await fs.realpath(process.argv[1]).catch(() => process.argv[1] as string) : '';
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  await runCli();
}
