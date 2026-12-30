import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { cliName, displayName } from './distribution.js';
import type { UnknownKey } from './schema-check.js';

// The keys that a file has and this version does not know. Reading leaves them out (see checkFileContent) and notes them
// here; the command says so once, next to its result or its error. Outside of a command nothing is noted: a background
// process has nobody to tell.

/** A file with keys that this version does not know, by their full paths, in the notation of `details.unknownKeys`. */
export interface UnknownKeysOfFile {
  filePath: string;
  unknownKeys: string[];
}

/** An entry of `warnings` in the envelope of a result. */
export interface FileWarning {
  code: 'unknown-key';
  /** Null in the last entry of more than `MAX_WARNINGS`, which only counts the rest. */
  filePath: string | null;
  unknownKeys: string[];
  /** How many more unknown keys the file has than `unknownKeys` names. */
  otherKeys?: number;
  /** How many other files of the same name have exactly these unknown keys, or, without `filePath`, how many are not listed. */
  otherFiles?: number;
  message: string;
}

// A scan can read hundreds of files that a newer version wrote, and one file can have an unknown key in every entry.
export const MAX_WARNINGS = 10;
export const MAX_KEYS = 20;

const noted = new AsyncLocalStorage<Map<string, UnknownKeysOfFile>>();

// A file that is read twice can have lost keys in between, as when a command takes a repo out of a manifest: all that it had
// while the command ran are named.
function note(files: Map<string, UnknownKeysOfFile> | undefined, id: string, { filePath, unknownKeys }: UnknownKeysOfFile): void {
  files?.set(id, { filePath, unknownKeys: [...new Set([...files.get(id)?.unknownKeys ?? [], ...unknownKeys])] });
}

/** Runs a command that reports what is noted while it runs; one that runs inside another one shares its notes. */
export function withFileWarnings<T>(work: () => Promise<T>): Promise<T> {
  return noted.getStore() ? work() : noted.run(new Map(), work);
}

/** What `work` finds, for a result of its own. The command reports it all the same. */
export async function unknownKeysFoundIn(work: () => Promise<unknown>): Promise<UnknownKeysOfFile[]> {
  const own = new Map<string, UnknownKeysOfFile>();
  await noted.run(own, work);
  for (const [id, file] of own) note(noted.getStore(), id, file);
  return [...own.values()];
}

/** For a copy of a file that is reported where it came from. */
export function withoutFileWarnings<T>(work: () => Promise<T>): Promise<T> {
  return noted.run(new Map(), work);
}

export function keyPath({ path: at, key }: UnknownKey): string {
  return [...at, key].join('.');
}

// The same file can be read under two paths, with and without a symbolic link.
function identity(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

export function noteUnknownKeys(filePath: string, unknown: UnknownKey[]): void {
  if (unknown.length > 0) {
    note(noted.getStore(), identity(filePath), { filePath, unknownKeys: unknown.map(keyPath) });
  }
}

/** What the running command has to say about the files it read, at most `MAX_WARNINGS` entries and one that counts the rest. */
export function fileWarnings(): FileWarning[] {
  // Many tasks that one newer version wrote have the same unknown keys.
  const groups = new Map<string, UnknownKeysOfFile[]>();
  for (const file of noted.getStore()?.values() ?? []) {
    const key = JSON.stringify([path.basename(file.filePath), [...file.unknownKeys].sort()]);
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }
  const message = `This version does not know these keys and ignores them. Each is either misspelled or was written by a newer version of ${displayName()}: correct a misspelled key; a newer one can stay, and works after an upgrade with \`${cliName()} update apply --json\`.`;
  const listed = [...groups.values()];
  const warnings = listed.slice(0, MAX_WARNINGS).map(([{ filePath, unknownKeys }, ...others]): FileWarning => ({
    code: 'unknown-key', filePath, unknownKeys: unknownKeys.slice(0, MAX_KEYS),
    ...(unknownKeys.length > MAX_KEYS ? { otherKeys: unknownKeys.length - MAX_KEYS } : {}),
    ...(others.length > 0 ? { otherFiles: others.length } : {}),
    message
  }));
  const rest = listed.slice(MAX_WARNINGS).flat().length;
  return rest === 0 ? warnings : [...warnings, { code: 'unknown-key', filePath: null, unknownKeys: [], otherFiles: rest, message: `${rest} more ${rest === 1 ? 'file has' : 'files have'} keys that this version does not know.` }];
}

/** The same as one line of text. */
export function fileWarningText({ filePath, unknownKeys, otherKeys, otherFiles, message }: FileWarning): string {
  if (filePath === null) return `warning: ${message}`;
  const files = `${filePath}${otherFiles ? ` and ${otherFiles} other ${otherFiles === 1 ? 'file' : 'files'}` : ''}`;
  return `warning: unknown keys in ${files}: ${unknownKeys.join(', ')}${otherKeys ? ` and ${otherKeys} more` : ''}. ${message}`;
}
