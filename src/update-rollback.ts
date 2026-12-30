import fs from 'node:fs';
import path from 'node:path';
import { cliName, readProductEnv } from './distribution.js';
import { blockingError, CliError, isCliError, validationError } from './errors.js';
import { SUBCODES, subcodeDetails } from './error-subcodes.js';
import { runBounded } from './shell.js';
import { isRollback, keepPrevious, loggedDigests, loggedSwitch, previousGeneration, updatesOffNotice, wentBack } from './update-previous.js';
import { activeVersion, atomicJson, bundledRuntimeDigest, digestTree, linkAtomic, readJson, runtimeDigest, selectedRoot, updatePaths, verifyManagedSkills, type Installation } from './update-store.js';
import { acquireUpdateLock, event, failedState, updateChildEnv, updateLockMayEnd, updateStatus, UPDATE_TIMEOUT_MS, verifyGenerationSkills, verifyVersion, type UpdateOptions, type UpdateState } from './update.js';

/** How long a rollback waits for another update to release the lock. The check behind an ordinary command holds it for some seconds. */
export const ROLLBACK_LOCK_WAIT_MS = 15_000;
const LOCK_POLL_MS = 250;
export interface RollbackOptions extends UpdateOptions { lockWaitMs?: number }

interface RollbackPlan {
  from: string; fromVersion?: string; to: string; toVersion: string;
  /** The managed Skills with the digests they have in `from` and in `to`. */
  skills: Installation['skills']; nextSkills: Installation['skills'];
  runtimeVerified: boolean;
  /** The state of the switch to `from`, null when nothing has it. */
  switchState: UpdateState | null;
}

// The way that is always left: a version from the registry, with updates off first so that it stays.
function registryHint(): string {
  const cli = cliName();
  return `To install a version from the registry instead, run \`${cli} update config disable --json\` and then \`${cli} update apply --target <version> --json\`.`;
}

/** What the rollback would do, from local files alone. Refuses with a CliError when there is nothing to go back to, and throws a plain error when a check fails. */
function planRollback(installation: Installation, state: UpdateState | null): RollbackPlan {
  const { root } = installation, from = selectedRoot(root), fromVersion = activeVersion(from);
  const now = `${cliName()} is at ${fromVersion ?? 'a version that cannot be read'}`;
  const refuse = (message: string, hint = registryHint()) => validationError(message, hint, { activeVersion: fromVersion ?? null });
  // The pointer was switched, but the receipt does not say so yet.
  const interrupted = state && (state.phase === 'ready' || state.phase === 'failed') && state.nextRoot === from ? state : undefined;
  if (interrupted && isRollback(interrupted)) throw refuse(`A rollback was interrupted after its switch: ${now}.`, `Run \`${cliName()} update recover --json\` to finish it.`);
  // `update recover` of an earlier bootstrap writes state.json anew and records nothing else, but the event log has the switch.
  const switchState = state?.nextRoot === from ? state : loggedSwitch(root, from);
  const previous = previousGeneration(root, from, switchState);
  if (!previous) {
    throw refuse(wentBack(root, from) ? `This installation already went back from its last update: ${now}, and a rollback goes back only once.` : `No earlier version is recorded on this disk: ${now}.`);
  }
  if (!fs.existsSync(previous.root)) throw refuse(`The version before the last update is no longer on this disk (${previous.root}): ${now}.`);

  const recorded = previous.runtimeDigest ? previous : loggedDigests(root, previous.root);
  const toVersion = previous.version;
  const skills = interrupted?.nextSkills ?? installation.skills;
  // The Skills registered now, with what was recorded of each before the update. One registered since then has no record.
  const nextSkills = skills.map((skill) => ({ ...skill, digest: previous.skills.find((item) => item.name === skill.name)?.digest ?? digestTree(path.join(previous.root, 'skills', skill.name)) }));
  verifyVersion(previous.root, toVersion, nextSkills);
  if ((recorded.runtimeDigest && recorded.runtimeDigest !== runtimeDigest(previous.root))
    || (recorded.bundledRuntimeDigest && recorded.bundledRuntimeDigest !== bundledRuntimeDigest(previous.root))) throw new Error(`The files of ${toVersion} have changed since it was in use.`);
  verifyGenerationSkills(previous.root, nextSkills);
  verifyManagedSkills({ ...installation, skills }, from);
  return { from, fromVersion, to: previous.root, toVersion, skills, nextSkills, runtimeVerified: Boolean(recorded.runtimeDigest), switchState };
}

function outcome(plan: RollbackPlan, dryRun: boolean) {
  return { rollback: { fromVersion: plan.fromVersion ?? null, toVersion: plan.toVersion, runtimeVerified: plan.runtimeVerified,
    notice: dryRun
      ? `The rollback also turns automatic updates off, because the next command would install the newer version again. Turn them on again with \`${cliName()} update config enable --json\`.`
      : updatesOffNotice() } };
}

/** What was selected before the wait for the lock. */
interface Selection { root: string; version?: string }

// Another command selected another version during the wait. It may be the one with the fix, and the user asked to leave the
// one before it: going back would lead there again. So this is no lock to wait for, and nothing that a retry should decide.
function selectionChanged(before: Selection, installation: Installation, state: UpdateState | null): CliError {
  const version = activeVersion(selectedRoot(installation.root)), name = version ?? 'a version that cannot be read';
  let again: string;
  try { again = `To leave ${name} as well, run \`${cliName()} update rollback --json\` again: it then goes back to ${planRollback(installation, state).toVersion}.`; }
  catch (error) { again = `A rollback from there is not possible: ${(error as Error).message}`; }
  return blockingError(`Another command switched from ${before.version ?? 'a version that cannot be read'} to ${name} while this one waited for the lock. Nothing was changed.`,
    `See first whether ${name} works. ${again}`, { activeVersionBefore: before.version ?? null, activeVersion: version ?? null });
}

async function executeLockedRollback(options: UpdateOptions, before: Selection) {
  // The lock is the boundary, as in an update: nothing read before it counts.
  const status = updateStatus(options), installation = status.installation;
  if (!installation) return status;
  const { root } = installation, paths = updatePaths(root), now = options.now || Date.now;
  const state = readJson<UpdateState>(paths.state);
  if (selectedRoot(root) !== before.root) throw selectionChanged(before, installation, state);
  const plan = planRollback(installation, state);
  const { from, to, toVersion, skills, nextSkills } = plan;
  const probe = await (options.runner || runBounded)(process.execPath, [path.join(to, 'dist', 'index.js'), '--version'],
    { cwd: installation.prefix, env: updateChildEnv(installation), timeoutMs: options.timeoutMs ?? UPDATE_TIMEOUT_MS, allowFailure: true });
  if (probe.status !== 0 || probe.stdout.trim() !== toVersion) throw new Error(`The CLI of ${toVersion} does not run or reports another version (exit ${probe.status}).`);
  // Again after the subprocess, as an update does before its switch.
  if (selectedRoot(root) !== from) throw new Error('Active version changed during the rollback.');
  verifyManagedSkills({ ...installation, skills }, from);

  const config = readJson<Record<string, unknown>>(paths.config);
  const journal: UpdateState = {
    phase: 'ready', checkedAt: now(), failures: 0, retryAfter: 0, targetVersion: toVersion,
    previousRoot: from, previousSkills: skills, nextRoot: to, nextSkills,
    runtimeDigest: runtimeDigest(to), bundledRuntimeDigest: { nextRoot: to, digest: bundledRuntimeDigest(to) },
    rollback: { nextRoot: to, fromVersion: plan.fromVersion }
  };
  // The journal takes the place of the state that may be the only one to name the earlier version.
  keepPrevious(root, from, plan.switchState);
  let switched = false;
  try {
    // First of all: wherever this stops, no automatic update can undo a rollback that was made.
    atomicJson(paths.config, { enabled: false });
    event(root, journal);
    linkAtomic(to, paths.current); switched = true;
    if (selectedRoot(root) !== to) throw new Error('The version pointer does not lead to the earlier version.');
    verifyManagedSkills({ ...installation, skills: nextSkills }, to);
    atomicJson(paths.receipt, { ...installation, skills: nextSkills });
    event(root, { ...journal, phase: 'updated' });
  } catch (error) {
    if (switched) { linkAtomic(from, paths.current); atomicJson(paths.receipt, { ...installation, skills }); }
    // The setting comes back only after the newer version did.
    if (config) atomicJson(paths.config, config); else fs.rmSync(paths.config, { force: true });
    event(root, failedState(journal, error, now()));
    throw error;
  }
  return { ...updateStatus(options), phase: 'rolled-back', ...outcome(plan, false) };
}

const sleep = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The lock, once the update that holds it has released it; null when that takes longer than `waitMs`, or at once when
// waiting cannot free it.
async function waitForLock(root: string, now: () => number, waitMs: number): Promise<(() => void) | null> {
  const end = Date.now() + waitMs;
  for (let ownerless = false; ;) {
    const release = acquireUpdateLock(root, false, now());
    if (release) return release;
    // A lock has no owner file for a moment while it is taken or released, so one look is not enough to give up on it.
    const mayEnd = updateLockMayEnd(root);
    if (!mayEnd && ownerless) return null;
    ownerless = !mayEnd;
    const left = end - Date.now();
    if (left <= 0) return null;
    await sleep(ownerless ? 20 : Math.min(LOCK_POLL_MS, left));
  }
}

// A failed check or switch as the error of a failed update, with the reason in the message.
function rollbackFailed(error: unknown, options: UpdateOptions): unknown {
  if (isCliError(error)) return error;
  const result = { ...updateStatus(options), phase: 'failed' };
  return new CliError('UPDATE_FAILED', `The rollback did not complete: ${(error as Error).message}`, 1,
    `The selected version is error.details.result.activeVersion. Resolve the reason and run \`${cliName()} update rollback --json\` again. ${registryHint()}`, { result });
}

/**
 * `update rollback`: selects the generation that was in use before the last update, which is still on this disk, and turns
 * automatic updates off. Uses no network. Unlike `apply`, it waits for another update that holds the lock, and fails when
 * that takes too long or has selected another version.
 */
export async function executeRollback(options: RollbackOptions = {}) {
  options = { ...options, dryRun: options.dryRun || readProductEnv('READ_ONLY') === '1' };
  const status = updateStatus(options);
  if (!status.installation) return status;
  const { root } = status.installation, paths = updatePaths(root), selected = selectedRoot(root);
  const before: Selection = { root: selected, version: activeVersion(selected) };
  if (options.dryRun) {
    try { return { ...status, phase: 'planned', ...outcome(planRollback(status.installation, readJson<UpdateState>(paths.state)), true) }; }
    catch (error) { throw rollbackFailed(error, options); }
  }
  const release = await waitForLock(root, options.now || Date.now, options.lockWaitMs ?? ROLLBACK_LOCK_WAIT_MS);
  if (!release) {
    const retryable = updateLockMayEnd(root);
    throw blockingError('Another CLI or Skill update still holds the lock of this installation. Nothing was changed.',
      retryable
        ? `Run the command again when that update has finished (\`${cliName()} update status --json\` has \`locked\`). If the lock stays and no update runs, \`${cliName()} update recover --json\` takes it over.`
        : `The lock does not say who holds it. \`${cliName()} update recover --json\` takes it over once it is five minutes old; then run the command again.`,
      { lockDir: paths.lock, ...subcodeDetails(SUBCODES.lockHeld, retryable) });
  }
  // Kept aside, so that it hides neither a rollback that was made nor the reason of one that was not.
  let unreleased: Error | undefined;
  try {
    const result: Awaited<ReturnType<typeof executeLockedRollback>> & Partial<ReturnType<typeof outcome>> = await executeLockedRollback(options, before)
      .finally(() => { try { release(); } catch (error) { unreleased = error as Error; } });
    const locked = fs.existsSync(paths.lock);
    if (!unreleased) return { ...result, locked };
    if (!result.rollback) throw unreleased;
    // `update recover` is no advice here: it would install the newest version.
    const notice = `${result.rollback.notice} The rollback is complete, but its lock could not be released: ${unreleased.message}. Resolve that. A later update command takes the lock over when it can; if one returns \`busy\` although no update runs, delete ${paths.lock}.`;
    return { ...result, locked, rollback: { ...result.rollback, notice } };
  } catch (error) { throw rollbackFailed(error, options); }
}
