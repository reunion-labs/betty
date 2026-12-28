import fs from 'node:fs/promises';
import path from 'node:path';
import { cliName } from './distribution.js';
import { exists } from './fsutil.js';
import { rootPaths, unguardedRootStorage } from './paths.js';
import { shellWord } from './shell.js';

// `resolveTask` takes any task directory, also an archived one or one of another agent root, but what a root records
// about its tasks, such as their Hook runs, is only found in that root. A command that reads it asks here first.

async function realPath(target: string): Promise<string> {
  return fs.realpath(target).catch(() => target);
}

interface TaskHome {
  root: string;
  ended: boolean;
}

// The agent root that has the directory in its tasks/ or, once the task has ended, in its archive/; null when it is in
// none. A directory counts as a root when it has a config directory of this product.
async function homeOf(taskRoot: string): Promise<TaskHome | null> {
  const holder = path.dirname(taskRoot);
  const root = path.dirname(holder);
  const name = path.basename(holder);
  return ['tasks', 'archive'].includes(name) && await exists(path.join(root, unguardedRootStorage(root).configDirName)) ? { root, ended: name === 'archive' } : null;
}

export interface TaskElsewhere {
  message: string;
  hint: string;
  details: { taskRoot: string; root: string; taskAgentRoot: string | null };
}

/** What to say about the Hook runs of a task that is not an active one of `root`; null for a task that is. */
export async function taskElsewhere(root: string, taskRoot: string, taskId: string): Promise<TaskElsewhere | null> {
  const { tasks, archive } = rootPaths(root);
  const [real, holder, ownTasks, ownArchive] = await Promise.all([taskRoot, path.dirname(taskRoot), tasks, archive].map(realPath));
  if (path.dirname(real) === ownTasks) {
    return null;
  }
  // The real place decides, because a link can be anywhere. Only a task that was moved out of every root is one of the
  // root whose tasks/ still has a link to it.
  const actual = await homeOf(real);
  if (holder === ownTasks && actual === null) {
    return null;
  }
  // A path that is no link itself keeps its spelling: the root may be reached through a link that the caller knows.
  const linked = path.dirname(real) !== holder;
  const [first, second] = linked ? [actual, await homeOf(taskRoot)] : [await homeOf(taskRoot), actual];
  const endedHere = path.dirname(real) === ownArchive;
  const home = endedHere ? { root, ended: true } : first ?? second;
  const details = { taskRoot, root, taskAgentRoot: home?.root ?? null };
  if (home?.ended) {
    return {
      message: endedHere ? 'The task has ended.' : 'The task is not in this agent root.',
      hint: `The Hook runs of an ended task are listed by its id: \`${cliName()} hooks status --task-id ${shellWord(taskId)}${endedHere ? '' : ` --root ${shellWord(home.root)}`} --json\`.`,
      details
    };
  }
  // The task may have been given by the name of a link in tasks/ of this root, which the other root does not have.
  const realTask = linked && actual !== null ? ` and the real path of the task, \`${shellWord(real)}\`` : '';
  return {
    message: 'The task is not in this agent root.',
    hint: `The Hook runs of a task are recorded in its own agent root. Run the command again with ${home === null ? '`--root <agent-root>`, the root whose tasks/ directory holds the task' : `\`--root ${shellWord(home.root)}\`${realTask}`}.`,
    details
  };
}
