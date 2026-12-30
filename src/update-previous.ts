import fs from 'node:fs';
import { cliName } from './distribution.js';
import { activeVersion, atomicJson, bundledRuntimeDigest, readJson, runtimeDigest, updatePaths, type Installation } from './update-store.js';
import type { UpdateState } from './update.js';

/**
 * The generation that an update replaced, with what was known of it then. The digests are absent when an earlier
 * release made the switch; `version` is empty when the generation was gone before this was recorded.
 */
export interface PreviousGeneration {
  root: string; version: string; skills: Installation['skills'];
  runtimeDigest?: string; bundledRuntimeDigest?: string;
}
/**
 * `.updates/previous.json`: what `active` replaced, null when there is nothing earlier. It counts only while `active` is
 * selected. A file of its own, because every check writes state.json anew, `update recover` of an earlier bootstrap
 * included, which would drop a field that it does not know.
 */
interface PreviousRecord { active: string; generation: PreviousGeneration | null }

function readRecord(root: string): PreviousRecord | null {
  try { return readJson<PreviousRecord>(updatePaths(root).previous); } catch { return null; }
}

/** A state that `update rollback` wrote; see the field `rollback`. */
export function isRollback(state: UpdateState): state is UpdateState & Required<Pick<UpdateState, 'rollback'>> {
  return state.rollback !== undefined && state.rollback.nextRoot === state.nextRoot;
}

// `recover --target` puts a fresh copy in the place of a damaged one, whose version is the same or cannot be read. What
// was before the damaged copy is then what is before the fresh one.
function replaced(record: PreviousRecord | null, version: string | undefined, old: { root: string; skills: Installation['skills'] }): PreviousGeneration | null {
  const oldVersion = activeVersion(old.root);
  if (fs.existsSync(old.root) && (oldVersion === undefined || oldVersion === version)) return record?.active === old.root ? record.generation : null;
  return { root: old.root, version: oldVersion ?? '', skills: old.skills };
}

/** What a completed rollback says of automatic updates, also when `update recover` completes it. */
export function updatesOffNotice(): string {
  return `Automatic updates are off, because the next command would install the newer version again. Turn them on again with \`${cliName()} update config enable --json\`.`;
}

/** What `update rollback` goes back to from `active`: its record, else what the state of the switch to it says. */
export function previousGeneration(root: string, active: string, state: UpdateState | null): PreviousGeneration | null {
  const record = readRecord(root);
  if (record?.active === active) return record.generation;
  if (state?.nextRoot !== active || isRollback(state) || !state.previousRoot || !state.previousSkills) return null;
  return replaced(record, state.targetVersion, { root: state.previousRoot, skills: state.previousSkills });
}

/** Whether `active` is selected because of a rollback. */
export function wentBack(root: string, active: string): boolean {
  return readRecord(root)?.generation?.root === active;
}

// The record only serves a later rollback, which says so when it knows no earlier version: failing to write it never
// fails the update.
function writeRecord(root: string, record: () => PreviousRecord | null): void {
  try {
    const value = record();
    if (value) atomicJson(updatePaths(root).previous, value);
  } catch { /* see above */ }
}

/** Records what the state of a switch says about the generation before it, unless the switch itself did. */
export function keepPrevious(root: string, active: string, state: UpdateState | null): void {
  writeRecord(root, () => {
    const generation = readRecord(root)?.active === active ? null : previousGeneration(root, active, state);
    return generation && { active, generation };
  });
}

/** Records the generation that a completed switch replaced, with the digests that it has now that it goes out of use. */
export function recordSwitch(root: string, next: { active: string; version: string }, old: { root: string; skills: Installation['skills'] }): void {
  writeRecord(root, () => {
    const generation = replaced(readRecord(root), next.version, old);
    const digests = generation?.root === old.root ? { runtimeDigest: runtimeDigest(old.root), bundledRuntimeDigest: bundledRuntimeDigest(old.root) } : {};
    return { active: next.active, generation: generation && { ...generation, ...digests } };
  });
}

/**
 * The last state in the event log that names a generation as `nextRoot`, which is of the switch to it, for what an earlier
 * release recorded nowhere else. A rollback to the generation is such a switch too, see `isRollback`.
 */
export function loggedSwitch(root: string, generation: string): UpdateState | null {
  const log = updatePaths(root).log;
  for (const line of fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').reverse() : []) {
    if (!line.includes(JSON.stringify(generation))) continue;
    let state: UpdateState;
    // A crash can leave a line that is cut off.
    try { state = JSON.parse(line) as UpdateState; } catch { continue; }
    if (state.nextRoot === generation) return state;
  }
  return null;
}

/** The digests that the event log has of a generation. The one that npm installed has none. */
export function loggedDigests(root: string, generation: string): { runtimeDigest?: string; bundledRuntimeDigest?: string } {
  const state = loggedSwitch(root, generation), bundled = state?.bundledRuntimeDigest;
  return { runtimeDigest: state?.runtimeDigest, bundledRuntimeDigest: bundled?.nextRoot === generation ? bundled.digest : undefined };
}
