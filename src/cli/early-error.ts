import { cliName } from '../distribution.js';
import type { CliError } from '../errors.js';
import { topLevelCommand } from '../update-store.js';
import { errorEnvelope, printWarnings } from './action.js';
import type { CliRuntime } from './runtime.js';

// Commander has not parsed yet, so global options are read from the raw arguments.
export function reportEarlyError(args: string[], runtime: Required<CliRuntime>, error: CliError): void {
  const separator = args.indexOf('--');
  const options = separator === -1 ? args : args.slice(0, separator);
  if (options.includes('--json')) {
    runtime.stderr(JSON.stringify(errorEnvelope(topLevelCommand(options).command ?? cliName(), error), null, 2));
  } else {
    runtime.stderr(`${error.code}: ${error.message}`);
    runtime.stderr(error.hint as string);
    printWarnings(runtime);
  }
  runtime.setExitCode(error.exitCode);
}
