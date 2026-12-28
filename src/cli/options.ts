import fs from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { validationError } from '../errors.js';
import type { HookExecutor } from '../hooks-config.js';
import { HOOK_STATUSES, type HookStatus } from '../hooks-store.js';
import type { ContextSeed } from '../types.js';

export function collect(value: string, previous: string[]): string[] {
  previous.push(value);
  return previous;
}

// `<flag> <repo>=<value>`, repeatable, at most once per repo: --base-ref and --seed-path.
function parseRepoAssignments(
  values: string[] | undefined,
  flag: string,
  usage: string,
  noun: string
): Record<string, string> | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }
  const assignments: Record<string, string> = {};
  for (const value of values) {
    const separator = value.indexOf('=');
    const repo = separator === -1 ? '' : value.slice(0, separator).trim();
    const assigned = separator === -1 ? '' : value.slice(separator + 1).trim();
    if (!repo || !assigned) {
      throw validationError(`Invalid ${flag} value.`, usage, {
        value
      });
    }
    if (assignments[repo]) {
      throw validationError(`Duplicate ${flag} value for repo.`, `Pass each repo ${noun} at most once.`, {
        repo
      });
    }
    assignments[repo] = assigned;
  }
  return assignments;
}

export function parseBaseRefs(values: string[] | undefined): Record<string, string> | undefined {
  return parseRepoAssignments(values, '--base-ref', 'Use --base-ref <repo=ref>, for example --base-ref api=release/2026-05.', 'base ref');
}

export function parseSeedPaths(values: string[] | undefined): Record<string, string> | undefined {
  return parseRepoAssignments(values, '--seed-path', 'Use --seed-path <repo=directory>, for example --seed-path api=/data/repos/api.', 'seed path');
}

export function parseTimeout(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw validationError('Invalid --timeout value.', 'Use a non-negative number of seconds.', { value });
  }
  return parsed;
}

// `hooks status --status`, repeatable.
export function parseHookStatuses(values: string[]): HookStatus[] {
  const unknown = values.filter((value) => !(HOOK_STATUSES as readonly string[]).includes(value));
  if (unknown.length > 0) {
    throw validationError('Unknown Hook run status.', `Use one of ${HOOK_STATUSES.join(', ')}.`, { unknown, statuses: HOOK_STATUSES });
  }
  return values as HookStatus[];
}

export function parseLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw validationError('Invalid --limit value.', 'Use a whole number of at least 1.', { value });
  }
  return Number(value);
}

export function parseHookExecutor(value: unknown): HookExecutor | undefined {
  if (value === undefined) return undefined;
  if (value !== 'caller' && value !== 'runner') throw validationError('Hook executor must be caller or runner.');
  return value;
}

// The help of the options that seed context/current-task.md, shared by start and child create.
export const CONTEXT_OPTION_TEXT = {
  goal: 'goal of the task, written into context/current-task.md',
  background: 'why the task exists, written into context/current-task.md',
  expectedOutput: 'what the task should deliver, written into context/current-task.md',
  contextFile: 'UTF-8 file whose text is added to context/current-task.md under Additional Context',
  contextStdin: 'read text from stdin and add it to context/current-task.md under Additional Context',
  taskType: 'free-form task type shown in context/current-task.md (default: custom)',
  workspaceName: 'display name of the workspace, kept in the manifest; without it the slug is shown'
} as const;

export async function readContextOptions(opts: Record<string, unknown>, stdin: Readable): Promise<ContextSeed> {
  const seed: ContextSeed = {
    goal: opts.goal as string | undefined,
    background: opts.background as string | undefined,
    successCriteria: opts.successCriteria as string[] | undefined,
    knownFacts: opts.knownFact as string[] | undefined,
    constraints: opts.constraint as string[] | undefined,
    expectedOutput: opts.expectedOutput as string | undefined,
    openQuestions: opts.openQuestion as string[] | undefined,
    taskType: opts.taskType as string | undefined,
    workspaceName: opts.workspaceName as string | undefined,
    baseRefs: parseBaseRefs(opts.baseRef as string[] | undefined)
  };
  let contextText = '';
  if (opts.contextFile) {
    contextText += await fs.readFile(opts.contextFile as string, 'utf8');
  }
  if (opts.contextStdin) {
    contextText += await new Promise<string>((resolve, reject) => {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk) => {
        data += chunk;
      });
      stdin.on('end', () => resolve(data));
      stdin.on('error', reject);
    });
  }
  if (contextText.trim()) {
    seed.contextText = contextText;
  }
  return seed;
}
