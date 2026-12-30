import type { z } from 'zod';
import type { UnknownKey } from './schema-check.js';

// A few optional keys turn something off, let a Hook refuse an operation, or limit what a program does. To ignore a
// misspelled one is to go on with its default, which does the opposite of what the file asks for: the Hooks of a repository
// run, or nothing stops the end of a task, and the warning comes when that is done. So an unknown key that looks like one of
// them, in an object without it, is taken for that key and not for one of a newer version. This is the only place that says
// what looks like it; the schema of a file says which of its keys are meant (`guardKeys`).

export interface GuardedKey {
  /** Where the objects are that can have the key; `*` stands for any name or index. */
  path: string[];
  key: string;
  /** Whether this object can have it, for an entry with several forms. */
  when?: (object: Record<string, unknown>) => boolean;
}

/** An unknown key that is taken for a guarded one. */
export interface MisspelledKey extends UnknownKey {
  meant: string;
  /** It says the opposite of `meant`, so its value has to be turned around as well. */
  opposite: boolean;
}

const OPPOSITES: Record<string, string[]> = { enabled: ['disable', 'disabled'] };

const guardedKeys = new WeakMap<z.ZodType, GuardedKey[]>();

/** Names the keys of a file for which `checkFileContent` refuses a misspelling. `schema` is that of the whole file. */
export function guardKeys<S extends z.ZodType>(schema: S, keys: GuardedKey[]): S {
  guardedKeys.set(schema, keys);
  return schema;
}

const letters = (key: string) => key.toLowerCase().replace(/[-_]/g, '');

// The same, or one letter more, less or different, or two neighbours the other way round.
function sameButForASlip(left: string, right: string): boolean {
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  let same = 0;
  while (same < short.length && short[same] === long[same]) same += 1;
  const [one, other] = [short.slice(same), long.slice(same)];
  return one === other || one === other.slice(1) || one.slice(1) === other.slice(1)
    || (one.slice(2) === other.slice(2) && one[0] === other[1] && one[1] === other[0]);
}

/** The guarded key that this unknown key of `object` is taken for, or null. */
export function misspelledKey(schema: z.ZodType, { path, key }: UnknownKey, object: Record<string, unknown>): MisspelledKey | null {
  for (const guarded of guardedKeys.get(schema) ?? []) {
    const here = guarded.path.length === path.length && guarded.path.every((part, index) => part === '*' || part === path[index]);
    if (!here || Object.hasOwn(object, guarded.key) || guarded.when?.(object) === false) continue;
    const opposite = OPPOSITES[guarded.key]?.includes(letters(key)) ?? false;
    if (opposite || sameButForASlip(letters(key), guarded.key)) return { path, key, meant: guarded.key, opposite };
  }
  return null;
}
