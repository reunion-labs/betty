import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureMirror, inspectCache, mirrorPath, rebuildCache } from './cache.js';
import { exists } from './fsutil.js';
import { initRoot } from './init.js';
import { readManifest, writeManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { acquirePoolLock, poolPaths, readPoolLockOwner } from './pool-store.js';
import { readRegistry, requireRepo, scanRepos } from './registry.js';
import { removeReposFromTask } from './repo-removal.js';
import { latestRestorePoint, restorePointDirectory } from './restore-points.js';
import { git } from './shell.js';
import { startTask } from './task.js';
import { makeSourceRepo, makeTempDir } from './testing/index.js';
import type { RepoRegistryEntry } from './types.js';

// cache rebuild --execute deletes a mirror, and with it the object store of every worktree made from it. These tests
// pin what makes it refuse.

let base = '';
let root = '';
let sources = '';

beforeEach(async () => {
  base = await makeTempDir('betty-cache-rebuild-');
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function registered(agentRoot: string, repo = 'repo-a'): Promise<RepoRegistryEntry> {
  await makeSourceRepo(sources, repo);
  await scanRepos(agentRoot, sources, true);
  return requireRepo(await readRegistry(agentRoot), repo);
}

async function startedTask(agentRoot: string, slug: string): Promise<string> {
  return (await startTask(agentRoot, slug, ['repo-a'], {}, { deps: 'off', refreshLocal: false })).taskRoot as string;
}

// The HEAD file stands for the whole mirror: it is gone once the mirror was deleted.
const mirrorHead = (agentRoot: string) => path.join(mirrorPath(agentRoot, 'repo-a'), 'HEAD');

describe('cache rebuild refuses a mirror that is still in use', () => {
  // On a machine where /home is a symlink to another directory (say /srv/home), the default root and the root that `locate` reports (or a
  // physical working directory) name the same directory in two spellings.
  it('refuses through either spelling of a root behind a symlink, and cache inspect counts the task in both', async () => {
    await fs.mkdir(path.join(base, 'real'));
    await fs.symlink(path.join(base, 'real'), path.join(base, 'link'));
    const linked = path.join(base, 'link', 'root');
    const physical = path.join(base, 'real', 'root');
    await initRoot(linked);
    const entry = await registered(linked);
    const taskRoot = await startedTask(linked, 'through-the-link');
    const head = await fs.readFile(mirrorHead(physical), 'utf8');

    for (const spelling of [physical, linked]) {
      for (const execute of [false, true]) {
        await expect(rebuildCache(spelling, 'repo-a', entry, execute)).rejects.toMatchObject({
          code: 'VALIDATION_ERROR',
          message: 'Mirror is still referenced by active tasks: repo-a',
          hint: 'End the tasks in details.activeTasks first (`betty cache inspect --json` lists them).',
          details: { activeTasks: [path.join(spelling, 'tasks', path.basename(taskRoot))] }
        });
      }
      expect((await inspectCache(spelling)).find((mirror) => mirror.repo === 'repo-a')?.activeTasks).toEqual([path.join(spelling, 'tasks', path.basename(taskRoot))]);
    }
    expect(await fs.readFile(mirrorHead(physical), 'utf8')).toBe(head);
  });

  it('refuses while a task manifest cannot be read, which cache inspect skips', async () => {
    await initRoot(root);
    const entry = await registered(root);
    // A mirror that does not exist yet has no worktrees.
    await expect(rebuildCache(root, 'repo-a', entry, false)).resolves.toMatchObject({ dryRun: true });
    await ensureMirror(root, 'repo-a', { canonical: entry.local_path!, value: entry.local_path!, type: 'local_path', preference: 'local-first', git_url: null, local_path: entry.local_path! }, 0);
    const broken = path.join(rootPaths(root).tasks, 'task-broken');
    await fs.mkdir(path.join(broken, 'context'), { recursive: true });
    await fs.writeFile(path.join(broken, 'context', 'manifest.yaml'), 'schema_version: 99\nrepos: [\n');

    for (const execute of [false, true]) {
      const refusal = await rebuildCache(root, 'repo-a', entry, execute).then(
        () => null,
        (caught: unknown) => caught as { hint: string }
      );
      expect(refusal).toMatchObject({ code: 'VALIDATION_ERROR', details: { activeTasks: [], unreadableTasks: [broken] } });
      // Repairing is the one fix: a task moved out of tasks/ to get past the refusal keeps worktrees on this mirror
      // that the rebuild no longer sees, and their unpushed commits go with the mirror.
      expect(refusal?.hint).toMatch(/^Repair the manifest/);
      expect(refusal?.hint).toContain('(`betty status <task> --json` and `betty doctor <task> --json` name the error)');
      expect(refusal?.hint).not.toMatch(/move/i);
    }
    expect(await exists(mirrorHead(root))).toBe(true);
    expect((await inspectCache(root)).find((mirror) => mirror.repo === 'repo-a')).toMatchObject({ activeTasks: [] });

    await fs.rm(broken, { recursive: true });
    await expect(rebuildCache(root, 'repo-a', entry, true)).resolves.toMatchObject({ dryRun: false, fetched: { status: 'initialized' } });
  });

  it('refuses while the mirror registers a worktree outside its pool that still exists, and not for one that is gone', async () => {
    await initRoot(root);
    const entry = await registered(root);
    await ensureMirror(root, 'repo-a', { canonical: entry.local_path!, value: entry.local_path!, type: 'local_path', preference: 'local-first', git_url: null, local_path: entry.local_path! }, 0);
    const mirror = mirrorPath(root, 'repo-a');
    // A worktree no manifest names, such as a checkout of a task whose manifest was rewritten by hand.
    const stray = path.join(base, 'stray');
    git(['--git-dir', mirror, 'worktree', 'add', '--detach', stray, 'main']);

    for (const execute of [false, true]) {
      await expect(rebuildCache(root, 'repo-a', entry, execute)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'Mirror still has worktrees: repo-a',
        // The command is printed in backticks, with the mirror quoted for a shell, so it runs as printed.
        hint: expect.stringContaining(`(\`git --git-dir ${mirror} worktree remove <path>\`)`),
        details: { activeTasks: [], worktrees: [stray] }
      });
    }
    expect(await exists(mirrorHead(root))).toBe(true);

    await fs.rm(stray, { recursive: true });
    await expect(rebuildCache(root, 'repo-a', entry, true)).resolves.toMatchObject({ dryRun: false, fetched: { status: 'initialized' } });
  });

  it('refuses while an active task has a restore point of the repo that can still be restored', async () => {
    await initRoot(root);
    const entry = await registered(root);
    const taskRoot = await startedTask(root, 'removed-repo');
    await removeReposFromTask(root, taskRoot, ['repo-a']);
    const point = (await latestRestorePoint(taskRoot, 'repo-a'))!;
    const file = path.join(restorePointDirectory(taskRoot, 'repo-a', point.id), 'restore-point.json');
    const edit = async (change: (value: Record<string, any>) => void) => {
      const value = JSON.parse(await fs.readFile(file, 'utf8'));
      change(value);
      await fs.writeFile(file, JSON.stringify(value));
    };
    // Entries that are no task or no restore point are passed over.
    await fs.writeFile(path.join(rootPaths(root).tasks, 'plain-file'), 'skip');
    await fs.mkdir(path.join(rootPaths(root).tasks, 'gone.terminating-1', 'context', 'restore-points', 'repo-a', point.id), { recursive: true });
    await fs.writeFile(path.join(taskRoot, 'context', 'restore-points', 'repo-a', 'notes.txt'), 'not a point');
    await fs.mkdir(path.join(taskRoot, 'context', 'restore-points', 'repo-a', '20991231T235959999Z-0000beef'));

    for (const state of ['removed', 'removing', 'restoring']) {
      await edit((value) => {
        value.state = state;
      });
      for (const execute of [false, true]) {
        await expect(rebuildCache(root, 'repo-a', entry, execute)).rejects.toMatchObject({
          code: 'VALIDATION_ERROR',
          message: 'Mirror is still needed by restore points of removed repositories: repo-a',
          hint: expect.stringContaining('(`betty restore-repo <task> --repo repo-a --json`)'),
          details: { activeTasks: [], unreadableTasks: [], worktrees: [], restorePoints: [{ taskRoot, repo: 'repo-a', id: point.id, state }] }
        });
      }
    }
    expect(await exists(mirrorHead(root))).toBe(true);

    // Neither a point that is done with nor one of a standalone clone or of another mirror holds the mirror.
    for (const change of [
      (value: Record<string, any>) => Object.assign(value, { state: 'restored' }),
      (value: Record<string, any>) => Object.assign(value, { state: 'discarded' }),
      (value: Record<string, any>) => Object.assign(value, { state: 'removed', backend: 'fake' }),
      (value: Record<string, any>) => Object.assign(value, { backend: 'worktree', manifestEntry: { ...value.manifestEntry, cache: path.join(base, 'elsewhere', 'repo-a.git') } })
    ]) {
      await edit(change);
      await expect(rebuildCache(root, 'repo-a', entry, false)).resolves.toMatchObject({ dryRun: true });
    }
    await fs.rm(rootPaths(root).tasks, { recursive: true });
    await expect(rebuildCache(root, 'repo-a', entry, true)).resolves.toMatchObject({ dryRun: false, fetched: { status: 'initialized' } });
  });

  it('rebuilds a directory Git cannot open, unless it has worktree registrations', async () => {
    await initRoot(root);
    const entry = await registered(root);
    const mirror = mirrorPath(root, 'repo-a');
    await fs.mkdir(path.join(mirror, 'worktrees', 'kept'), { recursive: true });
    await expect(rebuildCache(root, 'repo-a', entry, true)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { worktrees: [path.join(mirror, 'worktrees', 'kept')] }
    });
    await fs.rm(path.join(mirror, 'worktrees'), { recursive: true });
    await expect(rebuildCache(root, 'repo-a', entry, true)).resolves.toMatchObject({ dryRun: false, fetched: { status: 'initialized' } });
  });

  // When Git cannot open the mirror (here its HEAD is damaged), the registrations are read from the files Git keeps: a
  // pool entry is still told apart from a worktree a task or a person made, and a worktree that is gone counts for
  // nothing.
  it('judges the registrations of a mirror Git cannot open by the worktrees they name', async () => {
    await initRoot(root);
    const entry = await registered(root);
    await ensureMirror(root, 'repo-a', { canonical: entry.local_path!, value: entry.local_path!, type: 'local_path', preference: 'local-first', git_url: null, local_path: entry.local_path! }, 0);
    const mirror = mirrorPath(root, 'repo-a');
    const poolEntry = path.join(poolPaths(root, 'repo-a').worktrees, '0000cafe');
    const stray = path.join(base, 'stray');
    const gone = path.join(base, 'gone');
    for (const worktree of [poolEntry, stray, gone]) {
      git(['--git-dir', mirror, 'worktree', 'add', '--detach', worktree, 'main']);
    }
    await fs.rm(gone, { recursive: true });
    await fs.writeFile(path.join(mirror, 'HEAD'), 'damaged\n');
    expect(git(['--git-dir', mirror, 'worktree', 'list'], undefined, true).status).not.toBe(0);

    const error = await rebuildCache(root, 'repo-a', entry, true).then(
      () => null,
      (caught: unknown) => caught as { code: string; message: string; hint: string; details: Record<string, unknown> }
    );
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Mirror still has worktrees: repo-a', details: { worktrees: [stray] } });
    expect(error?.hint).toContain('Git cannot open this mirror, so git worktree remove cannot either.');
    expect(error?.hint).not.toContain('`');

    await fs.rm(stray, { recursive: true });
    await expect(rebuildCache(root, 'repo-a', entry, true)).resolves.toMatchObject({ dryRun: false, fetched: { status: 'initialized' } });
    expect(await exists(poolEntry)).toBe(false);
  });

  // Git 2.48 and later can record a worktree with relative paths (`worktree.useRelativePaths`): `worktrees/<name>/gitdir`
  // then holds the path of the worktree's `.git` relative to `worktrees/<name>`. The Git of this machine cannot write
  // it, so the records are rewritten by hand, as Git 2.48 writes them.
  it('reads the registrations of a mirror Git cannot open also when they are recorded with relative paths', async () => {
    await initRoot(root);
    const entry = await registered(root);
    await ensureMirror(root, 'repo-a', { canonical: entry.local_path!, value: entry.local_path!, type: 'local_path', preference: 'local-first', git_url: null, local_path: entry.local_path! }, 0);
    const mirror = mirrorPath(root, 'repo-a');
    const poolEntry = path.join(poolPaths(root, 'repo-a').worktrees, '0000cafe');
    const stray = path.join(base, 'stray');
    const gone = path.join(base, 'gone');
    for (const worktree of [poolEntry, stray, gone]) {
      git(['--git-dir', mirror, 'worktree', 'add', '--detach', worktree, 'main']);
      const admin = await fs.realpath(/^gitdir: (.*)$/m.exec(await fs.readFile(path.join(worktree, '.git'), 'utf8'))![1]!);
      await fs.writeFile(path.join(admin, 'gitdir'), `${path.relative(admin, path.join(await fs.realpath(worktree), '.git'))}\n`);
    }
    await fs.rm(gone, { recursive: true });
    await fs.writeFile(path.join(mirror, 'HEAD'), 'damaged\n');
    expect(git(['--git-dir', mirror, 'worktree', 'list'], undefined, true).status).not.toBe(0);

    await expect(rebuildCache(root, 'repo-a', entry, true)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Mirror still has worktrees: repo-a',
      details: { worktrees: [await fs.realpath(stray)] }
    });
    await fs.rm(stray, { recursive: true });
    await expect(rebuildCache(root, 'repo-a', entry, true)).resolves.toMatchObject({ dryRun: false, fetched: { status: 'initialized' } });
    expect(await exists(poolEntry)).toBe(false);
  });

  // A path recorded in a manifest or a restore point that cannot be resolved (no permission on a directory, a symlink
  // loop) cannot be compared either: it may name the mirror, so the rebuild stops instead of deleting.
  it('stops, deleting nothing, when a recorded mirror path cannot be resolved', async () => {
    await initRoot(root);
    const entry = await registered(root);
    const taskRoot = await startedTask(root, 'unresolvable-path');
    await removeReposFromTask(root, taskRoot, ['repo-a']);
    const point = (await latestRestorePoint(taskRoot, 'repo-a'))!;
    const file = path.join(restorePointDirectory(taskRoot, 'repo-a', point.id), 'restore-point.json');
    const locked = path.join(base, 'locked');
    await fs.mkdir(locked);
    await fs.symlink(rootPaths(root).mirrors, path.join(locked, 'mirrors'));
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    value.manifestEntry.cache = path.join(locked, 'mirrors', 'repo-a.git');
    await fs.writeFile(file, JSON.stringify(value));

    await fs.chmod(locked, 0o000);
    try {
      await expect(rebuildCache(root, 'repo-a', entry, true)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: `Cannot resolve a path that cache rebuild has to compare: ${value.manifestEntry.cache}`,
        details: { path: value.manifestEntry.cache, code: 'EACCES' },
        // Making the path resolvable is the fix; moving the task that records it would hide its worktrees instead.
        hint: expect.not.stringMatching(/move/i)
      });
    } finally {
      await fs.chmod(locked, 0o700);
    }
    expect(await exists(mirrorHead(root))).toBe(true);
    // Readable, the path names the mirror.
    await expect(rebuildCache(root, 'repo-a', entry, false)).rejects.toMatchObject({
      message: 'Mirror is still needed by restore points of removed repositories: repo-a'
    });
  });

  // Only a worktree that is missing is gone. One under a directory this user cannot enter may still be there, and still
  // need the mirror, so the rebuild stops on it as on any path it cannot resolve.
  it('stops, deleting nothing, when it cannot tell whether a registered worktree still exists', async () => {
    await initRoot(root);
    const entry = await registered(root);
    await ensureMirror(root, 'repo-a', { canonical: entry.local_path!, value: entry.local_path!, type: 'local_path', preference: 'local-first', git_url: null, local_path: entry.local_path! }, 0);
    const mirror = mirrorPath(root, 'repo-a');
    const locked = path.join(base, 'locked');
    const stray = path.join(locked, 'stray');
    await fs.mkdir(locked);
    git(['--git-dir', mirror, 'worktree', 'add', '--detach', stray, 'main']);

    await fs.chmod(locked, 0o000);
    try {
      for (const execute of [false, true]) {
        await expect(rebuildCache(root, 'repo-a', entry, execute)).rejects.toMatchObject({
          code: 'VALIDATION_ERROR',
          message: `Cannot resolve a path that cache rebuild has to compare: ${stray}`,
          details: { path: stray, code: 'EACCES' }
        });
      }
    } finally {
      await fs.chmod(locked, 0o700);
    }
    expect(await exists(mirrorHead(root))).toBe(true);
    // Readable, it is a worktree of the mirror.
    await expect(rebuildCache(root, 'repo-a', entry, false)).rejects.toMatchObject({ message: 'Mirror still has worktrees: repo-a', details: { worktrees: [stray] } });

    // A file where its parent directory was is as gone as a missing directory.
    await fs.rm(locked, { recursive: true });
    await fs.writeFile(locked, 'not a directory');
    await expect(rebuildCache(root, 'repo-a', entry, true)).resolves.toMatchObject({ dryRun: false, fetched: { status: 'initialized' } });
  });

  // cache inspect only reports, so a manifest's mirror path that cannot be resolved is compared as it is spelled there,
  // and the other mirrors and tasks are still reported; cache rebuild refuses on the same path.
  it('keeps cache inspect working when a manifest records a mirror path that cannot be resolved', async () => {
    await initRoot(root);
    const entry = await registered(root);
    const kept = await startedTask(root, 'kept-path');
    const odd = await startedTask(root, 'odd-path');
    const locked = path.join(base, 'locked');
    await fs.mkdir(locked);
    await fs.symlink(rootPaths(root).mirrors, path.join(locked, 'mirrors'));
    const manifest = await readManifest(odd);
    const recorded = path.join(locked, 'mirrors', 'repo-a.git');
    manifest.repos['repo-a'].cache = recorded;
    await writeManifest(odd, manifest);
    const activeTasks = async () => ((await inspectCache(root)).find((mirror) => mirror.repo === 'repo-a')?.activeTasks as string[]).sort();

    await fs.chmod(locked, 0o000);
    try {
      expect(await activeTasks()).toEqual([kept]);
      await expect(rebuildCache(root, 'repo-a', entry, false)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { path: recorded, code: 'EACCES' }
      });
    } finally {
      await fs.chmod(locked, 0o700);
    }
    expect(await activeTasks()).toEqual([kept, odd].sort());
  });

  // A pool fill fetches into the mirror and adds worktrees to it under the pool's own lock.
  it('refuses while a pool fill of the repo runs, and holds the fill lock itself while it replaces the mirror', async () => {
    await initRoot(root);
    const entry = await registered(root);
    await ensureMirror(root, 'repo-a', { canonical: entry.local_path!, value: entry.local_path!, type: 'local_path', preference: 'local-first', git_url: null, local_path: entry.local_path! }, 0);
    const pool = poolPaths(root, 'repo-a');
    const fill = (await acquirePoolLock(pool))!;

    await expect(rebuildCache(root, 'repo-a', entry, true)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'A pool fill of repo-a is running.',
      details: { repo: 'repo-a', pool: pool.dir, subcode: 'lock-held', retryable: true }
    });
    expect(await exists(mirrorHead(root))).toBe(true);
    await fill.release();

    const realRm = fs.rm.bind(fs);
    let fillLockWhileDeleting: number | null | undefined;
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === mirrorPath(root, 'repo-a')) {
        fillLockWhileDeleting = (await readPoolLockOwner(pool))?.pid ?? null;
      }
      return realRm(target, options);
    });
    await expect(rebuildCache(root, 'repo-a', entry, true)).resolves.toMatchObject({ dryRun: false, fetched: { status: 'initialized' } });
    expect(fillLockWhileDeleting).toBe(process.pid);
    expect(await exists(pool.lock)).toBe(false);
  });

  // The one fill lock that the next command cannot take over: a takeover of it was killed and left its marker.
  it('says that a retry is no use, and what to delete, when an interrupted takeover blocks the fill lock', async () => {
    await initRoot(root);
    const entry = await registered(root);
    const pool = poolPaths(root, 'repo-a');
    await fs.mkdir(pool.dir, { recursive: true });
    const record = (nonce: string) => JSON.stringify({ pid: 2147483647, startedAt: new Date().toISOString(), nonce });
    await fs.writeFile(pool.lock, record('gone'));
    await fs.writeFile(`${pool.lock}.reap-gone`, record('taker'));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(rebuildCache(root, 'repo-a', entry, true)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR', exitCode: 1, message: 'A pool fill of repo-a is running.', hint: expect.stringContaining(`delete ${pool.lock}, then retry`),
        details: { repo: 'repo-a', pool: pool.dir, subcode: 'lock-held', retryable: false }
      });
    }
    // What the hint says works.
    await fs.rm(pool.lock);
    await expect(rebuildCache(root, 'repo-a', entry, true)).resolves.toMatchObject({ dryRun: false });
  });

  // The first fill of a repo makes its pool directory, so a repo without one may get a fill at any moment: the rebuild
  // takes the fill lock all the same, and removes the directory that made again, unless something was put in it.
  it('holds the fill lock of a repo without a pool directory too, and leaves no directory behind', async () => {
    await initRoot(root);
    const entry = await registered(root);
    await ensureMirror(root, 'repo-a', { canonical: entry.local_path!, value: entry.local_path!, type: 'local_path', preference: 'local-first', git_url: null, local_path: entry.local_path! }, 0);
    const pool = poolPaths(root, 'repo-a');
    const realRm = fs.rm.bind(fs);
    let fillLockWhileDeleting: number | null | undefined;
    let fillArrives = false;
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === mirrorPath(root, 'repo-a')) {
        fillLockWhileDeleting = (await readPoolLockOwner(pool))?.pid ?? null;
        if (fillArrives) {
          // Stands for a fill that starts once the rebuild has released the lock.
          await fs.writeFile(pool.state, '{}');
        }
      }
      return realRm(target, options);
    });

    await expect(rebuildCache(root, 'repo-a', entry, true)).resolves.toMatchObject({ dryRun: false, fetched: { status: 'initialized' } });
    expect(fillLockWhileDeleting).toBe(process.pid);
    expect(await exists(pool.dir)).toBe(false);

    fillArrives = true;
    fillLockWhileDeleting = undefined;
    await expect(rebuildCache(root, 'repo-a', entry, true)).resolves.toMatchObject({ dryRun: false, fetched: { status: 'initialized' } });
    expect(fillLockWhileDeleting).toBe(process.pid);
    expect(await exists(pool.lock)).toBe(false);
    expect(await exists(pool.state)).toBe(true);
  });

  it('counts a restore point recorded through the other spelling of a root behind a symlink', async () => {
    await fs.mkdir(path.join(base, 'real'));
    await fs.symlink(path.join(base, 'real'), path.join(base, 'link'));
    const linked = path.join(base, 'link', 'root');
    const physical = path.join(base, 'real', 'root');
    await initRoot(linked);
    const entry = await registered(linked);
    const taskRoot = await startedTask(linked, 'removed-through-the-link');
    await removeReposFromTask(linked, taskRoot, ['repo-a']);
    const point = (await latestRestorePoint(taskRoot, 'repo-a'))!;
    // The point names the mirror the way the manifest did: through the link.
    expect(point.manifestEntry.cache).toBe(mirrorPath(linked, 'repo-a'));

    for (const spelling of [physical, linked]) {
      await expect(rebuildCache(spelling, 'repo-a', entry, false)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'Mirror is still needed by restore points of removed repositories: repo-a',
        details: {
          activeTasks: [],
          restorePoints: [{ taskRoot: path.join(spelling, 'tasks', path.basename(taskRoot)), repo: 'repo-a', id: point.id, state: 'removed' }]
        }
      });
    }
    expect(await exists(mirrorHead(physical))).toBe(true);
  });

  // The check that a dry run makes is not enough for --execute: a start may write its manifest between that check and
  // the deletion. So --execute looks again once it holds the mirror lock.
  it('looks again once it holds the mirror lock, and refuses for a task that appeared while it waited', async () => {
    await initRoot(root);
    const entry = await registered(root);
    const taskRoot = await startedTask(root, 'appears-while-waiting');
    // Out of tasks/ the task is invisible to the check, and so is its worktree: the registered path is gone.
    const away = path.join(base, 'away');
    await fs.rename(taskRoot, away);
    await expect(rebuildCache(root, 'repo-a', entry, false)).resolves.toMatchObject({ dryRun: true });
    const lockDir = path.join(rootPaths(root).locks, 'repo-a.lock');
    await fs.mkdir(lockDir);
    await fs.writeFile(path.join(lockDir, 'owner'), `${process.pid}\n${new Date().toISOString()}\n`);

    const outcome = rebuildCache(root, 'repo-a', entry, true).then(
      () => null,
      (error: unknown) => error
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    await fs.rename(away, taskRoot);
    await fs.rm(lockDir, { recursive: true });

    expect(await outcome).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Mirror is still referenced by active tasks: repo-a',
      details: { activeTasks: [taskRoot] }
    });
    expect(await exists(mirrorHead(root))).toBe(true);
    expect(await exists(lockDir)).toBe(false);
  });

  it('waits for the mirror lock before it deletes anything', async () => {
    await initRoot(root);
    const entry = await registered(root);
    await ensureMirror(root, 'repo-a', { canonical: entry.local_path!, value: entry.local_path!, type: 'local_path', preference: 'local-first', git_url: null, local_path: entry.local_path! }, 0);
    const lockDir = path.join(rootPaths(root).locks, 'repo-a.lock');
    await fs.mkdir(lockDir);
    await fs.writeFile(path.join(lockDir, 'owner'), `${process.pid}\n${new Date().toISOString()}\n`);

    let settled = false;
    const rebuilding = rebuildCache(root, 'repo-a', entry, true).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(settled).toBe(false);
    expect(await exists(mirrorHead(root))).toBe(true);

    await fs.rm(lockDir, { recursive: true });
    await expect(rebuilding).resolves.toMatchObject({ dryRun: false, fetched: { status: 'initialized' } });
    expect(await exists(lockDir)).toBe(false);
    // A repo that never had a pool gets no pool directory from the rebuild.
    expect(await exists(poolPaths(root, 'repo-a').dir)).toBe(false);
  });
});
