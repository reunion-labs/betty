import fs from 'node:fs';
import path from 'node:path';
import { git, shellWord } from './shell.js';

// What the searches for branches and for stash entries that Git leaves out have in common: how they look at the files of
// a repository that Git cannot read, and how they say what to do.

const IGNORED = /^warning: ignoring (?:broken ref|ref with broken name) (refs\/.+)$/s;

/** The refs that `git for-each-ref`, run in English, says it leaves out: their file or their name is damaged. */
export function ignoredRefs(stderr: string): string[] {
  return stderr.split('\n').flatMap((line) => IGNORED.exec(line)?.[1] ?? []);
}

/** The directory of the repository: that of the clone or, for a worktree, the shared mirror. */
export function gitDirectory(repoPath: string): string {
  return path.resolve(repoPath, git(['rev-parse', '--git-common-dir'], repoPath).stdout.trim());
}

/** Whether an error says that there is no such file. */
export const isAbsent = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code as string);

/** Whether a file may be read. Where the file of a ref or its log would be, there can be a directory, which is no such file. */
export function access(file: string | Buffer): 'yes' | 'no' | 'missing' {
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return fs.statSync(file).isDirectory() ? 'missing' : 'yes';
  } catch (error) {
    return isAbsent(error) ? 'missing' : 'no';
  }
}

function mayEnter(directory: Buffer): boolean {
  try {
    fs.accessSync(directory, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export const isUtf8 = (bytes: Buffer) => Buffer.from(bytes.toString()).equals(bytes);

/**
 * A word for a shell command that stands for these bytes, also when they are not UTF-8 and cannot be printed: every POSIX
 * shell has a printf that knows octal numbers.
 */
export function wordOf(bytes: Buffer): string {
  if (isUtf8(bytes)) {
    return shellWord(bytes.toString());
  }
  const octal = [...bytes].map((byte) => (/[\w./-]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `\\${byte.toString(8).padStart(3, '0')}`));
  return `"$(printf '${octal.join('')}')"`;
}

/**
 * What to do about a file or directory that may not be read. When it is in a directory that may not be entered, only that
 * one can be changed, and of several the topmost.
 */
export function unlock(file: Buffer): string {
  const above = [...file.keys()].slice(1).filter((index) => file[index] === 0x2f).map((index) => file.subarray(0, index));
  const word = wordOf(above.find((directory) => !mayEnter(directory)) ?? file);
  return `${word} cannot be read. Make it readable, for example with \`chmod -R u+rwX ${word}\`.`;
}

/** One thing that Git leaves out or cannot read. */
export interface Unreadable {
  name: string;
  /** What is wrong, in a word or a few: of many things, those with the same cause need the same commands. */
  cause: string;
  /** What is wrong, and the commands that bring it back, keep the rest or let it go. It asks Git. */
  advice: () => string;
}

/**
 * Up to this many get their own commands, which take about a kilobyte each, and one thing can damage hundreds at once; of
 * more, only the first of each cause does.
 */
export const EACH = 2;
// These examples are together at most this many characters long, however long the paths are. The first is always there.
const ROOM = 3700;
// From this many on it is worth looking for one thing that damaged them all.
const MANY = 5;

/**
 * The hint about `items`. `opening` says what is wrong altogether. When there are more items than get their own commands,
 * `list` says where all of them are, and `more` what else helps then.
 */
export function unreadableHint(given: {
  opening: string[];
  items: Unreadable[];
  /** All causes, in the order in which the examples come. */
  causes: string[];
  /** The causes for which it is no use to look for one thing that damaged many. */
  apart?: string[];
  /** What one item and several are called. */
  what: string;
  several: string;
  list: string;
  /** What `list` has for them besides the cause, such as ` and its commit`; empty when it has no commit for any. */
  commits: string;
  more: string[];
}): string {
  const { opening, items, causes, apart = [], what, several, list, commits, more } = given;
  const advised = ({ name, advice }: Unreadable) => `${name}: ${advice()}`;
  const again = 'Then run the command again.';
  if (items.length <= EACH) {
    return [...opening, ...items.map(advised), again].join(' ');
  }
  const hint = [...opening];
  if (items.filter(({ cause }) => !apart.includes(cause)).length >= MANY) {
    hint.push(`So many at once usually come from one thing, such as a pack that is gone, a copy that is not complete or wrong permissions. Look for that first: bringing back missing objects from a backup or another checkout is less work than mending each ${what}.`);
  }
  const later: string[] = [];
  let length = 0;
  for (const cause of causes) {
    const all = items.filter((item) => item.cause === cause);
    if (all.length === 0) continue;
    const example = `Cause ${cause} (${all.length} of ${items.length}), for example ${advised(all[0]!)}`;
    if (length > 0 && length + example.length > ROOM) {
      later.push(`${cause} (${all.length} of ${items.length})`);
    } else {
      length += example.length;
      hint.push(example);
    }
  }
  if (later.length > 0) {
    hint.push(`The commands for cause ${later.join(', ')} come when these ${several} are mended and the command is run again.`);
  }
  hint.push(`All ${items.length} are in ${list}, each with its cause${commits}: do for every ${what} what the example with the same cause says${commits ? `, with the commit of that ${what} and not the one of the example` : ''}.`);
  return [...hint, ...more, again].join(' ');
}
