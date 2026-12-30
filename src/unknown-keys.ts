import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import type { z } from 'zod';
import { checkFileContent, contentAt, copyContent, type UnknownKey } from './schema-check.js';

// How a file keeps the keys that this version does not know when it is written again. What the CLI works with never has
// them, so that they cannot get into a result or a decision: they are taken from the file at the moment of writing.

type Path = UnknownKey['path'];

/** YAML text of a file, or of the part of one that belongs at `path`. */
export interface FileText {
  path: Path;
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The content of the first text, a whole file, with the others in their places where it has nothing. Null when a text is
// no YAML. `exact` reads whole numbers of any size as they are.
function contentOf([file, ...parts]: FileText[], exact = false): unknown {
  try {
    const [content, ...added] = [file!, ...parts].map(({ text }) => YAML.parse(text, { intAsBigInt: exact, logLevel: 'error' }) as unknown);
    parts.forEach(({ path }, index) => {
      const parent = contentAt(content, path.slice(0, -1)) as Record<string, unknown>;
      parent[path.at(-1)!] ??= added[index];
    });
    return content;
  } catch {
    return null;
  }
}

interface FileContent {
  /** As it is in the file. */
  file: unknown;
  /** The same without the unknown keys. */
  known: unknown;
  /** As it is in the file, with exact numbers. */
  exact: unknown;
}

// `next` with these keys of the file, each behind the key that it is behind there. An object that is not in `next` any more
// takes its keys with it, and so does an item of a list that is not the same any more: nothing tells which one it is now.
function putBack(next: unknown, from: FileContent, keys: UnknownKey[]): unknown {
  if (keys.length === 0) return next;
  const below = (name: string | number, item: unknown) => putBack(
    item,
    { file: contentAt(from.file, [name]), known: contentAt(from.known, [name]), exact: contentAt(from.exact, [name]) },
    keys.filter(({ path }) => path[0] === name).map(({ path, key }) => ({ path: path.slice(1), key }))
  );
  if (Array.isArray(next)) {
    return next.map((item, index) => (isDeepStrictEqual(item, contentAt(from.known, [index])) ? below(index, item) : item));
  }
  if (!isRecord(next)) return next;
  const own = new Set(keys.filter(({ path }) => path.length === 0).map(({ key }) => key));
  const entries = Object.entries(next).map(([name, item]): [string, unknown] => [name, below(name, item)]);
  let behind = 0;
  for (const name of Object.keys(from.file as object)) {
    const index = entries.findIndex(([entry]) => entry === name);
    if (index >= 0) behind = index + 1;
    else if (own.has(name)) entries.splice(behind++, 0, [name, copyContent(contentAt(from.exact, [name]))]);
  }
  return Object.fromEntries(entries);
}

/**
 * `content`, the new text of a YAML file, with the keys that the file has now and this version does not know, and with its
 * `schema_version` when `content` has none. Without any of them it is `content` as it is. `texts` is the text of the file,
 * and then of parts that come back with `content`.
 *
 * A key only stays when this version still ignores it there: what it reads from the file must be what it meant to write.
 */
export function withFileKeys(content: string, schema: z.ZodType, texts: FileText[]): string {
  const file = contentOf(texts);
  const read = checkFileContent(schema, file);
  if (!read.success) return content;
  const next = YAML.parse(content) as Record<string, unknown>;
  const keys = [...read.unknown];
  if (contentAt(file, ['schema_version']) !== undefined && next.schema_version === undefined) keys.push({ path: [], key: 'schema_version' });
  if (keys.length === 0) return content;
  const from = { file, known: read.known, exact: contentOf(texts, true) };
  const meant = checkFileContent(schema, next);
  const withKeys = (chosen: UnknownKey[]) => YAML.stringify(putBack(next, from, chosen), { lineWidth: 0 });
  const meansTheSame = (text: string) => {
    const again = checkFileContent(schema, YAML.parse(text));
    return again.success && meant.success && isDeepStrictEqual(again.data, meant.data);
  };
  const all = withKeys(keys);
  if (meansTheSame(all)) return all;
  return withKeys(keys.reduce<UnknownKey[]>((kept, key) => (meansTheSame(withKeys([...kept, key])) ? [...kept, key] : kept), []));
}
