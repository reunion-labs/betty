import type { Command, CommanderError } from 'commander';
import { cliName } from '../distribution.js';
import { SUBCODES, subcodeDetails, type ErrorSubcode } from '../error-subcodes.js';
import { CliError } from '../errors.js';
import { errorEnvelope, printWarnings } from './action.js';
import { safeWriteCommandLog } from './command-log.js';
import type { CliRuntime } from './runtime.js';

// Help and version end the process as Commander does without an override: they are not failures of a command. A group
// without a subcommand (`hooks`, the bare program) is `commander.help` with exit 1 and its help on stderr.
const PROCESS_EXITS = new Set(['commander.helpDisplayed', 'commander.help', 'commander.version']);

/** A usage error Commander found while parsing (unknown option or command, missing argument or option value). */
export class UsageError extends CliError {
  /** The path of the command whose arguments Commander was parsing, as an action names it (`hooks plan`). */
  readonly command: string;

  constructor(command: string, message: string, hint: string, details: Record<string, unknown>) {
    super('VALIDATION_ERROR', message, 1, hint, details);
    this.command = command;
  }
}

const USAGE_SUBCODES: Partial<Record<string, ErrorSubcode>> = {
  'commander.unknownCommand': SUBCODES.unknownCommand,
  'commander.unknownOption': SUBCODES.unknownOption
};

// The names Commander proposes for a misspelt command or option. It only puts them into the message, as a last line
// `(Did you mean ls?)` or `(Did you mean one of a, b?)`; the quoted word before that line is the caller's own text.
function suggestions(message: string): { suggestions?: string[] } {
  const listed = /'\n\(Did you mean (?:one of )?([^\n]+)\?\)$/.exec(message);
  return listed ? { suggestions: listed[1].split(', ') } : {};
}

function usageError(command: Command, error: CommanderError): UsageError {
  const subcode = USAGE_SUBCODES[error.code];
  const names: string[] = [];
  for (let current = command; current.parent; current = current.parent) names.unshift(current.name());
  const help = [cliName(), ...names, '--help'].join(' ');
  return new UsageError(names.join(' ') || cliName(), error.message.replace(/^error: /, ''), `Run \`${help}\` for usage.`, {
    commanderCode: error.code,
    ...(subcode ? subcodeDetails(subcode, false) : {}),
    ...suggestions(error.message)
  });
}

// Routes Commander's usage errors into the error path of every other command. Subcommands copy both settings when they
// are created, so this runs before any command is registered. Commander calls the exit callback on the command that
// failed, which names it; it writes the message first, which in text mode stays its own `error: ...` line, now through
// the runtime, and under --json is left out because the envelope carries it.
export function routeUsageErrors(program: Command, runtime: Required<CliRuntime>): void {
  program
    .exitOverride(function (this: Command, error: CommanderError) {
      if (PROCESS_EXITS.has(error.code)) return;
      throw usageError(this, error);
    })
    .configureOutput({
      outputError: (text) => {
        if (!program.opts().json) runtime.stderr(text.replace(/\n$/, ''));
      }
    });
}

// The rest of the error path of `action`: the command log (only --log-dir: a usage error has no task) and, under
// --json, the envelope on stderr; the exit code is 1.
export async function reportUsageError(program: Command, runtime: Required<CliRuntime>, error: UsageError): Promise<void> {
  const payload = errorEnvelope(error.command, error);
  await safeWriteCommandLog(program, runtime, error.command, payload, null);
  if (program.opts().json) runtime.stderr(JSON.stringify(payload, null, 2));
  else printWarnings(runtime);
  runtime.setExitCode(error.exitCode);
}
