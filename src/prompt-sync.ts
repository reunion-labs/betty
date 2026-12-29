import fs from 'node:fs/promises';
import path from 'node:path';
import { cliName } from './distribution.js';
import { asCliError, validationError } from './errors.js';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { assertHookOperationAvailable, recoverEmptyHookOperation } from './hooks-operation-store.js';
import { preparePersonalPromptSnapshot, readManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { normalizePersonalPrompt, readPersonalPrompt } from './personal-prompt.js';
import { taskDirectories, type TaskDirectory } from './task-query.js';
import { resolveTask } from './task-resolver.js';
import { assertCheckoutProviders } from './task-validation.js';
import { replaceTaskFile, taskSurfaceContents } from './templates.js';
import type { Manifest } from './types.js';

const GUIDE = 'AGENTS.md';

export interface PromptSyncOptions {
  all?: boolean;
  execute?: boolean;
}

/** A task whose snapshot of the personal prompt is not the current one. */
interface ChangedTask {
  name: string;
  id: string;
  taskRoot: string;
  change: 'add' | 'replace' | 'remove';
  previousChars: number;
  chars: number;
  /** Whether AGENTS.md is not what the manifest renders, so that writing it replaces more than the prompt. */
  agentsDrifted: boolean;
}

interface FailedTask {
  name: string;
  taskRoot: string;
  error: { code: string; message: string; hint?: string; details?: Record<string, unknown> };
}

interface PlannedUpdate {
  task: ChangedTask;
  slug: string;
  guide: string;
}

export interface PromptSyncResult {
  [key: string]: unknown;
  dryRun: boolean;
  prompt: { configPath: string; configured: boolean; chars: number };
  changed: ChangedTask[];
  unchanged: string[];
  failed: FailedTask[];
  counts: { changed: number; unchanged: number; failed: number };
  notice?: string;
}

const RUNNING_SESSIONS = `An Agent session that is already running may keep to the rules it read at its start until it is resumed or its context is compacted. This differs between clients: some read a changed ${GUIDE} by themselves.`;

/** The length in characters (Unicode code points), as --brief counts it. */
function chars(text: string): number {
  return Array.from(text).length;
}

// The named tasks, each once, or every task of the root. A task is matched by the place of its directory and not by its
// id, so that one whose manifest cannot be read is found too, and reported with its error.
async function selectTasks(root: string, inputs: string[]): Promise<TaskDirectory[]> {
  const active = (await taskDirectories(root)).sort((left, right) => left.name.localeCompare(right.name));
  if (inputs.length === 0) {
    return active;
  }
  const byPlace = new Map<string, TaskDirectory>();
  for (const task of active) {
    byPlace.set(await fs.realpath(task.taskRoot), task);
  }
  const selected = new Set<TaskDirectory>();
  for (const input of inputs) {
    const taskRoot = await resolveTask(root, input);
    const task = byPlace.get(await fs.realpath(taskRoot));
    if (!task) {
      throw validationError('The task must be an active task of this agent root.', 'Pass tasks under this agent root by their directory name, id or slug; nothing was changed.', {
        taskRoot,
        tasksDir: rootPaths(root).tasks
      });
    }
    selected.add(task);
  }
  return [...selected];
}

// What the current prompt changes in a task; null when the task has it already.
async function planUpdate({ name, taskRoot }: TaskDirectory, prompt: string): Promise<PlannedUpdate | null> {
  const manifest = await readManifest(taskRoot);
  const previous = normalizePersonalPrompt(manifest.task.personal_prompt ?? '');
  if (previous === prompt) {
    return null;
  }
  // Without the provider of a checkout type, its lines would be missing in the file.
  assertCheckoutProviders(manifest.repos);
  const render = (value: Manifest) => taskSurfaceContents(taskRoot, value)[GUIDE]!;
  const guide = render({ ...manifest, task: { ...manifest.task, personal_prompt: prompt || null } });
  const current = await fs.readFile(path.join(taskRoot, GUIDE), 'utf8').catch(() => null);
  return {
    task: {
      name,
      id: manifest.task.id,
      taskRoot,
      change: previous === '' ? 'add' : prompt === '' ? 'remove' : 'replace',
      previousChars: chars(previous),
      chars: chars(prompt),
      // A sync that was killed between its two writes leaves the new file, which is no drift.
      agentsDrifted: current !== render(manifest) && current !== guide
    },
    slug: manifest.task.slug,
    guide
  };
}

// Under the operation lock of the task, which `start`, `add-repo`, `remove-repo`, `restore-repo` and `end` hold and an
// asynchronous Hook does not, so an install that still runs is no reason to skip the task. As for these commands, an
// interrupted operation that is not resolved keeps the task: its manifest may be half changed.
async function applyUpdate(root: string, directory: TaskDirectory, slug: string, prompt: string): Promise<PlannedUpdate | null> {
  const release = await acquireHookWorkspaceLock(root, `operation:${slug}`, directory.taskRoot);
  try {
    await recoverEmptyHookOperation(root, slug);
    await assertHookOperationAvailable(root, slug);
    const update = await planUpdate(directory, prompt);
    if (update) {
      const writeSnapshot = await preparePersonalPromptSnapshot(directory.taskRoot, prompt);
      // The manifest goes last: it says whether the task is up to date, so a sync that is killed in between does the
      // task again. In the other order the next one would take the old AGENTS.md for a current one.
      await replaceTaskFile(directory.taskRoot, path.join(directory.taskRoot, GUIDE), update.guide);
      await writeSnapshot();
    }
    return update;
  } finally {
    await release();
  }
}

/** `prompt sync`: gives existing tasks the current personal prompt. Without `execute` it only reads, and takes no lock. */
export async function syncPersonalPrompt(root: string, inputs: string[], options: PromptSyncOptions = {}): Promise<PromptSyncResult> {
  if (inputs.length > 0 && options.all) {
    throw validationError('prompt sync takes either tasks or --all.', 'Name the tasks, or pass --all for every active task of the agent root.', { tasks: inputs });
  }
  if (options.execute && inputs.length === 0 && !options.all) {
    throw validationError('prompt sync --execute requires tasks or --all.', `Preview with \`${cliName()} prompt sync --json\`, then name the tasks to change, or pass --all for every active task of the agent root.`);
  }
  const { configPath, configured, prompt } = await readPersonalPrompt(root);
  const changed: ChangedTask[] = [];
  const unchanged: string[] = [];
  const failed: FailedTask[] = [];
  for (const directory of await selectTasks(root, inputs)) {
    try {
      const planned = await planUpdate(directory, prompt);
      const update = planned && options.execute ? await applyUpdate(root, directory, planned.slug, prompt) : planned;
      if (update) {
        changed.push(update.task);
      } else {
        unchanged.push(directory.name);
      }
    } catch (error) {
      const { code, message, hint, details } = asCliError(error);
      failed.push({ ...directory, error: { code, message, hint, details } });
    }
  }
  return {
    dryRun: !options.execute,
    prompt: { configPath, configured, chars: chars(prompt) },
    changed,
    unchanged,
    failed,
    counts: { changed: changed.length, unchanged: unchanged.length, failed: failed.length },
    ...(changed.length > 0 ? { notice: RUNNING_SESSIONS } : {})
  };
}
