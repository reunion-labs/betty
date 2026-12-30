import type { Command } from 'commander';
import { asCliError, type CliError } from '../errors.js';
import { fileWarnings, fileWarningText, withFileWarnings } from '../file-warnings.js';
import { briefResult } from './brief.js';
import { inferTaskRoot, safeWriteCommandLog } from './command-log.js';
import type { CliRuntime } from './runtime.js';

/** The field of the envelope that says what the command ignored in the files it read; none when there is nothing. */
export function warningsField(): { warnings?: ReturnType<typeof fileWarnings> } {
  const warnings = fileWarnings();
  return warnings.length > 0 ? { warnings } : {};
}

/** The same without --json, on stderr behind everything else. */
export function printWarnings(runtime: Required<CliRuntime>): void {
  for (const warning of fileWarnings()) runtime.stderr(fileWarningText(warning));
}

// What the caller sees; the command log has the full data.
function output(program: Command, runtime: Required<CliRuntime>, command: string, data: unknown): void {
  const opts = program.optsWithGlobals();
  const shown = opts.brief ? briefResult(data) : data;
  if (opts.json) {
    runtime.stdout(JSON.stringify({ ok: true, command, data: shown, ...warningsField() }, null, 2));
    return;
  }
  runtime.stdout(JSON.stringify(shown, null, 2));
  printWarnings(runtime);
}

// The failure envelope: on stderr under --json (with the details --brief shows), and in the command log.
export function errorEnvelope(command: string, error: CliError, details: unknown = error.details): Record<string, unknown> {
  return { ok: false, command, error: { code: error.code, message: error.message, hint: error.hint, details }, ...warningsField() };
}

export interface ActionContext {
  setTaskRoot: (root: string) => void;
}

interface ActionOptions {
  implicitTaskLog?: boolean;
  logDirInResult?: boolean;
}

export async function action(
  program: Command,
  runtime: Required<CliRuntime>,
  name: string,
  fn: (ctx: ActionContext) => Promise<unknown>,
  options: ActionOptions = {}
): Promise<void> {
  // runCli has begun already, with the plugins; a program that is run without it begins here.
  await withFileWarnings(() => runAction(program, runtime, name, fn, options));
}

async function runAction(
  program: Command,
  runtime: Required<CliRuntime>,
  name: string,
  fn: (ctx: ActionContext) => Promise<unknown>,
  options: ActionOptions
): Promise<void> {
  // Commands that change a task persist their result under its context/runs
  // directory. Read-only commands (locate, open, status, doctor without repair
  // execution, end --dry-run) and Hook commands, which keep their own records,
  // opt out with implicitTaskLog: false so they never write into a task;
  // --log-dir still works. With logDirInResult the result of a run that is no dry
  // run has `logDir`, the directory of its record, null when that was not written.
  const implicitTaskLog = options.implicitTaskLog !== false;
  const startedAt = Date.now();
  let explicitTaskRoot: string | null = null;
  const ctx: ActionContext = {
    setTaskRoot: (taskRoot) => {
      explicitTaskRoot = taskRoot;
    }
  };
  try {
    const data = await fn(ctx);
    const dryRun = data && typeof data === 'object' && 'dryRun' in data && data.dryRun === true;
    const taskRoot = implicitTaskLog && !dryRun ? (explicitTaskRoot ?? inferTaskRoot(data)) : null;
    const reportLogDir = options.logDirInResult === true && !dryRun;
    const logDir = await safeWriteCommandLog(program, runtime, name, { ok: true, command: name, data, ...warningsField() }, taskRoot, startedAt, reportLogDir);
    output(program, runtime, name, reportLogDir ? { ...(data as Record<string, unknown>), logDir } : data);
  } catch (error: unknown) {
    const taskError = asCliError(error);
    const errorPayload = errorEnvelope(name, taskError);
    // A refusal because another lifecycle operation still owns the workspace (it
    // names that operation's lock, operation:<slug>, or its phase) never writes
    // into the task, which that operation may be tearing down. This command's own
    // failed operation is logged like any failure while the task still holds its
    // manifest.
    const details = taskError.details ?? {};
    const ownedByAnotherOperation = (typeof details.operationId === 'string' && typeof details.phase === 'string')
      || (typeof details.taskId === 'string' && details.taskId.startsWith('operation:'));
    const taskRoot = implicitTaskLog && !ownedByAnotherOperation ? (explicitTaskRoot ?? inferTaskRoot(taskError.details)) : null;
    await safeWriteCommandLog(program, runtime, name, errorPayload, taskRoot, startedAt);
    const opts = program.optsWithGlobals();
    if (opts.json) {
      runtime.stderr(JSON.stringify(opts.brief ? errorEnvelope(name, taskError, briefResult(taskError.details)) : errorPayload, null, 2));
    } else {
      runtime.stderr(`${taskError.code}: ${taskError.message}`);
      if (taskError.hint) {
        runtime.stderr(taskError.hint);
      }
      printWarnings(runtime);
    }
    runtime.setExitCode(taskError.exitCode);
  }
}
