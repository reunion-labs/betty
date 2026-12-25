import fs from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import { getDistribution } from '../distribution.js';
import { exists } from '../fsutil.js';
import { rootPaths } from '../paths.js';
import { rootFrom } from './root.js';
import type { CliRuntime } from './runtime.js';

function commandLogSlug(command: string): string {
  return command.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function inferTaskRoot(data: unknown): string | null {
  const record = asRecord(data);
  if (!record) {
    return null;
  }
  if (typeof record.taskRoot === 'string') {
    return record.taskRoot;
  }
  return null;
}

async function writeCommandLog(
  program: Command,
  command: string,
  payload: Record<string, unknown>,
  taskRoot: string | null,
  startedAtMs: number | undefined
): Promise<void> {
  const opts = program.optsWithGlobals();
  const explicitLogDir = opts.logDir as string | undefined;
  const loggedAtMs = Date.now();
  const loggedAt = new Date(loggedAtMs).toISOString();
  // How long the command ran and which CLI ran it, for mining records: only in the on-disk copy and the index line.
  // A usage error has no start time (nothing ran), so it records the version alone.
  const durationMs = startedAtMs === undefined ? undefined : Math.max(0, loggedAtMs - startedAtMs);
  const timing = startedAtMs === undefined ? {} : { startedAt: new Date(startedAtMs).toISOString(), durationMs };
  const writeResult = async (logDir: string) => {
    await fs.mkdir(logDir, { recursive: true });
    await fs.writeFile(path.join(logDir, 'command-result.json'), `${JSON.stringify({ ...payload, loggedAt, logDir, ...timing, version: getDistribution().version }, null, 2)}\n`);
  };
  if (explicitLogDir) {
    await writeResult(path.resolve(explicitLogDir));
    return;
  }
  // A failed start of a new source-backed task removes the task directory; do not
  // recreate it just to hold the log.
  if (!taskRoot || !(await exists(path.join(taskRoot, 'context', 'manifest.yaml')))) {
    return;
  }
  const runsDir = path.join(taskRoot, 'context', 'runs');
  const logDir = path.join(runsDir, `${rootPaths(rootFrom(program)).storage.runLogPrefix}${commandLogSlug(command)}-${Date.now()}`);
  await writeResult(logDir);
  // One line per logged command gives a chronological view of the task without
  // opening every run directory; `dir` is relative so the index survives archival.
  const error = asRecord(payload.error);
  const entry = {
    loggedAt,
    command,
    ok: payload.ok === true,
    error: error ? { code: error.code, message: error.message } : null,
    dir: path.basename(logDir),
    // Left out of the line when undefined (JSON.stringify drops it); `action` always passes the start time.
    durationMs
  };
  await fs.appendFile(path.join(runsDir, 'index.jsonl'), `${JSON.stringify(entry)}\n`);
}

export async function safeWriteCommandLog(
  program: Command,
  runtime: Required<CliRuntime>,
  command: string,
  payload: Record<string, unknown>,
  taskRoot: string | null,
  startedAtMs?: number
): Promise<void> {
  try {
    await writeCommandLog(program, command, payload, taskRoot, startedAtMs);
  } catch (logError: unknown) {
    /* c8 ignore next - fs.mkdir / fs.writeFile reject with Error instances; the String() fallback is a defensive guard for non-Error throws that no command path produces today. */
    const message = logError instanceof Error ? logError.message : String(logError);
    runtime.stderr(`warning: failed to write command log for ${command}: ${message}`);
  }
}
