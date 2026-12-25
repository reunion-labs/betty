import { cliName } from '../distribution.js';
import type { CliError } from '../errors.js';
import { topLevelCommand } from '../update-store.js';
import type { CliRuntime } from './runtime.js';

// Commander has not parsed yet, so global options are read from the raw arguments.
export function reportEarlyError(args: string[], runtime: Required<CliRuntime>, error: CliError): void {
  const separator = args.indexOf('--');
  const options = separator === -1 ? args : args.slice(0, separator);
  if (options.includes('--json')) {
    runtime.stderr(JSON.stringify({
      ok: false,
      command: topLevelCommand(options).command ?? cliName(),
      error: { code: error.code, message: error.message, hint: error.hint, details: error.details }
    }, null, 2));
  } else {
    runtime.stderr(`${error.code}: ${error.message}`);
    runtime.stderr(error.hint as string);
  }
  runtime.setExitCode(error.exitCode);
}
