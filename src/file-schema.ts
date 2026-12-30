import { cliName, displayName } from './distribution.js';
import { SUBCODES, subcodeDetails, type SubcodeDetails } from './error-subcodes.js';
import { keyPath } from './file-warnings.js';
import type { MisspelledKey } from './guarded-keys.js';
import type { RefusedKeys, SchemaIssue } from './schema-check.js';

// Why a file on disk does not fit the schema of this CLI, when the reason may be that a newer version wrote it. Keys that
// are not known are no failure by themselves (see checkFileContent): they are named here when something else is wrong as
// well, when another form of the entry has them, or when one looks like a key that must not be missed. This only words the
// failure. It is for files that were read, not for values about to be written.

/** What the details of such a failure add; empty when neither reason applies. */
export type FileSchemaDetails = Partial<SubcodeDetails> & {
  fileVersion?: number;
  supportedVersion?: number;
  /** The full path of each key the schema does not know, joined with dots like the paths in `details.issues`. */
  unknownKeys?: string[];
};

// A union reports the issues of each of its forms, and a form also calls the keys of the other forms unknown: only a
// key that no form knows is unknown.
function unknownKeyPaths(issues: SchemaIssue[]): string[] {
  const paths = issues.flatMap((issue) => {
    if (issue.code === 'unrecognized_keys') {
      return (issue.keys as string[]).map((key) => [...issue.path, key].join('.'));
    }
    if (issue.code === 'invalid_union') {
      const [first, ...others] = (issue.unionErrors as Array<{ issues: SchemaIssue[] }>).map((form) => unknownKeyPaths(form.issues));
      return first.filter((key) => others.every((form) => form.includes(key)));
    }
    return [];
  });
  return [...new Set(paths)];
}

/**
 * Classifies the failed check of `value`, the parsed content of a file. `supportedVersion` is the highest
 * `schema_version` this CLI reads, left out for a file that has none. A higher version comes first: the unknown keys of
 * such a file only follow from it.
 */
export function fileSchemaDetails(value: unknown, issues: SchemaIssue[], supportedVersion?: number): FileSchemaDetails {
  const fileVersion = (value as { schema_version?: unknown } | null | undefined)?.schema_version;
  if (supportedVersion !== undefined && typeof fileVersion === 'number' && Number.isInteger(fileVersion) && fileVersion > supportedVersion) {
    return { ...subcodeDetails(SUBCODES.unsupportedFileVersion, false), fileVersion, supportedVersion };
  }
  const unknownKeys = unknownKeyPaths(issues);
  return unknownKeys.length > 0 ? { ...subcodeDetails(SUBCODES.unknownKey, false), unknownKeys } : {};
}

function misspelledHint(key: MisspelledKey): string {
  return key.opposite
    ? `${keyPath(key)} says the opposite of ${key.meant}, the key that this version knows: write ${key.meant} instead, with the opposite value.`
    : `${keyPath(key)} looks like a misspelled ${key.meant}: write ${key.meant} instead.`;
}

/**
 * The hint of the failure: `repair`, which says how to fix the file, unless the file is right and this CLI too old.
 * `refused` are the unknown keys that are a mistake by themselves.
 */
export function fileSchemaHint(details: FileSchemaDetails, filePath: string, repair: string, refused: Partial<RefusedKeys> = {}): string {
  const { misplaced = [], misspelled = [] } = refused;
  const upgrade = `\`${cliName()} update apply --json\``;
  if (details.subcode === SUBCODES.unsupportedFileVersion) {
    return `A newer version of ${displayName()} wrote ${filePath}: its schema_version is ${details.fileVersion}, and this version reads up to ${details.supportedVersion}. Leave the file as it is, upgrade with ${upgrade}, then run the command again.`;
  }
  const mistakes = [
    ...(misplaced.length > 0 ? [`This version knows ${misplaced.map(keyPath).join(' and ')}, but in an entry of another kind: change the kind of the entry, or take the key out.`] : []),
    // Each form of an entry reports the key.
    ...new Set(misspelled.map(misspelledHint)),
    ...(misspelled.length > 0 ? ['Such a key is not ignored like other unknown ones, because the default of the right key would take effect.'] : [])
  ];
  if (mistakes.length > 0) {
    return [repair, ...mistakes].join(' ');
  }
  if (details.subcode === SUBCODES.unknownKey) {
    return `${repair} The keys in details.unknownKeys are no error by themselves: once the rest is right, this version ignores them. One that is misspelled can be what is wrong, so correct it. One that was written by a newer version of ${displayName()} can stay: upgrade with ${upgrade} to use it.`;
  }
  return repair;
}
