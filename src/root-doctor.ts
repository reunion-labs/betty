import fs from 'node:fs/promises';
import path from 'node:path';
import { cliName } from './distribution.js';
import { SUBCODES } from './error-subcodes.js';
import { readBusinessRegistry } from './business.js';
import { readConfig } from './config.js';
import { asCliError, configError } from './errors.js';
import { unknownKeysFoundIn, type UnknownKeysOfFile } from './file-warnings.js';
import { exists } from './fsutil.js';
import { listHookLocks } from './hooks-lock.js';
import { recorderAlive } from './hooks-process.js';
import { manifestRelativePath } from './manifest.js';
import { rootPaths } from './paths.js';
import { readPluginsConfig } from './plugins.js';
import { readPoolConfig } from './pool-config.js';
import { PROTECTED_STAGING, isTerminatingName, previewTerminating, skippedHint, type TerminatingSentinel } from './reclaim.js';
import { readRegistry } from './registry.js';
import { shellWord } from './shell.js';
import { scanTasks } from './task-query.js';

// `doctor` without a task: what is left over or damaged in the agent root. It is a list and no verdict, so it has no
// field that says whether the root is well. It reads only, takes no lock, and leaves every decision to the reader:
// each entry has the command for the next step, and that one deletes only what is certain to be no work.

/** One kind of finding. What could not be looked for has `count` null and says why in `error`. */
export interface RootFindings<T> {
  count: number | null;
  items: T[];
  /** What the entries are and what to do, when there is one. */
  hint?: string;
  error?: { code: string; message: string };
}

export interface LeftoverItem extends TerminatingSentinel {
  /** When the directory got its name, from the time in it; null for a name without one. */
  since: string | null;
  nextCommand: string;
}

export interface NoManifestItem {
  path: string;
  /** Null, like `entryCount`, when the directory cannot be looked into; `error` then says why. */
  empty: boolean | null;
  /** The newest modification time of the directory and what is directly in it. */
  modifiedAt: string | null;
  entryCount: number | null;
  /** The first of the names in it, in order. */
  entries: string[];
  error?: string;
  nextCommand: string;
}

export interface BrokenManifestItem {
  name: string;
  path: string;
  error: { code: string; subcode?: string; message: string };
  nextCommand: string;
}

export interface RootDoctorResult {
  root: string;
  leftovers: RootFindings<LeftoverItem>;
  withoutManifest: RootFindings<NoManifestItem>;
  brokenManifests: RootFindings<BrokenManifestItem>;
  /** The files of the root itself with keys that this version ignores; absent when there is none. */
  unknownKeys?: RootFindings<UnknownKeysOfFile>;
  /** What this command does not look at, with the command that does. */
  notChecked: Array<{ what: string; nextCommand: string }>;
}

const LISTED_ENTRIES = 10;

// The commands name the root, because they are copied: without it, one of a root that was given by --root or in the
// environment of this run would work on another root.
function rootOption(root: string): string {
  return ` --root ${shellWord(root)}`;
}

async function findings<T>(look: () => Promise<{ items: T[]; hint: string }>): Promise<RootFindings<T>> {
  try {
    const { items, hint } = await look();
    return { count: items.length, items, ...(items.length > 0 ? { hint } : {}) };
  } catch (error) {
    const { code, message } = asCliError(error);
    return { count: null, items: [], error: { code, message } };
  }
}

// `end` and `archive prune` end the name with the time in milliseconds and a random id.
function since(name: string): string | null {
  const time = /(\d{13})-[^-]+$/.exec(name);
  return time ? new Date(Number(time[1])).toISOString() : null;
}

async function leftoverCommand(root: string, sentinel: TerminatingSentinel): Promise<string> {
  if (sentinel.skipReason === null) {
    return `${cliName()} gc --json${rootOption(root)}`;
  }
  if (sentinel.skipReason === 'task-locked') {
    return `${cliName()} hooks locks --json${rootOption(root)}`;
  }
  const held: string[] = [];
  for (const directory of PROTECTED_STAGING) {
    const target = path.join(sentinel.path, directory);
    if (await exists(target)) held.push(target);
  }
  // Neither is there to see when the staging directory cannot be searched: the command then shows that.
  return `find ${(held.length > 0 ? held : [sentinel.path]).map(shellWord).join(' ')} ! -type d`;
}

async function leftovers(root: string): Promise<{ items: LeftoverItem[]; hint: string }> {
  const items: LeftoverItem[] = [];
  for (const sentinel of (await previewTerminating(root)).sentinels) {
    items.push({ ...sentinel, since: since(path.basename(sentinel.path)), nextCommand: await leftoverCommand(root, sentinel) });
  }
  const skipped = items.flatMap(({ skipReason }) => (skipReason === null ? [] : [{ reason: skipReason }]));
  const hint = [
    'These directories are what is left of ended tasks, and with the kind pruned-archive of archives that an interrupted archive prune was deleting. A task that has just ended is still being deleted in the background, so an entry of kind task whose since is a few minutes ago is normal and goes away by itself.',
    ...(skipped.length < items.length ? [`\`${cliName()} gc --json${rootOption(root)}\` deletes every entry with skipReason null at once.`] : []),
    ...(skipped.length > 0 ? [skippedHint(skipped, 'leaves', rootOption(root))] : [])
  ].join(' ');
  return { items, hint };
}

function isGone(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code as string);
}

// For the `catch` of a look at something that may not be there: `value` then, and any other failure is thrown.
function absent<T>(value: T): (error: unknown) => T {
  return (error) => {
    if (isGone(error)) return value;
    throw error;
  };
}

// Null for a directory that has a manifest after all, or is gone.
async function withoutManifestItem(directory: string): Promise<NoManifestItem | null> {
  const word = shellWord(directory);
  let modified: number | null = null;
  try {
    modified = (await fs.stat(directory)).mtimeMs;
    const entries = (await fs.readdir(directory)).sort();
    if (await fs.access(path.join(directory, manifestRelativePath)).then(() => true, absent(false))) {
      return null;
    }
    for (const entry of entries) {
      // One that has gone since it was listed says nothing about the directory.
      const stat = await fs.lstat(path.join(directory, entry)).catch(absent(null));
      modified = Math.max(modified, stat?.mtimeMs ?? 0);
    }
    return {
      path: directory, empty: entries.length === 0, modifiedAt: new Date(modified).toISOString(), entryCount: entries.length, entries: entries.slice(0, LISTED_ENTRIES),
      nextCommand: entries.length === 0 ? `rmdir ${word}` : `find ${word} ! -type d | head -n 50`
    };
  } catch (error) {
    if (isGone(error)) {
      return null;
    }
    return {
      path: directory, empty: null, modifiedAt: modified === null ? null : new Date(modified).toISOString(), entryCount: null, entries: [], error: (error as Error).message,
      nextCommand: `ls -la ${word}`
    };
  }
}

// The directories that `ls` leaves out because they have no manifest. Like `ls`, this looks at directories only: a
// plain file or a symbolic link in tasks/ is no task and nothing that a command of this CLI left there.
async function withoutManifest(root: string): Promise<{ items: NoManifestItem[]; hint: string }> {
  const { tasks } = rootPaths(root);
  const listed = await fs.readdir(tasks, { withFileTypes: true }).catch(absent([]));
  const names = listed.filter((entry) => entry.isDirectory() && !isTerminatingName(entry.name)).map((entry) => entry.name).sort();
  // `start` and `child create` hold the operation lock of the slug from before they make the directory until its
  // manifest is there. The order matters: a directory listed while its task was made is either still locked now, or has
  // its manifest by the time it is looked for.
  const creating = new Set((await listHookLocks(root)).filter((lock) => lock.taskId.startsWith('operation:') && recorderAlive(lock)).map((lock) => lock.taskId.slice('operation:'.length)));
  const items: NoManifestItem[] = [];
  for (const name of names) {
    const slug = /^task-(.+)-[0-9a-f]{8}$/.exec(name)?.[1];
    const item = slug !== undefined && creating.has(slug) ? null : await withoutManifestItem(path.join(tasks, name));
    if (item) items.push(item);
  }
  return {
    items,
    hint: 'These directories in tasks/ have no manifest, so no other command sees them. An interrupted start leaves one, and anybody can have put files there. rmdir deletes an empty one and nothing else. For any other, nextCommand lists up to 50 of the files in it, and nothing when it has only directories: look at them, then move the directory out of tasks/ or delete it yourself. An entry with an error cannot be looked into: see to its permissions first.'
  };
}

async function brokenManifests(root: string): Promise<{ items: BrokenManifestItem[]; hint: string }> {
  const items: BrokenManifestItem[] = [];
  for (const { name, taskRoot, entry } of await scanTasks(root)) {
    const error = entry.error as { code: string; message: string; details?: Record<string, unknown> } | undefined;
    if (error) {
      const subcode = error.details?.subcode;
      items.push({
        name, path: taskRoot, error: { code: error.code, ...(typeof subcode === 'string' ? { subcode } : {}), message: error.message },
        nextCommand: `${cliName()} doctor ${shellWord(taskRoot)} --json${rootOption(root)}`
      });
    }
  }
  return {
    items,
    hint: `The manifest of these tasks is there but cannot be used. nextCommand checks one of them; \`${cliName()} ls --json${rootOption(root)}\` has the file, the place in it and the repair in the error of each. When the subcode is ${SUBCODES.unsupportedFileVersion}, a newer version wrote the file: leave it as it is and upgrade with \`${cliName()} update apply --json\`.`
  };
}

// A file that cannot be used is no finding here: every command that reads it fails and says what is wrong.
async function unknownKeys(root: string): Promise<UnknownKeysOfFile[]> {
  return unknownKeysFoundIn(async () => {
    for (const read of [readRegistry, readBusinessRegistry, readConfig, readPoolConfig, async (at: string) => readPluginsConfig(at)]) {
      await read(root).catch(() => undefined);
    }
  });
}

export async function doctorRoot(root: string): Promise<RootDoctorResult> {
  try {
    // `.` in it can only be looked up when what is in the root can be: otherwise nothing would be found, and all look well.
    await fs.stat(`${root}/.`);
  } catch (error) {
    throw configError('The agent root cannot be read.', `Pass the right one with \`--root <agent-root>\`, or create it with \`${cliName()} init --json\`.`, { root, reason: (error as Error).message });
  }
  const ignored = await unknownKeys(root);
  return {
    root,
    leftovers: await findings(() => leftovers(root)),
    withoutManifest: await findings(() => withoutManifest(root)),
    brokenManifests: await findings(() => brokenManifests(root)),
    ...(ignored.length === 0 ? {} : { unknownKeys: {
      count: ignored.length, items: ignored,
      hint: 'This version ignores these keys of the files of the agent root. Each is either misspelled, which you correct, or was written by a newer version, and works after an upgrade.'
    } }),
    notChecked: [
      { what: 'Locks of running or interrupted commands and Hooks', nextCommand: `${cliName()} hooks locks --json${rootOption(root)}` },
      { what: 'Hook records of ended tasks that can be deleted (a preview)', nextCommand: `${cliName()} hooks prune --json${rootOption(root)}` }
    ]
  };
}
