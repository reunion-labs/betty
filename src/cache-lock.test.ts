import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureMirror, inspectCache, lockTimeoutError, mirrorPath, readLastFetch, unlockCache } from './cache.js';
import { acquireDirLock, exists, readLockOwner, removeLockIfOwner } from './fsutil.js';
import { initRoot } from './init.js';
import { rootPaths } from './paths.js';
import { git } from './shell.js';
import { makeSourceRepo, makeTempDir } from './testing/index.js';

// The locks and shared files of the mirror cache: the mirror lock, the last-fetch record and the mirror's config file.

let root = '';
let sources = '';

beforeEach(async () => {
  root = await makeTempDir('betty-cache-lock-');
  sources = await makeTempDir('betty-cache-lock-src-');
  await initRoot(root);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function localSource(source: string) {
  return { canonical: source, value: source, type: 'local_path' as const, preference: 'local-first' as const, git_url: null, local_path: source };
}

async function holdLock(lockDir: string, pid: number, at: Date): Promise<string> {
  await fs.mkdir(lockDir, { recursive: true });
  const owner = `${pid}\n${at.toISOString()}\n`;
  await fs.writeFile(path.join(lockDir, 'owner'), owner);
  return owner;
}

const lockOptions = { timeoutMs: 1_000, pollMs: 10, timeoutError: () => new Error('still held') };

describe('releasing a directory lock', () => {
  it('leaves the lock alone when another process took it over in the meantime', async () => {
    const lockDir = path.join(root, 'taken.lock');
    const release = await acquireDirLock(lockDir, lockOptions);
    // The lock outlived its TTL, another process reaped it and holds it now.
    const other = await holdLock(lockDir, process.pid + 1, new Date());

    await release();

    expect(await fs.readFile(path.join(lockDir, 'owner'), 'utf8')).toBe(other);
    expect(await exists(`${lockDir}.reaper`)).toBe(false);
  });

  it('leaves a lock that this process took again later: the time differs, though the pid is the same', async () => {
    const lockDir = path.join(root, 'again.lock');
    const release = await acquireDirLock(lockDir, lockOptions);
    // Another caller in this process reclaimed the lock (its TTL passed) and holds it now.
    const again = await holdLock(lockDir, process.pid, new Date(Date.now() + 1_000));

    await release();

    expect(await fs.readFile(path.join(lockDir, 'owner'), 'utf8')).toBe(again);
  });

  it('does nothing when the lock is already gone, as after cache unlock --force', async () => {
    const lockDir = path.join(root, 'gone.lock');
    const release = await acquireDirLock(lockDir, lockOptions);
    await fs.rm(lockDir, { recursive: true });

    await expect(release()).resolves.toBeUndefined();

    expect(await exists(lockDir)).toBe(false);
    expect(await exists(`${lockDir}.reaper`)).toBe(false);
  });

  it('looks at the owner only once it holds the mutex, so a takeover while it waits for the mutex is seen', async () => {
    const lockDir = path.join(root, 'late.lock');
    const release = await acquireDirLock(lockDir, lockOptions);
    await fs.mkdir(`${lockDir}.reaper`);
    // The reaper that holds the mutex reclaims the lock, the next process takes it, and only then the mutex is free.
    let other = '';
    const takeover = new Promise<void>((resolve) => {
      setTimeout(() => {
        void (async () => {
          await fs.rm(lockDir, { recursive: true, force: true });
          other = await holdLock(lockDir, process.pid + 1, new Date());
          await fs.rm(`${lockDir}.reaper`, { recursive: true, force: true });
          resolve();
        })();
      }, 200);
    });

    await release();
    await takeover;

    expect(await fs.readFile(path.join(lockDir, 'owner'), 'utf8')).toBe(other);
    expect(await exists(`${lockDir}.reaper`)).toBe(false);
  });

  it('waits while a reaper holds the mutex, then removes its own lock', async () => {
    const lockDir = path.join(root, 'patient.lock');
    const release = await acquireDirLock(lockDir, lockOptions);
    await fs.mkdir(`${lockDir}.reaper`);
    setTimeout(() => void fs.rm(`${lockDir}.reaper`, { recursive: true, force: true }), 300);
    const started = Date.now();

    await release();

    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(await exists(lockDir)).toBe(false);
    expect(await exists(`${lockDir}.reaper`)).toBe(false);
  });

  it('forgets the mutex of a reaper that crashed', async () => {
    const lockDir = path.join(root, 'crashed.lock');
    const release = await acquireDirLock(lockDir, lockOptions);
    await fs.mkdir(`${lockDir}.reaper`);
    const longAgo = new Date(Date.now() - 3_600_000);
    await fs.utimes(`${lockDir}.reaper`, longAgo, longAgo);

    await release();

    expect(await exists(lockDir)).toBe(false);
    expect(await exists(`${lockDir}.reaper`)).toBe(false);
  });

  // A release runs in a `finally`: an error there would replace the result, or the error, of the work it ends. The lock
  // stays with this process's pid, so it is reclaimed once this process is gone. `cache unlock`, asked for the removal
  // itself, reports the error instead of waiting for nothing.
  it('leaves the lock, without throwing, when the mutex cannot be created', async () => {
    const parent = path.join(root, 'read-only');
    const lockDir = path.join(parent, 'stuck.lock');
    const release = await acquireDirLock(lockDir, lockOptions);
    const owner = await readLockOwner(lockDir);
    await fs.chmod(parent, 0o500);
    try {
      await expect(release()).resolves.toBeUndefined();
      await expect(removeLockIfOwner(lockDir, owner)).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      await fs.chmod(parent, 0o700);
    }
    expect(await readLockOwner(lockDir)).toEqual(owner);
  });

  it('does nothing when the directory of the lock is gone too', async () => {
    const parent = path.join(root, 'removed-parent');
    const lockDir = path.join(parent, 'orphan.lock');
    const release = await acquireDirLock(lockDir, lockOptions);
    const owner = await readLockOwner(lockDir);
    await fs.rm(parent, { recursive: true });

    await expect(release()).resolves.toBeUndefined();
    await expect(removeLockIfOwner(lockDir, owner)).resolves.toBe(false);

    expect(await exists(parent)).toBe(false);
  });
});

describe('the mirror lock', () => {
  it('stays with a live owner that has held it for ten minutes, as a long clone or fetch does', async () => {
    const lockDir = path.join(rootPaths(root).locks, 'slow.lock');
    const owner = await holdLock(lockDir, process.pid, new Date(Date.now() - 10 * 60_000));
    const now = Date.now();
    vi.spyOn(Date, 'now')
      .mockReturnValueOnce(now) // the deadline
      .mockReturnValueOnce(now) // the age of the lock: ten minutes
      .mockReturnValueOnce(now + 100) // before the deadline: wait and try again
      .mockReturnValue(now + 60_001); // past the deadline

    await expect(ensureMirror(root, 'slow', localSource('/tmp/slow'), 0)).rejects.toMatchObject({
      code: 'GIT_CACHE_ERROR',
      message: expect.stringContaining('Timed out')
    });
    expect(await fs.readFile(path.join(lockDir, 'owner'), 'utf8')).toBe(owner);
  });

  it('is taken over from a live owner after six hours, whose pid was reused', async () => {
    await holdLock(path.join(rootPaths(root).locks, 'reused.lock'), process.pid, new Date(Date.now() - 7 * 3_600_000));
    const source = await makeSourceRepo(sources, 'reused');

    await expect(ensureMirror(root, 'reused', localSource(source), 0)).resolves.toMatchObject({ status: 'initialized' });
    expect(await exists(path.join(rootPaths(root).locks, 'reused.lock'))).toBe(false);
  });
});

describe('cache unlock without --force', () => {
  it('removes a dead owner\'s lock only while that owner still holds it', async () => {
    const lockDir = path.join(rootPaths(root).locks, 'flip.lock');
    await holdLock(lockDir, 99999999, new Date());
    const taken = new Date();
    const realMkdir = fs.mkdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs, 'mkdir').mockImplementation((async (target: unknown, ...rest: unknown[]) => {
      // Between the check and the removal, the next command reaped the dead owner and took the lock.
      if (String(target) === `${lockDir}.reaper` && (await fs.readFile(path.join(lockDir, 'owner'), 'utf8')).startsWith('99999999')) {
        await holdLock(lockDir, process.pid, taken);
      }
      return realMkdir(target, ...rest);
    }) as never);

    await expect(unlockCache(root, 'flip')).resolves.toEqual({
      repo: 'flip',
      lockDir,
      removed: false,
      reason: 'owner-changed',
      owner: { pid: process.pid, at: taken.toISOString() },
      forced: false
    });
    expect(await exists(lockDir)).toBe(true);
    expect(await exists(`${lockDir}.reaper`)).toBe(false);
  });
});

describe('cache/metadata/last-fetch.json', () => {
  it('keeps the entry of every repo when several mirrors are refreshed at once', async () => {
    const names = ['one', 'two', 'three', 'four', 'five', 'six'];
    const repos = await Promise.all(names.map(async (name) => [name, await makeSourceRepo(sources, name)] as const));

    await Promise.all(repos.map(([name, source]) => ensureMirror(root, name, localSource(source), 0)));

    expect(Object.keys(await readLastFetch(root)).sort()).toEqual([...names].sort());
    expect(await exists(`${rootPaths(root).lastFetch}.lock`)).toBe(false);
  });

  it('reads a damaged file as empty, and the next fetch writes a good one', async () => {
    const file = rootPaths(root).lastFetch;
    await fs.mkdir(path.dirname(file), { recursive: true });
    for (const content of ['{"repo-a": ', 'null', '[]', '"text"']) {
      await fs.writeFile(file, content);
      await expect(readLastFetch(root)).resolves.toEqual({});
    }
    await expect(inspectCache(root)).resolves.toEqual([]);

    const source = await makeSourceRepo(sources, 'repo-a');
    await expect(ensureMirror(root, 'repo-a', localSource(source), 0)).resolves.toMatchObject({ status: 'initialized' });
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ 'repo-a': expect.objectContaining({ last_fetch_status: 'ok', source }) });
  });

  it('skips the record, without failing, while its lock stays busy', async () => {
    const lockDir = `${rootPaths(root).lastFetch}.lock`;
    const owner = await holdLock(lockDir, process.pid, new Date());
    const source = await makeSourceRepo(sources, 'repo-a');
    // Ten seconds pass as soon as the record asks for the lock: a live holder is waited for that long.
    const realNow = Date.now.bind(Date);
    let shift = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
    const realMkdir = fs.mkdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs, 'mkdir').mockImplementation((async (target: unknown, ...rest: unknown[]) => {
      if (String(target) === lockDir) {
        shift = 11_000;
      }
      return realMkdir(target, ...rest);
    }) as never);

    await expect(ensureMirror(root, 'repo-a', localSource(source), 0)).resolves.toMatchObject({ status: 'initialized' });
    expect(await readLastFetch(root)).toEqual({});
    expect(await fs.readFile(path.join(lockDir, 'owner'), 'utf8')).toBe(owner);
  });

  it('fails when the lock of the file cannot be created', async () => {
    const metadata = path.dirname(rootPaths(root).lastFetch);
    await fs.mkdir(metadata, { recursive: true });
    const source = await makeSourceRepo(sources, 'repo-a');
    await fs.chmod(metadata, 0o500);
    try {
      await expect(ensureMirror(root, 'repo-a', localSource(source), 0)).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      await fs.chmod(metadata, 0o700);
    }
  });
});

describe('the remote settings of a mirror', () => {
  const values = (mirror: string, key: string) => git(['-C', mirror, 'config', '--get-all', key], undefined, true).stdout.split('\n').filter(Boolean);

  it('are not written again on a mirror that has them, so a held config.lock does not fail the call', async () => {
    const source = await makeSourceRepo(sources, 'repo-a');
    await ensureMirror(root, 'repo-a', localSource(source), 0);
    const config = path.join(mirrorPath(root, 'repo-a'), 'config');
    const before = await fs.stat(config);
    // `git branch -D` of an end, or a task's `git push -u`, rewriting the shared config right now.
    await fs.writeFile(`${config}.lock`, '');
    try {
      await expect(ensureMirror(root, 'repo-a', localSource(source))).resolves.toMatchObject({ status: 'fresh' });
      await expect(ensureMirror(root, 'repo-a', localSource(source), 0)).resolves.toMatchObject({ status: 'fetched' });
    } finally {
      await fs.rm(`${config}.lock`);
    }
    const after = await fs.stat(config);
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  });

  it('are written when a value differs, is written without a value, or is there twice', async () => {
    const source = await makeSourceRepo(sources, 'repo-a');
    await ensureMirror(root, 'repo-a', localSource(source), 0);
    const mirror = mirrorPath(root, 'repo-a');
    const config = path.join(mirror, 'config');
    // `mirror` with no value is an implicit true.
    await fs.writeFile(config, (await fs.readFile(config, 'utf8')).replace(/\tmirror = false\n/, '\tmirror\n'));
    expect(await fs.readFile(config, 'utf8')).toMatch(/\tmirror\n/);
    git(['-C', mirror, 'config', '--add', 'remote.betty-source.fetch', '+refs/heads/*:refs/remotes/betty-source/*']);
    git(['-C', mirror, 'config', '--add', 'remote.lfsdefault', 'origin']);

    await expect(ensureMirror(root, 'repo-a', localSource(source))).resolves.toMatchObject({ status: 'fresh' });

    expect(values(mirror, 'remote.betty-source.mirror')).toEqual(['false']);
    expect(values(mirror, 'remote.betty-source.fetch')).toEqual(['+refs/heads/*:refs/remotes/betty-source/*']);
    expect(values(mirror, 'remote.lfsdefault')).toEqual(['betty-source']);
  });
});

describe('the timeout of the mirror lock', () => {
  const lockDir = () => path.join(rootPaths(root).locks, 'big-repo.lock');
  const timeout = async () => lockTimeoutError(lockDir(), await readLockOwner(lockDir())) as import('./errors.js').CliError;
  const DEAD_PID = 2147483647;

  beforeEach(async () => {
    await fs.mkdir(rootPaths(root).locks, { recursive: true });
  });

  it('tells a live holder to be waited for: retry in a minute, do not force', () => {
    const owner = { pid: process.pid, at: '2026-12-18T10:00:00.000Z' };
    const error = lockTimeoutError(lockDir(), owner) as import('./errors.js').CliError;
    expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', exitCode: 4, message: `Timed out waiting for lock: ${lockDir()}` });
    expect(error.details).toEqual({ lockDir: lockDir(), owner, ownerAlive: true, subcode: 'lock-held', retryable: true });
    expect(error.hint).toBe(
      `Another betty command (pid ${process.pid}, since 2026-12-18T10:00:00.000Z) holds this lock while it clones, fetches, rebuilds or maintains (cache gc --execute) the mirror, which can take minutes. Run the command again once that command ends; the lock is released then. Do not force the lock while it is running.`
    );
  });

  it.each([
    ['whose process is gone', `${DEAD_PID}\n2026-12-18T10:00:00.000Z\n`, { pid: DEAD_PID, at: '2026-12-18T10:00:00.000Z' }],
    ['without an owner file', null, null],
    ['with an empty owner file', '', null],
    ['with a damaged owner file', 'damaged\n', null],
    ['that was just released', undefined, null]
  ])('is worth another try for a lock %s, which the next command then gets', async (_label, content, owner) => {
    if (content !== undefined) await fs.mkdir(lockDir());
    if (content) await fs.writeFile(path.join(lockDir(), 'owner'), content);
    if (content === '') await fs.writeFile(path.join(lockDir(), 'owner'), '');
    const error = await timeout();
    expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', exitCode: 4, message: `Timed out waiting for lock: ${lockDir()}` });
    expect(error.details).toEqual({ lockDir: lockDir(), owner, ownerAlive: false, subcode: 'lock-held', retryable: true });
    // First the same command again; `cache unlock` only for a lock that stays.
    expect(error.hint).toBe('The holder of this lock is gone or unknown. Run the command again: it reclaims the lock when it starts. Only if it times out on this lock again, run `betty cache unlock big-repo`; the Skill reference on locks (skills/betty/references/hooks.md) says when --force is needed.');
    const source = await makeSourceRepo(sources, 'big-repo');
    await expect(ensureMirror(root, 'big-repo', localSource(source))).resolves.toMatchObject({ status: 'initialized' });
    expect(await exists(lockDir())).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0).each([
    ['whose process is gone', `${DEAD_PID}\n2026-12-18T10:00:00.000Z\n`, false],
    ['without an owner file', null, false],
    ['of a live process', `${process.pid}\n${new Date().toISOString()}\n`, true]
  ])('is not worth another try for a lock %s in a directory that this user cannot write', async (_label, content, ownerAlive) => {
    const { locks } = rootPaths(root);
    await fs.mkdir(lockDir());
    if (content) await fs.writeFile(path.join(lockDir(), 'owner'), content);
    await fs.chmod(locks, 0o555);
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(acquireDirLock(lockDir(), { timeoutMs: 50, pollMs: 5, timeoutError: () => new Error('still held') })).rejects.toThrow('still held');
      }
      const error = await timeout();
      expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', exitCode: 4, message: `Timed out waiting for lock: ${lockDir()}`, details: { ownerAlive, subcode: 'lock-held', retryable: false } });
      expect(error.hint).toBe(`This user cannot write ${locks}, so the lock can neither be reclaimed nor taken. Make the directory writable, then run the command again.`);
    } finally {
      await fs.chmod(locks, 0o755);
    }
  });
});
