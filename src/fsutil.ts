import crypto from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML, { type YAMLParseError } from 'yaml';
import type { z } from 'zod';
import { configError, type CliError } from './errors.js';
import { fileSchemaDetails, fileSchemaHint } from './file-schema.js';
import { noteUnknownKeys } from './file-warnings.js';
import { checkFileContent, checkSchema, type FailedFileCheck, type SchemaIssue } from './schema-check.js';
import { withFileKeys, type FileText } from './unknown-keys.js';

export interface LockOwner {
  pid: number;
  at: string;
}

// A lock held longer than this is taken over even by a live owner: its pid may have been reused. A lock that is only
// ever held for a few milliseconds says so with `staleTtlMs`, and so does one held for as long as a network operation
// takes (the mirror lock: six hours).
const LOCK_STALE_TTL_MS = 5 * 60 * 1000;

export async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Whether this user can create and remove entries of the directory: without that, no lock in it can be taken or reclaimed. */
export function isWritableDirectory(directory: string): boolean {
  try {
    accessSync(directory, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

export async function readJson<T>(filePath: string, fallback: T): Promise<T> {
  if (!(await exists(filePath))) {
    return fallback;
  }
  return JSON.parse(await fs.readFile(filePath, 'utf8')) as T;
}

// Replace the target atomically: readers (including another CLI process
// creating a task concurrently) only ever observe the complete old or new
// file, never a truncated/partially written one.
export async function atomicWrite(filePath: string, content: string): Promise<void> {
  await ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fs.writeFile(tmp, content);
    await fs.rename(tmp, filePath);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeJson(filePath: string, value: unknown): Promise<void> {
  await atomicWrite(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * A YAML file the core reads and the words it is reported in: `label` names it in the messages ("Repo registry"), and
 * `hint` tells the reader how to fix it, for a syntax error and a schema error alike (a check of a value that is about
 * to be written has none: the file is not what is wrong). `schemaVersion` is the highest `schema_version` this CLI reads,
 * for a file that has one.
 */
export interface YamlFile {
  label: string;
  hint?: string;
  schemaVersion?: number;
  /** See checkFileContent. */
  forms?: () => z.ZodType[];
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  return codes.includes((error as NodeJS.ErrnoException).code as string);
}

/**
 * The parsed YAML of `filePath`, or `fallback` when the file is absent or empty. A file that cannot be read or parsed is
 * CONFIG_ERROR with the path (`details.filePath`) and, for a syntax error, the line and column (`details.line`,
 * `details.column`) and the parser's own words (`details.reason`).
 */
export async function readYaml<T>(filePath: string, fallback: T, file: YamlFile = { label: 'File' }): Promise<T> {
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT', 'ENOTDIR')) {
      return fallback;
    }
    // Not the hint of the file: it may name a command that cannot help when the path is a directory or unreachable.
    throw configError(`${file.label} could not be read.`, `Make ${filePath} a readable file (details.code says why it could not be read).`, {
      filePath,
      reason: (error as Error).message,
      code: (error as NodeJS.ErrnoException).code
    });
  }
  let parsed: unknown;
  try {
    parsed = YAML.parse(text);
  } catch (error) {
    const failure = error as YAMLParseError;
    const where = failure.linePos?.[0];
    const summary = failure.message.split('\n')[0].replace(/:$/, '');
    throw configError(`${file.label} YAML is invalid: ${summary}.`, file.hint, {
      filePath,
      reason: failure.message,
      line: where?.line,
      column: where?.col
    });
  }
  return (parsed ?? fallback) as T;
}

/** `checkSchema`'s issues as `{ path, message }`, the shape of `details.issues` in every config error. */
export function schemaIssues(issues: SchemaIssue[]): Array<{ path: string; message: string }> {
  return issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
}

/** The error of a file that was read and does not fit its schema. */
function fileSchemaError(filePath: string, file: YamlFile, value: unknown, failed: FailedFileCheck): CliError {
  const details = fileSchemaDetails(value, failed.issues, file.schemaVersion);
  return configError(`${file.label} schema validation failed.`, fileSchemaHint(details, filePath, file.hint!, failed), { filePath, issues: schemaIssues(failed.issues), ...details });
}

/**
 * `value` as `schema` reads it, or CONFIG_ERROR `<label> schema validation failed.` with `details.filePath` and
 * `details.issues`. In a file that was read (it has a hint), keys that this version does not know are left out and noted
 * for a warning, and a failure has what `fileSchemaDetails` makes of it as well. A value to write has to be right.
 */
export function parseSchema<S extends z.ZodTypeAny>(schema: S, value: unknown, filePath: string, file: YamlFile): z.output<S> {
  if (file.hint === undefined) {
    const result = checkSchema(schema, value);
    if (!result.success) {
      throw configError(`${file.label} schema validation failed.`, undefined, { filePath, issues: schemaIssues(result.issues) });
    }
    return result.data as z.output<S>;
  }
  const result = checkFileContent(schema, value, file.forms);
  if (!result.success) {
    throw fileSchemaError(filePath, file, value, result);
  }
  noteUnknownKeys(filePath, result.unknown);
  return result.data as z.output<S>;
}

/** Reads a YAML file and checks it against `schema`; both failures are CONFIG_ERROR with the same hint (see `readYaml`). */
export async function readValidatedYaml<S extends z.ZodTypeAny>(filePath: string, schema: S, fallback: unknown, file: YamlFile): Promise<z.output<S>> {
  return parseSchema(schema, await readYaml<unknown>(filePath, fallback, file), filePath, file);
}

function assertNotNewer(filePath: string, schema: z.ZodTypeAny, text: string, file: YamlFile): void {
  let value: unknown;
  try {
    value = YAML.parse(text, { logLevel: 'error' });
  } catch {
    return;
  }
  if (fileSchemaDetails(value, [], file.schemaVersion).subcode !== undefined) {
    // No schema of this version takes a higher one.
    throw fileSchemaError(filePath, file, value, checkFileContent(schema, value) as FailedFileCheck);
  }
}

export async function writeYaml(filePath: string, value: unknown): Promise<void> {
  await atomicWrite(filePath, YAML.stringify(value, { lineWidth: 0 }));
}

/**
 * Replaces a YAML file that `schema` describes by `value`, which has to be right, and keeps what the file has and `value`
 * cannot have: the keys that this version does not know, and a `schema_version` that somebody wrote into a file that needs
 * none. `restored` is content that comes back with parts of `value` which the file does not have now. A file that has got a
 * higher `schema_version` since the command read it is refused as when it is read, and stays as it is.
 */
export async function writeFileContent<S extends z.ZodTypeAny>(filePath: string, schema: S, value: unknown, file: YamlFile, restored: FileText[] = []): Promise<void> {
  const content = YAML.stringify(parseSchema(schema, value, filePath, { label: file.label }), { lineWidth: 0 });
  // A file that is not there or cannot be read has nothing to keep.
  const current = await fs.readFile(filePath, 'utf8').catch(() => '');
  assertNotNewer(filePath, schema, current, file);
  await atomicWrite(filePath, withFileKeys(content, schema, [{ path: [], text: current }, ...restored]));
}

// Calls sharing `seen` count a file with several hard links once.
export async function dirSize(dir: string, seen?: Set<string>): Promise<number> {
  if (!(await exists(dir))) {
    return 0;
  }
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory()) {
    if (seen) {
      const key = `${stat.dev}:${stat.ino}`;
      if (seen.has(key)) {
        return 0;
      }
      seen.add(key);
    }
    return stat.size;
  }
  let total = 0;
  for (const entry of await fs.readdir(dir)) {
    total += await dirSize(path.join(dir, entry), seen);
  }
  return total;
}

export async function copyInto(src: string, dest: string): Promise<void> {
  await ensureDir(path.dirname(dest));
  await fs.cp(src, dest, { recursive: true, force: true, errorOnExist: false });
}

export async function removePath(target: string): Promise<void> {
  await fs.rm(target, { recursive: true, force: true });
}

// fs.rm cannot unlink entries of a directory without write permission, and fs.cp
// keeps such modes in the copies betty stages. Only for trees that are being
// discarded anyway: make every directory writable, then remove again.
export async function removeTree(target: string): Promise<void> {
  try {
    await removePath(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') {
      throw error;
    }
    await makeDirectoriesWritable(target);
    await removePath(target);
  }
}

// When fs.rm fails, the removals it has started still go on, so an entry can be gone by the time it is looked at here.
async function makeDirectoriesWritable(target: string): Promise<void> {
  try {
    const stat = await fs.lstat(target);
    if (!stat.isDirectory()) {
      return;
    }
    await fs.chmod(target, (stat.mode & 0o7777) | 0o700);
    for (const entry of await fs.readdir(target)) {
      await makeDirectoriesWritable(path.join(target, entry));
    }
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) {
      throw error;
    }
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    /* c8 ignore next - EPERM means the process exists but we lack permission to signal it; treat as alive. */
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function readLockOwner(lockDir: string): Promise<LockOwner | null> {
  try {
    const raw = await fs.readFile(path.join(lockDir, 'owner'), 'utf8');
    const [pidLine, atLine] = raw.split('\n');
    const pid = Number.parseInt(pidLine, 10);
    if (!Number.isFinite(pid)) {
      return null;
    }
    return { pid, at: atLine ?? '' };
  } catch {
    return null;
  }
}

function sameOwner(left: LockOwner | null, right: LockOwner | null): boolean {
  return left === null || right === null ? left === right : left.pid === right.pid && left.at === right.at;
}

// A reaper that crashed leaves its mutex behind; reapers hold it for a few milliseconds, so after this it is abandoned.
const REAPER_MUTEX_STALE_MS = 10_000;
// How often a release looks at a busy mutex again.
const REAPER_MUTEX_POLL_MS = 25;

// Takes the reaper mutex `<lock>.reaper`. A mutex that is held is forgotten once it is abandoned. Without `wait` the
// caller gives up at once (an acquirer simply tries again later); with it, the call waits until it has the mutex,
// which an abandoned mutex bounds. Waiting, a missing parent directory means the lock is gone as well (false), and any
// other error than a held mutex is thrown instead of waiting for nothing.
async function takeReaperMutex(mutex: string, wait: boolean): Promise<boolean> {
  while (true) {
    try {
      await fs.mkdir(mutex);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (wait && code === 'ENOENT') {
        return false;
      }
      if (wait && code !== 'EEXIST') {
        throw error;
      }
      // Another reaper is at work, or one crashed: forget an abandoned mutex, and let the next attempt try again.
      const created = await fs.stat(mutex).then((stat) => stat.mtimeMs, () => null);
      if (created !== null && Date.now() - created > REAPER_MUTEX_STALE_MS) {
        await fs.rm(mutex, { recursive: true, force: true });
      }
      if (!wait) {
        return false;
      }
      await sleep(REAPER_MUTEX_POLL_MS);
    }
  }
}

// Removes a lock that was judged stale. Judging and removing are two steps, and another process may have reclaimed the
// lock and acquired it again in between: removing by name would remove a live lock. Only reapers remove a lock
// directory that exists (everybody else creates it when it is absent), so one reaper at a time, under a mutex of its
// own, looks at the owner again and removes the lock only when it is still the owner that was judged stale. A holder
// releasing its own lock, and `cache unlock`, go through here as well (`wait`): a holder whose lock was reaped and
// taken by another process must not remove the new holder's lock.
async function removeStaleLock(lockDir: string, judged: LockOwner | null, ownerlessGraceMs: number, wait = false): Promise<boolean> {
  const mutex = `${lockDir}.reaper`;
  if (!(await takeReaperMutex(mutex, wait))) {
    return false;
  }
  try {
    if (!sameOwner(await readLockOwner(lockDir), judged)) {
      return false;
    }
    // A lock with no owner is only abandoned when it is not new, and that is asked again here: the directory judged
    // ownerless may be gone, and a new one that has no owner file yet is not the abandoned lock.
    if (judged === null && ownerlessGraceMs > 0 && !(await isOlderThan(lockDir, ownerlessGraceMs))) {
      return false;
    }
    await fs.rm(lockDir, { recursive: true, force: true });
    return true;
  } finally {
    await fs.rm(mutex, { recursive: true, force: true });
  }
}

/** Removes the lock only while `owner` (as `readLockOwner` read it) still holds it; true when it was removed. */
export async function removeLockIfOwner(lockDir: string, owner: LockOwner | null): Promise<boolean> {
  return removeStaleLock(lockDir, owner, 0, true);
}

// A lock directory without an owner file is either abandoned or being created right now: the creator makes the
// directory first and writes the owner file a moment later. `ownerlessGraceMs` (0 by default) is how long such a
// directory is left alone before it counts as abandoned (`isOlderThan`).
async function isOlderThan(dir: string, ageMs: number): Promise<boolean> {
  const modified = await fs.stat(dir).then((stat) => stat.mtimeMs, () => null);
  return modified !== null && Date.now() - modified >= ageMs;
}

async function tryReapStaleLock(lockDir: string, ownerlessGraceMs: number, staleTtlMs: number): Promise<boolean> {
  const owner = await readLockOwner(lockDir);
  if (!owner) {
    if (ownerlessGraceMs > 0 && !(await isOlderThan(lockDir, ownerlessGraceMs))) {
      return false;
    }
    return removeStaleLock(lockDir, null, ownerlessGraceMs);
  }
  const parsed = Date.parse(owner.at);
  const ageMs = Number.isFinite(parsed) ? Date.now() - parsed : Number.POSITIVE_INFINITY;
  if (ageMs < staleTtlMs && isProcessAlive(owner.pid)) {
    return false;
  }
  return removeStaleLock(lockDir, owner, ownerlessGraceMs);
}

export interface DirLockOptions {
  /** How long to wait for another holder before `timeoutError` is thrown. */
  timeoutMs: number;
  /** Pause between attempts. */
  pollMs: number;
  /**
   * Set it (milliseconds, more than 0) for a lock that many processes contend for at once: a lock directory that has no
   * owner file yet is then left alone for this long, and a holder that died is reaped on every attempt instead of only
   * the first. Left out, an owner-less directory is reaped at once and only the first attempt reaps.
   */
  ownerlessGraceMs?: number;
  /** A lock older than this is reclaimed even when its owner process is alive (its pid may have been reused). Five minutes when left out; give a lock held across network operations a TTL that covers them. */
  staleTtlMs?: number;
  timeoutError: (lockDir: string, owner: LockOwner | null) => Error;
}

// A lock is a directory (mkdir is atomic) holding an `owner` file with the pid and the time. A lock whose owner process
// is gone, or that is older than `staleTtlMs` (five minutes by default), is reclaimed. Returns the release function,
// which removes the lock only while it still holds this pid and time: a lock that was reclaimed from this process and
// taken by another stays with the other. The release never throws, because it runs in a `finally`, where an error
// would replace the result or the error of the work: a lock it cannot remove (the reaper mutex cannot be created for
// want of permission or space) stays and is reclaimed once this process is gone.
export async function acquireDirLock(lockDir: string, options: DirLockOptions): Promise<() => Promise<void>> {
  await ensureDir(path.dirname(lockDir));
  const deadline = Date.now() + options.timeoutMs;
  const ownerlessGraceMs = options.ownerlessGraceMs ?? 0;
  const staleTtlMs = options.staleTtlMs ?? LOCK_STALE_TTL_MS;
  let reapAttempted = false;
  while (true) {
    try {
      await fs.mkdir(lockDir);
      const ownerPath = path.join(lockDir, 'owner');
      const ownerStage = path.join(lockDir, `owner.tmp-${process.pid}`);
      const owner: LockOwner = { pid: process.pid, at: new Date().toISOString() };
      try {
        await fs.writeFile(ownerStage, `${owner.pid}\n${owner.at}\n`);
        await fs.rename(ownerStage, ownerPath);
        /* c8 ignore next 4 - lockDir is freshly created and writable; an owner-stage write/rename failure inside it can only happen under unusual fs errors that are not reproducible from userland. */
      } catch (ownerError) {
        await fs.rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
        throw ownerError;
      }
      return async () => {
        await removeLockIfOwner(lockDir, owner).catch(() => undefined);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      if (!reapAttempted || ownerlessGraceMs > 0) {
        reapAttempted = true;
        if (await tryReapStaleLock(lockDir, ownerlessGraceMs, staleTtlMs)) {
          continue;
        }
      }
      if (Date.now() > deadline) {
        throw options.timeoutError(lockDir, await readLockOwner(lockDir));
      }
      await sleep(options.pollMs);
    }
  }
}
