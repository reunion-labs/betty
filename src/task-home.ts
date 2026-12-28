import fs from 'node:fs/promises';
import path from 'node:path';
import { exists } from './fsutil.js';
import { rootPaths, unguardedRootStorage } from './paths.js';
import { shellWord } from './shell.js';
import { activeTaskAt } from './task-relations.js';

// `resolveTask` takes any task directory, also one of another agent root, but what a root records about its tasks, such
// as their Hook runs, is only found in that root. A command that reads it asks here first.

async function realPath(target: string): Promise<string> {
  return fs.realpath(target).catch(() => target);
}

// The directory is looked at first: it settles the usual case without reading a manifest, and it is right for a task
// whose id a copy of its directory has as well. A task reached through a link of its own is found by its id.
async function isTaskOf(root: string, taskRoot: string, taskId: string): Promise<boolean> {
  return (await realPath(path.dirname(taskRoot))) === (await realPath(rootPaths(root).tasks)) || (await activeTaskAt(root, taskRoot, taskId)) !== null;
}

// The agent root whose tasks/ holds the task, or null when it is in none: a directory counts when it has a config
// directory of this product.
async function rootOf(taskRoot: string): Promise<string | null> {
  for (const candidate of [taskRoot, await realPath(taskRoot)]) {
    const tasksDir = path.dirname(candidate);
    const root = path.dirname(tasksDir);
    if (path.basename(tasksDir) === 'tasks' && await exists(path.join(root, unguardedRootStorage(root).configDirName))) {
      return root;
    }
  }
  return null;
}

export interface TaskElsewhere {
  message: string;
  hint: string;
  details: { taskRoot: string; root: string; taskAgentRoot: string | null };
}

/** What to say about the Hook runs of a task that is not one of `root`; null for a task that is. */
export async function taskElsewhere(root: string, taskRoot: string, taskId: string): Promise<TaskElsewhere | null> {
  if (await isTaskOf(root, taskRoot, taskId)) {
    return null;
  }
  const home = await rootOf(taskRoot);
  return {
    message: 'The task is not in this agent root.',
    hint: `The Hook runs of a task are recorded in its own agent root. Run the command again with ${home === null ? '--root <agent-root>, the root whose tasks/ directory holds the task' : `--root ${shellWord(home)}`}.`,
    details: { taskRoot, root, taskAgentRoot: home }
  };
}
