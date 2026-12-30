import { asCliError } from './errors.js';
import type { HookEvent } from './hooks-config.js';
import { integrationSource } from './hooks-integrations.js';
import { listHookRuns, type HookRun, type HookStatus } from './hooks-store.js';
import { taskElsewhere } from './task-home.js';

// What results say about Hook runs. They repeat the run records and never judge whether dependencies are ready.

/** One run as the `hooks` of a lifecycle result and of `status` list it; the whole record is `hooks status <run-id>`. */
export interface HookRunSummary {
  id: string;
  hookId: string;
  /** The repository of a Repo Hook, null for a global one. */
  repo: string | null;
  /** The file of the Hook, only for one of an integration (`hooks.d/`), because two of them can use the same `hookId`. */
  configPath?: string;
  status: HookStatus;
  mode: 'sync' | 'async';
  error: string | null;
  exitCode: number | null;
  stdoutPath: string;
  stderrPath: string;
  /** The run that this one retries, null for a first attempt. The retried run keeps its own status. */
  retryOf: string | null;
}

export function summarizeHookRun(run: HookRun): HookRunSummary {
  return {
    id: run.id, hookId: run.hookId, repo: run.repo?.name ?? null, ...integrationSource(run), status: run.status, mode: run.hook.mode, error: run.error, exitCode: run.exitCode,
    stdoutPath: run.stdoutPath, stderrPath: run.stderrPath, retryOf: run.retryOf
  };
}

export interface TaskHookStatus {
  /** How many runs are in each status, over all runs of the task; a status without a run is left out. */
  counts: Partial<Record<HookStatus, number>>;
  /** The newest runs first, at most MAX_STATUS_RUNS. */
  runs: Array<HookRunSummary & { event: HookEvent; createdAt: string }>;
  truncated: boolean;
  readiness: 'unverified';
  /**
   * Only when the runs are not known, because a record could not be read, or the task is one of another agent root or has
   * ended: the empty list then does not mean that no Hook ran.
   */
  error?: string;
}

const MAX_STATUS_RUNS = 20;

/**
 * The Hook runs of a task for `status`. `listHookRuns` fails as a whole on a record it cannot read, because a list that
 * silently misses a run would mislead, and `hooks status --task` refuses a task that is not an active one of this agent
 * root (`taskElsewhere`). The same holds here, but the failure is data: `status` still reports the repos.
 */
export async function taskHookStatus(root: string, taskRoot: string, taskId: string): Promise<TaskHookStatus> {
  const unknown = (error: string): TaskHookStatus => ({ counts: {}, runs: [], truncated: false, readiness: 'unverified', error });
  try {
    const elsewhere = await taskElsewhere(root, taskRoot, taskId);
    if (elsewhere) return unknown(`${elsewhere.message} ${elsewhere.hint}`);
    const runs = (await listHookRuns(root, taskId)).reverse();
    const counts: TaskHookStatus['counts'] = {};
    for (const run of runs) counts[run.status] = (counts[run.status] ?? 0) + 1;
    return {
      counts,
      runs: runs.slice(0, MAX_STATUS_RUNS).map((run) => ({ ...summarizeHookRun(run), event: run.context.event, createdAt: run.createdAt })),
      truncated: runs.length > MAX_STATUS_RUNS,
      readiness: 'unverified'
    };
  } catch (error) {
    const { message, details } = asCliError(error);
    return unknown(`The Hook runs could not be read: ${message}${details?.filePath ? ` (${details.filePath})` : ''}`);
  }
}

/** `hooks status --status ... --limit <n>`: the runs in one of `statuses` (any when empty), and of those the newest `limit`, in the order of the list. */
export function selectHookRuns(runs: HookRun[], statuses: readonly HookStatus[], limit: number | undefined): { runs: HookRun[]; total?: number } {
  const matching = statuses.length > 0 ? runs.filter((run) => statuses.includes(run.status)) : runs;
  return limit === undefined ? { runs: matching } : { runs: matching.slice(-limit), total: matching.length };
}
