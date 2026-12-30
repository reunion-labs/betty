import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import semver from 'semver';
import { run, runBounded, spawnDetached } from './shell.js';
import { workerCommand } from './worker-command.js';
import { unsupportedNodeError } from './node-version.js';
import { currentBootId, currentPidNamespace, localOwner } from './process-identity.js';
import { cliName, currentNames, installationEnv, productEnv, readInstallationEnv, readProductEnv } from './distribution.js';
import { activeVersion, atomicJson, digestTree, bundledRuntimeDigest, runtimeDigest, discoverInstallation, linkAtomic, packageRoot, readJson, selectedRoot, updatePackage, updatePaths, updateRoot, verifyManagedSkills, type Installation, topLevelCommand } from './update-store.js';
import { isRollback, keepPrevious, recordSwitch, updatesOffNotice } from './update-previous.js';

export const UPDATE_TIMEOUT_MS = 5 * 60 * 1000;
export interface UpdateState {
  phase: 'checking' | 'installing' | 'ready' | 'updated' | 'current' | 'failed';
  checkedAt: number; targetVersion?: string; previousRoot?: string; nextRoot?: string;
  failures: number; retryAfter: number; error?: string;
  nextSkills?: Installation['skills']; previousSkills?: Installation['skills']; runtimeDigest?: string;
  /** Full-runtime digest (`dist` plus bundled packages) of the generation `nextRoot`; absent in state written by an earlier release. `runtimeDigest` stays the `dist`-only value that release compares. */
  bundledRuntimeDigest?: { nextRoot: string; digest: string };
  /** The deprecated versions that this check passed over, highest first; absent when there are none. */
  skippedVersions?: SkippedVersion[];
  /**
   * Written by `update rollback`: the generation it goes back to and the version it leaves. It counts only while it
   * names `nextRoot`, because an earlier release copies the fields it does not know from a journal into its next state.
   */
  rollback?: { nextRoot: string; fromVersion?: string };
}
/** A version that automatic selection does not take, with the text of its `npm deprecate`. */
export interface SkippedVersion { version: string; deprecated: string }
/** What the updater reads of `npm view <package>@<version> --json`. npm 10 and 11 give `deprecated` as the text, and as false (or an empty text) once a deprecation is taken back. */
interface CandidateMetadata {
  name: string; version: string; deprecated?: string | boolean; engines?: { node?: string }; os?: string[]; cpu?: string[];
  dist?: { tarball?: string; integrity?: string };
}
export interface UpdateOptions {
  root?: string; home?: string; now?: () => number; runner?: typeof runBounded;
  version?: string; dryRun?: boolean; check?: boolean; recover?: boolean; automatic?: boolean;
  timeoutMs?: number;
}
export function chooseVersion(versions: string[], current: string, requested?: string): string | null {
  if (requested) {
    if (!semver.valid(requested) || !versions.includes(requested)) throw new Error('Requested version must be an available exact semantic version.');
    return requested;
  }
  if (!semver.valid(current) || semver.prerelease(current)) throw new Error('Prerelease or invalid current versions require an explicit --target version.');
  return versions.filter((v) => semver.valid(v) && !semver.prerelease(v) && semver.major(v) === semver.major(current) && semver.gt(v, current)).sort(semver.rcompare)[0] || null;
}
function runtimeMatches(root: string, state: UpdateState): boolean {
  if (!state.runtimeDigest || runtimeDigest(root) !== state.runtimeDigest) return false;
  const bundled = state.bundledRuntimeDigest;
  return !bundled || bundled.nextRoot !== root || bundledRuntimeDigest(root) === bundled.digest;
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
// Where and in which boot the owner of a lock runs, recorded next to its PID.
function ownerIdentity(): { host?: string; bootId?: string; pidNamespace?: string } {
  const host = os.hostname(), bootId = currentBootId(), pidNamespace = currentPidNamespace();
  return { ...(host ? { host } : {}), ...(bootId ? { bootId } : {}), ...(pidNamespace ? { pidNamespace } : {}) };
}
interface LockOwner { pid?: unknown; bootId?: unknown; host?: unknown; pidNamespace?: unknown }
// The owner recorded in a lock still runs: its PID answers a probe (EPERM counts),
// unless it is local (see localOwner) and recorded a boot ID other than this
// boot's, which means the PID was reused after a restart. An owner that is not
// local or recorded no boot ID, and every owner while no boot ID can be read
// here, is judged by the PID alone.
function ownerAlive(owner: LockOwner): boolean {
  if (typeof owner.bootId === 'string' && localOwner(owner)) {
    const boot = currentBootId();
    if (boot && boot !== owner.bootId) return false;
  }
  return alive(owner.pid as number);
}
function validPid(pid: unknown): pid is number {
  return Number.isSafeInteger(pid) && (pid as number) > 0;
}
// An ordinary caller (not `update recover`) takes over a lock, or its recovery
// lock, only when the owner file names a valid PID of a local owner (see
// localOwner) whose process is gone; anything else is plain contention and left
// to `update recover`: unreadable files, owners of another host or PID namespace,
// and owners that recorded no host, which earlier releases wrote.
function ownerGone(file: string): boolean {
  let owner: LockOwner | null;
  try { owner = readJson<LockOwner>(file); } catch { return false; }
  return typeof owner === 'object' && owner !== null && validPid(owner.pid) && localOwner(owner) && !ownerAlive(owner);
}
function removeEmptyRecoveryLock(directory: string): boolean {
  try { fs.rmdirSync(directory); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return true;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') return false;
    throw error;
  }
}
function removeRecoveryOwner(directory: string, filename: string): boolean {
  try { fs.unlinkSync(path.join(directory, filename)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  return removeEmptyRecoveryLock(directory);
}
function acquireRecoveryLock(lock: string, now: number, recover: boolean): (() => void) | null {
  const repair = `${lock}.recovery`;
  let entries: string[] | undefined;
  try { entries = fs.readdirSync(repair); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (entries) {
    if (entries.length === 1 && /^owner-[a-f0-9-]+\.json$/.test(entries[0])) {
      const file = path.join(repair, entries[0]);
      if (recover) {
        const owner = readJson<LockOwner>(file);
        if (!owner || !validPid(owner.pid) || ownerAlive(owner)) return null;
      } else if (!ownerGone(file)) return null;
      // Unique filenames and nonrecursive removal cannot erase a replacement owner.
      if (!removeRecoveryOwner(repair, entries[0])) return null;
    } else {
      if (entries.length !== 0) return null;
      try { if (now - fs.statSync(repair).mtimeMs < UPDATE_TIMEOUT_MS) return null; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (!removeEmptyRecoveryLock(repair)) return null;
    }
  }
  const candidate = fs.mkdtempSync(`${repair}-`), filename = `owner-${randomUUID()}.json`;
  let published = false;
  try {
    fs.writeFileSync(path.join(candidate, filename), JSON.stringify({ pid: process.pid, startedAt: now, ...ownerIdentity() }), { mode: 0o600 });
    // Publish a populated directory so a stale contender cannot replace a live owner.
    try { fs.renameSync(candidate, repair); published = true; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTEMPTY' || code === 'EEXIST') return null;
      throw error;
    }
  } finally { if (!published) fs.rmSync(candidate, { recursive: true, force: true }); }
  return () => { removeRecoveryOwner(repair, filename); };
}
export function acquireUpdateLock(root: string, recover = false, now = Date.now()): (() => void) | null {
  const lock = updatePaths(root).lock;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const token = randomUUID();
  const release = () => {
    const owner = readJson<{ token: string }>(path.join(lock, 'owner.json'));
    if (owner?.token === token) fs.rmSync(lock, { recursive: true });
  };
  const recordOwner = () => {
    try { atomicJson(path.join(lock, 'owner.json'), { pid: process.pid, token, startedAt: now, ...ownerIdentity() }); }
    catch (error) { fs.rmSync(lock, { recursive: true }); throw error; }
  };
  try { fs.mkdirSync(lock); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // Every caller takes over a lock whose local owner (see localOwner) is gone (a
    // crashed or interrupted worker, apply or Skill command); only recover also
    // takes over a lock without an owner file, after the grace below, or one whose
    // owner is not local (another host's or PID namespace's, or one that recorded
    // no host), by its PID alone.
    const ownerFile = path.join(lock, 'owner.json');
    if (!recover && !ownerGone(ownerFile)) return null;
    const releaseRecovery = acquireRecoveryLock(lock, now, recover);
    if (!releaseRecovery) return null;
    let acquired = false;
    try {
      try {
        // Again under the recovery lock: another caller may have taken over meanwhile.
        if (recover) {
          const owner = readJson<LockOwner>(ownerFile);
          if (owner ? ownerAlive(owner) : now - fs.statSync(lock).mtimeMs < UPDATE_TIMEOUT_MS) return null;
        } else if (!ownerGone(ownerFile)) return null;
        const abandoned = path.join(path.dirname(lock), `abandoned-lock-${randomUUID()}`);
        fs.renameSync(lock, abandoned);
        // Only this recovery knows the new name; a leftover directory is inert.
        try { fs.rmSync(abandoned, { recursive: true, force: true }); } catch { /* best effort */ }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      try { fs.mkdirSync(lock); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null; throw error; }
      recordOwner();
      acquired = true;
    } finally {
      try { releaseRecovery(); }
      catch (error) { if (acquired) release(); throw error; }
    }
    return release;
  }
  recordOwner();
  return release;
}
/**
 * Whether waiting can free a lock that an ordinary caller did not get: true unless the lock is there without an owner
 * that names a PID, which only `update recover` takes over.
 */
export function updateLockMayEnd(root: string): boolean {
  const lock = updatePaths(root).lock;
  try { if (validPid(readJson<LockOwner>(path.join(lock, 'owner.json'))?.pid)) return true; } catch { /* unreadable, as without an owner */ }
  return !fs.existsSync(lock);
}
export function updateStatus(options: UpdateOptions = {}) {
  const discovery = discoverInstallation(options.root, options.home);
  if (!discovery.installation) return { schemaVersion: 1, ...discovery, enabled: false, phase: 'unsupported', dryRun: Boolean(options.dryRun) };
  const installation = discovery.installation, paths = updatePaths(installation.root), executionRoot = selectedRoot(installation.root);
  const version = activeVersion(executionRoot);
  const config = readJson<{ enabled: boolean }>(paths.config);
  const configuredEnabled = config?.enabled !== false;
  const enabled = configuredEnabled && readProductEnv('AUTO_UPDATE') !== '0' && readProductEnv('READ_ONLY') !== '1';
  return { schemaVersion: 1, ...discovery, enabled, configuredEnabled, phase: 'idle', dryRun: Boolean(options.dryRun),
    bootstrapVersion: installation.bootstrapVersion, activeVersion: version, executionRoot,
    runningRoot: packageRoot(), runningVersion: readJson<{ version: string }>(path.join(packageRoot(), 'package.json'))?.version,
    state: readJson<UpdateState>(paths.state), locked: fs.existsSync(paths.lock), statePath: paths.state, logPath: paths.log };
}
export function configureUpdates(enabled: boolean, options: UpdateOptions = {}) {
  options = { ...options, dryRun: options.dryRun || readProductEnv('READ_ONLY') === '1' };
  const status = updateStatus(options);
  if (status.installation && !options.dryRun) atomicJson(updatePaths(status.installation.root).config, { enabled });
  return { ...(options.dryRun ? status : updateStatus(options)), requestedEnabled: enabled };
}
/** Writes the state of an update and appends it to the event log. */
export function event(root: string, state: UpdateState): void {
  const paths = updatePaths(root);
  atomicJson(paths.state, state);
  fs.appendFileSync(paths.log, `${JSON.stringify(state)}\n`, { mode: 0o600 });
}
/** The state after a failure: the journal, the reason, and the delay before the next automatic attempt. */
export function failedState(state: UpdateState, error: unknown, now: number): UpdateState {
  return { ...state, phase: 'failed', error: (error as Error).message, failures: state.failures + 1,
    retryAfter: now + Math.min(60 * 60 * 1000, 30_000 * 2 ** Math.min(state.failures, 7)) };
}
/** The environment of every subprocess of an update: this installation, no update of its own, no Skill installation. */
export function updateChildEnv(installation: Installation): NodeJS.ProcessEnv {
  return { ...installationEnv('UPDATE_CHILD', '1'), ...productEnv('AUTO_UPDATE', '0'), ...productEnv('SKIP_AUTO_SKILL_INSTALL', '1'), ...installationEnv('UPDATE_ROOT', installation.root), npm_config_prefix: installation.prefix };
}
/** The Skills of a generation that is not selected still have the digests recorded for them. */
export function verifyGenerationSkills(root: string, skills: Installation['skills']): void {
  for (const skill of skills) {
    const content = path.join(root, 'skills', skill.name);
    if (digestTree(content) !== skill.digest) throw new Error(`Modified Skill content: ${content}`);
  }
}
export function verifyVersion(root: string, version: string, skills: Installation['skills']): void {
  const pkg = readJson<{ name: string; version: string; engines?: { node?: string }; bin?: Record<string, string> }>(path.join(root, 'package.json'));
  if (!pkg || pkg.name !== updatePackage() || pkg.version !== version || pkg.bin?.[cliName()] !== 'dist/launcher.js') throw new Error('Installed package identity/version/bin readback mismatch.');
  if (!pkg.engines?.node || !semver.satisfies(process.versions.node, pkg.engines.node)) throw new Error('Installed package Node engine is incompatible.');
  for (const name of new Set(skills.map((skill) => skill.name))) {
    const markdown = fs.readFileSync(path.join(root, 'skills', name, 'SKILL.md'), 'utf8');
    if (!new RegExp(`version: ["']?${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']?\\s*(?:\\r?\\n)`).test(markdown)) throw new Error(`Bundled Skill version mismatch: ${name}`);
    digestTree(path.join(root, 'skills', name));
  }
}
export async function executeUpdate(options: UpdateOptions = {}) {
  options = { ...options, dryRun: options.dryRun || readProductEnv('READ_ONLY') === '1' };
  const status = updateStatus(options), installation = status.installation;
  if (!installation) return status;
  if (options.automatic && (!status.enabled || readProductEnv('AUTO_UPDATE') === '0')) return { ...status, phase: 'disabled' };
  if (options.dryRun) return { ...status, phase: 'planned', policy: options.version ? 'explicit-version' : 'same-major-stable', requestedVersion: options.version || null };
  const now = options.now || Date.now, paths = updatePaths(installation.root);
  const previous = readJson<UpdateState>(paths.state);
  if (options.automatic && previous && previous.retryAfter > now()) return { ...status, phase: 'backoff' };
  const release = acquireUpdateLock(installation.root, Boolean(options.recover), now());
  if (!release) return { ...status, phase: 'busy', locked: true };
  const result = await executeLockedUpdate(options).finally(release);
  return { ...result, locked: fs.existsSync(paths.lock) };
}

async function executeLockedUpdate(options: UpdateOptions) {
  // The lock is the boundary: never use a receipt/state snapshot from before it.
  const status = updateStatus(options), installation = status.installation, names = currentNames();
  if (!installation) return status;
  if (options.automatic && !status.enabled) return { ...status, phase: 'disabled' };
  const now = options.now || Date.now, paths = updatePaths(installation.root);
  const previous = readJson<UpdateState>(paths.state);
  if (options.automatic && previous && previous.retryAfter > now()) return { ...status, phase: 'backoff' };
  const interrupted = previous && (previous.phase === 'ready' || previous.phase === 'failed') && previous.nextRoot ? previous : undefined;
  let state: UpdateState = { ...interrupted, skippedVersions: undefined, phase: 'checking', checkedAt: now(), failures: previous?.failures || 0, retryAfter: 0 };
  let oldRoot = selectedRoot(installation.root), switched = false;
  const commandCwd = installation.prefix;
  const runner = options.runner || runBounded, deadline = now() + (options.timeoutMs ?? UPDATE_TIMEOUT_MS);
  const childEnv = updateChildEnv(installation);
  async function command(executable: string, args: string[]) {
    const timeoutMs = deadline - now();
    if (timeoutMs <= 0) throw new Error('Update deadline exceeded.');
    const result = await runner(executable, args, { cwd: commandCwd, env: childEnv, timeoutMs, allowFailure: true });
    if (result.status !== 0) {
      const code = result.stderr.match(/\bcode (E[A-Z0-9_]{2,})\b/)?.[1] || (result.status === 124 ? 'TIMEOUT' : 'FAILED');
      throw new Error(`Update subprocess ${path.basename(args[0])} ${args[1]} failed (exit ${result.status}; ${code}).`);
    }
    return result.stdout.trim();
  }
  // The generation that a journal selects is still the one that was verified when the journal was written.
  async function verifyJournaled(root: string, journal: UpdateState, version: string, skills: Installation['skills']) {
    verifyVersion(root, version, skills);
    if (!runtimeMatches(root, journal)) throw new Error('Interrupted commit runtime readback mismatch. Use update recover --target <exact-version> to stage a fresh copy.');
    if (await command(process.execPath, [path.join(root, 'dist', 'index.js'), '--version']) !== version) throw new Error('Interrupted commit CLI version readback mismatch.');
  }
  try {
    // From here on the state is written anew, and what it says about the generation before this one would be gone.
    keepPrevious(installation.root, oldRoot, previous);
    // A rollback that stopped before its switch goes on with the switch, and then below like any interrupted commit. Its
    // journal is complete: `update rollback` writes the whole of it at once.
    if (options.recover && !options.version && interrupted && isRollback(interrupted) && interrupted.previousRoot === oldRoot) {
      const { nextRoot, targetVersion, nextSkills, previousSkills } = interrupted as Required<UpdateState>;
      verifyManagedSkills({ ...installation, skills: previousSkills }, oldRoot);
      await verifyJournaled(nextRoot, interrupted, targetVersion, nextSkills);
      verifyGenerationSkills(nextRoot, nextSkills);
      // Before the switch, as in the rollback itself: updates may have been turned on in between.
      atomicJson(paths.config, { enabled: false });
      linkAtomic(nextRoot, paths.current);
      oldRoot = nextRoot;
    }
    // A durable ready journal is the only source for already-switched Skill
    // ownership. An explicit recovery target can rebuild a damaged runtime.
    if (interrupted?.nextRoot === oldRoot) {
      if (!options.recover) throw new Error(`Interrupted commit requires ${cliName()} update recover.`);
      if (!interrupted.nextSkills || !interrupted.targetVersion) throw new Error('Interrupted commit journal is incomplete.');
      verifyManagedSkills({ ...installation, skills: interrupted.nextSkills }, oldRoot);
      if (!options.version) await verifyJournaled(oldRoot, interrupted, interrupted.targetVersion, interrupted.nextSkills);
      installation.skills = interrupted.nextSkills;
      atomicJson(paths.receipt, installation);
      if (!options.version) {
        state = { ...interrupted, phase: 'updated', failures: 0, retryAfter: 0 };
        event(installation.root, state);
        if (isRollback(interrupted)) {
          // The user may not think of that rollback any more. Updates can have been turned on since its switch.
          const off = readJson<{ enabled: boolean }>(paths.config)?.enabled === false;
          return { ...updateStatus(options), phase: 'updated', rollback: {
            fromVersion: interrupted.rollback.fromVersion ?? null, toVersion: interrupted.targetVersion, ...(off ? { notice: updatesOffNotice() } : {}) } };
        }
        return { ...updateStatus(options), phase: 'updated' };
      }
    }
    if (options.recover && previous?.phase !== 'updated' && previous?.previousRoot === oldRoot && previous.previousSkills) {
      verifyManagedSkills({ ...installation, skills: previous.previousSkills }, oldRoot);
      installation.skills = previous.previousSkills;
      atomicJson(paths.receipt, installation);
    }
    verifyManagedSkills(installation, oldRoot);
    // The automatic policy has no version for a prerelease: only the user can say where to go from it. That is no failed
    // check, so nothing is asked of the registry, and an error of an earlier check goes. An invalid version still fails.
    if (options.automatic && !options.version && semver.prerelease(activeVersion(oldRoot) || '')) {
      state = { ...state, phase: 'current', failures: 0, error: undefined }; event(installation.root, state);
      return { ...updateStatus(options), phase: 'current' };
    }
    event(installation.root, state);
    const npmPath = fs.realpathSync(path.join(path.dirname(process.execPath), 'npm'));
    if (!npmPath.endsWith(path.join('npm', 'bin', 'npm-cli.js'))) throw new Error('Cannot reliably locate the npm installer for this Node runtime.');
    const npm = (args: string[]) => command(process.execPath, [npmPath, ...args]);
    const prefix = await npm(['prefix', '--global']);
    if (fs.realpathSync(prefix) !== installation.prefix) throw new Error('npm global prefix differs from the executing installation.');
    const source = installation.source;
    if (!source?.resolved || !source.integrity || !/^https?:/.test(source.resolved)) throw new Error('npm registry installation provenance is unavailable. Reinstall using npm registry installation.');
    const scopeRegistry = await npm(['config', 'get', names.registryConfigKey]);
    const registry = new URL(scopeRegistry === 'undefined' || scopeRegistry === 'null' ? await npm(['config', 'get', 'registry']) : scopeRegistry);
    if (new URL(source.resolved).origin !== registry.origin) throw new Error('Configured npm registry differs from the installed package source.');
    const versions = JSON.parse(await npm(['view', updatePackage(), 'versions', '--json', '--fetch-retries=0'])) as string[];
    const repair = Boolean(options.recover && options.version);
    const current = repair ? '' : activeVersion(oldRoot) || '';
    const skipped: SkippedVersion[] = [];
    const skippedFields = () => (skipped.length > 0 ? { skippedVersions: skipped } : {});
    let target: string | null, metadata: CandidateMetadata;
    for (;;) {
      target = chooseVersion(versions.filter((version) => !skipped.some((item) => item.version === version)), current, options.version);
      if (!target || (target === current && !repair)) {
        state = { ...state, targetVersion: interrupted?.targetVersion, phase: 'current', failures: 0 }; event(installation.root, state);
        return { ...updateStatus(options), phase: 'current', ...skippedFields() };
      }
      state.targetVersion = target;
      metadata = JSON.parse(await npm(['view', `${updatePackage()}@${target}`, '--json', '--fetch-retries=0'])) as CandidateMetadata;
      if (metadata.name !== updatePackage() || metadata.version !== target) throw new Error('Candidate package identity or Node compatibility check failed.');
      // Only a version that nobody asked for by name is passed over.
      if (options.version || !metadata.deprecated) break;
      skipped.push({ version: target, deprecated: String(metadata.deprecated) });
      state.skippedVersions = skipped;
    }
    const choice = { ...skippedFields(), ...(metadata.deprecated ? { targetDeprecated: String(metadata.deprecated) } : {}) };
    if (!metadata.engines?.node || !semver.satisfies(process.versions.node, metadata.engines.node)) throw new Error('Candidate package identity or Node compatibility check failed.');
    if ((metadata.os && !metadata.os.includes(process.platform)) || (metadata.cpu && !metadata.cpu.includes(process.arch))) throw new Error('Candidate package OS/CPU is incompatible.');
    if (!metadata.dist?.integrity || !metadata.dist.tarball || new URL(metadata.dist.tarball).origin !== registry.origin) throw new Error('Candidate package registry provenance mismatch.');
    if (options.check) { state.phase = 'current'; event(installation.root, state); return { ...updateStatus(options), phase: 'available', targetVersion: target, ...choice }; }
    const stage = path.join(paths.generations, randomUUID()), nextRoot = path.join(stage, 'node_modules', ...names.installSegments.slice(2));
    fs.mkdirSync(stage, { recursive: true });
    state = { ...state, rollback: undefined, phase: 'installing', previousRoot: oldRoot, previousSkills: installation.skills, nextRoot }; event(installation.root, state);
    await npm(['install', '--global=false', '--prefix', stage, '--install-strategy=nested', '--package-lock=true', '--save-exact', '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0', `${updatePackage()}@${target}`]);
    const installedLock = readJson<{ packages: Record<string, { version?: string; resolved?: string; integrity?: string }> }>(path.join(stage, 'package-lock.json'));
    const installedEntry = installedLock?.packages[names.lockPackageKey] || installedLock?.packages[names.packageName];
    if (!installedEntry || installedEntry.version !== target || installedEntry.resolved !== metadata.dist.tarball || installedEntry.integrity !== metadata.dist.integrity) throw new Error('Staged npm package integrity/provenance readback mismatch.');
    verifyVersion(nextRoot, target, installation.skills);
    const actual = await command(process.execPath, [path.join(nextRoot, 'dist', 'index.js'), '--version']);
    if (actual !== target) throw new Error('CLI executable version readback mismatch.');
    // Recheck after slow network/install work: edits or installation drift must
    // abort before the single shared CLI/Skill pointer changes.
    if (selectedRoot(installation.root) !== oldRoot) throw new Error('Active version changed during update.');
    verifyManagedSkills(installation, oldRoot);
    const nextSkills = installation.skills.map((skill) => ({ ...skill, digest: digestTree(path.join(nextRoot, 'skills', skill.name)) }));
    state = { ...state, phase: 'ready', nextSkills, previousSkills: installation.skills, runtimeDigest: runtimeDigest(nextRoot), bundledRuntimeDigest: { nextRoot, digest: bundledRuntimeDigest(nextRoot) } }; event(installation.root, state);
    linkAtomic(nextRoot, paths.current); switched = true;
    verifyManagedSkills({ ...installation, skills: nextSkills }, nextRoot);
    atomicJson(paths.receipt, { ...installation, skills: nextSkills });
    state = { ...state, phase: 'updated', failures: 0, retryAfter: 0 }; event(installation.root, state);
    recordSwitch(installation.root, { active: nextRoot, version: target }, { root: oldRoot, skills: installation.skills });
    return { ...updateStatus(options), phase: 'updated', ...choice };
  } catch (error) {
    if (switched) { linkAtomic(oldRoot, paths.current); atomicJson(paths.receipt, installation); }
    // While the state still names the generation of an earlier attempt, it keeps the version of that generation:
    // `update recover` verifies the two together.
    if (interrupted && state.nextRoot === interrupted.nextRoot) state.targetVersion = interrupted.targetVersion;
    state = failedState(state, error, now());
    event(installation.root, state);
    return { ...updateStatus(options), phase: 'failed' };
  }
}
export function shouldScheduleUpdate(argv: string[], env: NodeJS.ProcessEnv = process.env, node = process.versions.node): boolean {
  if (readInstallationEnv('UPDATE_CHILD', env) === '1' || readProductEnv('AUTO_UPDATE', env) === '0' || readProductEnv('READ_ONLY', env) === '1' || argv.includes('--no-auto-update') || argv.includes('--dry-run') || unsupportedNodeError(node)) return false;
  const { command } = topLevelCommand(argv);
  // locate is the fixed read-only discovery protocol used over non-interactive
  // SSH: it must never schedule a detached update check/install on a remote
  // machine, even if a caller omits --no-auto-update.
  return command !== 'update' && command !== 'skill' && command !== 'locate';
}
export function scheduleUpdate(argv: string[], root = updateRoot()): void {
  try {
    if (!shouldScheduleUpdate(argv)) return;
    const discovery = discoverInstallation(root);
    if (!discovery.installation || readJson<{ enabled: boolean }>(updatePaths(root).config)?.enabled === false) return;
    const worker = workerCommand('update', { packageRoot: selectedRoot(root), source: false });
    spawnDetached(worker.command, worker.args, {
      cwd: os.homedir(), env: { ...installationEnv('UPDATE_ROOT', root), ...installationEnv('UPDATE_CHILD', '1') }
    });
  } catch { /* Background scheduling never changes foreground stdout or exit status. */ }
}
