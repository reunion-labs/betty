import fs from 'node:fs';
import path from 'node:path';

/** What `end --dry-run` says about the size of `context/`, which goes into the archive as a whole. Paths are relative to the task root. */
export interface ContextSize {
  /** The apparent sizes of the files together, not the disk blocks they take. */
  bytes: number;
  /** Everything that is no directory; a symbolic link counts as itself. */
  files: number;
  /** The largest direct children of `context/`, the largest first. */
  largest: Array<{ path: string; bytes: number }>;
  /** Directories that could not be read, so that what is in them is missing from the numbers. */
  unreadable: string[];
  /** The count stopped at a limit: the numbers are then lower bounds. */
  truncated: boolean;
}

const MAX_LARGEST = 5;
const MAX_UNREADABLE = 20;

export interface ContextSizeLimits {
  maxEntries?: number;
  maxMs?: number;
  now?: () => number;
}

/**
 * Counts `context/` without following symbolic links, at most `maxEntries` entries and for at most `maxMs`. Directories
 * are read level by level, so that a stopped count has seen all the direct children before any of them in depth. The
 * calls are synchronous: they take a fraction of the time, and `end` has nothing else to do meanwhile.
 */
export function measureContext(taskRoot: string, { maxEntries = 50_000, maxMs = 2000, now = () => performance.now() }: ContextSizeLimits = {}): ContextSize {
  const deadline = now() + maxMs;
  const children = new Map<string, number>();
  const unreadable: string[] = [];
  const directories: Array<{ directory: string; child?: string }> = [{ directory: 'context' }];
  let [bytes, files, entries, truncated] = [0, 0, 0, false];
  // Adds up one directory and queues those in it. False when a limit is reached. The time is looked at for the directory
  // itself as well, because one without entries, or one that cannot be read, has nothing else to look at it for.
  const count = (directory: string, child: string | undefined): boolean => {
    if (now() >= deadline) return false;
    const opened = fs.opendirSync(path.join(taskRoot, directory));
    try {
      for (let entry = opened.readSync(); entry !== null; entry = opened.readSync()) {
        if (entries >= maxEntries || now() >= deadline) return false;
        entries += 1;
        const relative = `${directory}/${entry.name}`;
        const stat = fs.lstatSync(path.join(taskRoot, relative), { throwIfNoEntry: false });
        if (!stat) continue;
        const top = child ?? relative;
        const size = stat.isDirectory() ? 0 : stat.size;
        children.set(top, (children.get(top) ?? 0) + size);
        if (stat.isDirectory()) {
          directories.push({ directory: relative, child: top });
        } else {
          files += 1;
          bytes += size;
        }
      }
      return true;
    } finally {
      opened.closeSync();
    }
  };
  for (const { directory, child } of directories) {
    try {
      if (!count(directory, child)) {
        truncated = true;
        break;
      }
    } catch (error) {
      // A directory that went away meanwhile is not there to be archived either.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && unreadable.length < MAX_UNREADABLE) unreadable.push(directory);
    }
  }
  const largest = [...children]
    .sort(([left, leftBytes], [right, rightBytes]) => rightBytes - leftBytes || left.localeCompare(right, 'en'))
    .slice(0, MAX_LARGEST)
    .map(([child, size]) => ({ path: child, bytes: size }));
  return { bytes, files, largest, unreadable: unreadable.sort(), truncated };
}
