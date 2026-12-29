import { Ajv2020 } from 'ajv/dist/2020.js';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { hookStore } from './hooks-store.js';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { rootPaths } from './paths.js';
import { holdsProtectedFiles, previewTerminating, reapTerminating, spawnBackgroundReclaim } from './reclaim.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { endTask, startTask } from './task.js';
import { stagingWithProtectedFiles } from './task-end-archive.js';
import { externalTimeout } from './testing/external-timeout.js';
import { jsonSchemaDirectory, makeTempDir } from './testing/index.js';

const validateGcResult = new Ajv2020({ allErrors: true, strict: false }).compile(
  JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), 'gc-result.schema.json'), 'utf8'))
);

function expectGcSchemaValid(data: unknown): void {
  if (!validateGcResult(data)) {
    throw new Error(`gc-result.schema.json rejected ${JSON.stringify(data)}: ${JSON.stringify(validateGcResult.errors, null, 2)}`);
  }
}

async function tree(dir: string, files: Record<string, string>): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), content);
  }
}

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'test@example.local'], repo);
  git(['config', 'user.name', 'Betty Reclaim Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await runCliEntrypoint(['node', 'betty', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => {
      exitCode = value;
    }
  });
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
}

async function gone(target: string): Promise<boolean> {
  return fs.access(target).then(
    () => false,
    () => true
  );
}

async function waitUntilGone(target: string): Promise<void> {
  const deadline = Date.now() + externalTimeout(5000);
  while (Date.now() < deadline) {
    if (await gone(target)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`sentinel was not reclaimed in time: ${target}`);
}

describe('task workspace reclamation', () => {
  it('reclaims synchronously when reclaim mode is sync', async () => {
    const root = await makeTempDir('betty-reclaim-sync-');
    const sources = await makeTempDir('betty-reclaim-src-');
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'sync-end', ['repo-a'], {});
    const taskRoot = started.taskRoot as string;

    const ended = (await endTask(root, taskRoot, true, { reclaim: 'sync' })) as {
      removedTaskRoot: string;
      reclaim: { mode: string; sentinel: string; reclaimed: boolean };
    };
    expect(ended.removedTaskRoot).toBe(taskRoot);
    expect(ended.reclaim).toMatchObject({ mode: 'sync', reclaimed: true });
    expect(await gone(taskRoot)).toBe(true);
    expect(await gone(ended.reclaim.sentinel)).toBe(true);
  });

  it('returns before reclamation finishes when reclaim mode defaults to background', async () => {
    const root = await makeTempDir('betty-reclaim-bg-');
    const sources = await makeTempDir('betty-reclaim-src-');
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'bg-end', ['repo-a'], {});
    const taskRoot = started.taskRoot as string;

    const ended = (await endTask(root, taskRoot, true)) as {
      removedTaskRoot: string;
      reclaim: { mode: string; sentinel: string; pid: number | null };
    };
    expect(ended.removedTaskRoot).toBe(taskRoot);
    expect(ended.reclaim.mode).toBe('background');
    expect(typeof ended.reclaim.pid).toBe('number');
    // The task root is logically gone the moment end returns, even though the
    // detached reclaim is still unlinking the sentinel's files.
    expect(await gone(taskRoot)).toBe(true);
    await waitUntilGone(ended.reclaim.sentinel);
  });

  // Root ignores the modes of directories.
  it.skipIf(process.getuid?.() === 0)('reclaims read-only directories in the background too, and changes nothing outside the tree', async () => {
    const base = await makeTempDir('betty-reclaim-read-only-');
    const [sentinel, outside] = [path.join(base, 'task.terminating-1-x'), path.join(base, 'outside')];
    await tree(sentinel, { 'plain.txt': 'x', 'node_modules/pkg/locked/index.js': 'x', 'closed/inner/deep/file': 'x' });
    await tree(outside, { 'locked/kept.txt': 'kept', 'store/shared.js': 'shared' });
    // As a package manager does it: a file of the tree is a hard link to the one in its store.
    await fs.chmod(path.join(outside, 'store', 'shared.js'), 0o444);
    await fs.link(path.join(outside, 'store', 'shared.js'), path.join(sentinel, 'node_modules', 'pkg', 'locked', 'shared.js'));
    // In a read-only directory, so that the first removal cannot take it and the step that changes permissions meets it.
    await fs.symlink(path.join(outside, 'locked'), path.join(sentinel, 'node_modules', 'pkg', 'locked', 'link'));
    const locked: Array<[string, number]> = [
      [path.join(outside, 'locked'), 0o555], [path.join(sentinel, 'node_modules', 'pkg', 'locked'), 0o555],
      // Neither can be read, one inside the other.
      [path.join(sentinel, 'closed', 'inner'), 0], [path.join(sentinel, 'closed'), 0], [sentinel, 0o555]
    ];
    for (const [directory, mode] of locked) await fs.chmod(directory, mode);
    try {
      expect(spawnBackgroundReclaim(sentinel)).toEqual(expect.any(Number));
      await waitUntilGone(sentinel);
      expect((await fs.stat(path.join(outside, 'locked'))).mode & 0o777).toBe(0o555);
      expect((await fs.stat(path.join(outside, 'store', 'shared.js'))).mode & 0o777).toBe(0o444);
      expect(await fs.readFile(path.join(outside, 'locked', 'kept.txt'), 'utf8')).toBe('kept');
      expect(await fs.readFile(path.join(outside, 'store', 'shared.js'), 'utf8')).toBe('shared');
    } finally {
      for (const [directory] of [...locked].reverse()) await fs.chmod(directory, 0o755).catch(() => undefined);
    }

    // A sentinel that is a link goes, and what it leads to stays.
    const link = path.join(base, 'link.terminating-2-x');
    await fs.symlink(outside, link);
    spawnBackgroundReclaim(link);
    await waitUntilGone(link);
    expect((await fs.readdir(outside)).sort()).toEqual(['locked', 'store']);
  });

  it.skipIf(process.getuid?.() === 0)('leaves no sentinel of a task with a read-only directory', async () => {
    const root = await makeTempDir('betty-reclaim-bg-locked-');
    await initRoot(root);
    const taskRoot = (await startTask(root, 'locked-end', [], {})).taskRoot as string;
    await tree(taskRoot, { 'node_modules/pkg/index.js': 'x' });
    await fs.chmod(path.join(taskRoot, 'node_modules', 'pkg'), 0o555);
    const ended = (await endTask(root, taskRoot, true)) as { reclaim: { mode: string; sentinel: string } };
    expect(ended.reclaim.mode).toBe('background');
    await waitUntilGone(ended.reclaim.sentinel);
    expect(await reapTerminating(root)).toEqual({ reaped: [], skipped: [] });
  });

  it('reaps leftover sentinels from tasks/ and archive/ while ignoring live entries', async () => {
    const emptyRoot = await makeTempDir('betty-reap-empty-');
    expect(await reapTerminating(emptyRoot)).toEqual({ reaped: [], skipped: [] });

    const root = await makeTempDir('betty-reap-');
    const { tasks, archive } = rootPaths(root);
    await fs.mkdir(tasks, { recursive: true });
    await fs.mkdir(archive, { recursive: true });

    const liveTask = path.join(tasks, 'task-live-abcd1234');
    const taskSentinel = path.join(tasks, 'task-old-abcd1234.terminating-1700000000000-deadbeef');
    const liveArchive = path.join(archive, 'abcd1234');
    const archiveSentinel = path.join(archive, 'old1234.terminating-1700000000000-cafef00d');
    for (const dir of [liveTask, taskSentinel, liveArchive, archiveSentinel]) {
      await fs.mkdir(path.join(dir, 'nested'), { recursive: true });
      await fs.writeFile(path.join(dir, 'nested', 'file'), 'x');
    }

    const result = await reapTerminating(root);
    expect(result.reaped.sort()).toEqual([archiveSentinel, taskSentinel].sort());
    expect(await gone(taskSentinel)).toBe(true);
    expect(await gone(archiveSentinel)).toBe(true);
    expect(await gone(liveTask)).toBe(false);
    expect(await gone(liveArchive)).toBe(false);

    // Idempotent: a second pass over the now-clean root reaps nothing.
    expect(await reapTerminating(root)).toEqual({ reaped: [], skipped: [] });
  });

  // Root ignores directory modes, so the read-only directory would not stop removal.
  it.skipIf(process.getuid?.() === 0)('gc reaps a sentinel holding a read-only directory and goes on to the next sentinel', async () => {
    const root = await makeTempDir('betty-reap-read-only-');
    await initRoot(root);
    const { tasks, archive } = rootPaths(root);
    const taskSentinel = path.join(tasks, 'task-old-abcd1234.terminating-1700000000000-deadbeef');
    const locked = path.join(taskSentinel, 'repos', 'repo-a', 'node_modules', 'pkg', 'locked');
    await fs.mkdir(locked, { recursive: true });
    await fs.writeFile(path.join(locked, 'index.js'), 'module.exports = 1;\n');
    await fs.chmod(locked, 0o555);
    const archiveSentinel = path.join(archive, 'old1234.terminating-1700000000000-cafef00d');
    await fs.mkdir(archiveSentinel, { recursive: true });
    await fs.writeFile(path.join(archiveSentinel, 'file'), 'x');
    try {
      const gc = await runCli(['--root', root, '--json', 'gc']);
      expect(gc.exitCode).toBe(0);
      expect((JSON.parse(gc.stdout) as { data: { reaped: string[] } }).data.reaped).toEqual([taskSentinel, archiveSentinel]);
      expect(await gone(taskSentinel)).toBe(true);
      expect(await gone(archiveSentinel)).toBe(true);
    } finally {
      await fs.chmod(locked, 0o755).catch(() => undefined);
    }
  });

  it('exposes gc and end --reclaim-sync through the CLI', async () => {
    const root = await makeTempDir('betty-reclaim-cli-');
    const sources = await makeTempDir('betty-reclaim-src-');
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);

    const syncTask = await startTask(root, 'cli-sync-end', ['repo-a'], {});
    const syncBase = path.basename(syncTask.taskRoot as string);

    // Dry-run keeps the task in place and, being read-only, writes no command log.
    const dry = await runCli(['--root', root, '--json', 'end', syncBase, '--dry-run']);
    expect(dry.exitCode).toBe(0);
    expect(JSON.parse(dry.stdout).data.dryRun).toBe(true);
    expect(await gone(syncTask.taskRoot as string)).toBe(false);
    expect(await fs.readdir(path.join(syncTask.taskRoot as string, 'context', 'runs'))).toEqual([]);

    const syncEnd = await runCli(['--root', root, '--json', 'end', syncBase, '--execute', '--reclaim-sync']);
    expect(syncEnd.exitCode).toBe(0);
    const syncPayload = JSON.parse(syncEnd.stdout) as {
      command: string;
      data: { archiveRoot: string; reclaim: { mode: string; sentinel: string } };
    };
    expect(syncPayload.command).toBe('end');
    expect(syncPayload.data.reclaim.mode).toBe('sync');
    expect(await gone(syncPayload.data.reclaim.sentinel)).toBe(true);
    // Regression guard: the CLI must not recreate the removed task root by writing
    // its command log back into it; the teardown log lands in the archive instead.
    expect(await gone(syncTask.taskRoot as string)).toBe(true);
    const archivedLogs = await fs.readdir(path.join(syncPayload.data.archiveRoot, 'context', 'runs'));
    expect(archivedLogs.filter((entry) => entry.startsWith('betty-end-'))).toHaveLength(1);
    expect(archivedLogs).toContain('index.jsonl');

    const bgTask = await startTask(root, 'cli-bg-end', ['repo-a'], {});
    const bgEnd = await runCli(['--root', root, '--json', 'end', path.basename(bgTask.taskRoot as string), '--execute']);
    expect(bgEnd.exitCode).toBe(0);
    const bgPayload = JSON.parse(bgEnd.stdout) as { data: { reclaim: { mode: string; sentinel: string } } };
    expect(bgPayload.data.reclaim.mode).toBe('background');
    await waitUntilGone(bgPayload.data.reclaim.sentinel);

    // A leftover sentinel is reclaimed by gc.
    const straggler = path.join(rootPaths(root).archive, 'straggler.terminating-1700000000000-feedface');
    await fs.mkdir(straggler, { recursive: true });
    const gc = await runCli(['--root', root, '--json', 'gc']);
    expect(gc.exitCode).toBe(0);
    const gcPayload = JSON.parse(gc.stdout) as { command: string; data: { reaped: string[] } };
    expect(gcPayload.command).toBe('gc');
    expect(gcPayload.data.reaped).toContain(straggler);
    expect(await gone(straggler)).toBe(true);
    expectGcSchemaValid(gcPayload.data);
  });
});

describe('gc --dry-run', () => {
  it('lists every sentinel gc would remove, says which staging still holds protected files, and removes nothing', async () => {
    const emptyRoot = await makeTempDir('betty-gc-preview-empty-');
    expect(await previewTerminating(emptyRoot)).toEqual({ dryRun: true, sentinels: [] });
    expect(await previewTerminating(emptyRoot, { deleteProtected: true })).toEqual({ dryRun: true, sentinels: [] });

    const root = await makeTempDir('betty-gc-preview-');
    const { tasks, archive } = rootPaths(root);
    const taskSentinel = path.join(tasks, 'task-old-abcd1234.terminating-1700000000000-deadbeef');
    const untracked = path.join(archive, 'aaaa1111.terminating-1700000000000-cafef00d');
    const drafts = path.join(archive, 'bbbb2222.terminating-1700000000001-cafef00d');
    const bare = path.join(archive, 'cccc3333.terminating-1700000000002-cafef00d');
    await tree(taskSentinel, { 'repos/repo-a/.env.local': 'SECRET=1\n' });
    await tree(untracked, { 'protected-untracked/repo-a/.env.local': 'SECRET=1\n', 'context/manifest.yaml': 'x' });
    await tree(drafts, { 'task-files/draft.md': 'draft\n' });
    await tree(bare, { 'context/manifest.yaml': 'x' });
    await tree(path.join(tasks, 'task-live-abcd1234'), { 'context/manifest.yaml': 'x' });
    await tree(path.join(archive, 'abcd1234'), { 'protected-untracked/repo-a/.env.local': 'SECRET=1\n' });

    const preview = await previewTerminating(root);
    expect(preview).toEqual({
      dryRun: true,
      sentinels: expect.arrayContaining([
        { path: taskSentinel, kind: 'task', holdsProtectedFiles: false, skipReason: null },
        { path: untracked, kind: 'archive-staging', holdsProtectedFiles: true, taskId: 'aaaa1111', taskLocked: false, skipReason: 'holds-protected-files' },
        { path: drafts, kind: 'archive-staging', holdsProtectedFiles: true, taskId: 'bbbb2222', taskLocked: false, skipReason: 'holds-protected-files' },
        { path: bare, kind: 'archive-staging', holdsProtectedFiles: false, taskId: 'cccc3333', taskLocked: false, skipReason: null }
      ])
    });
    expect(preview.sentinels).toHaveLength(4);
    expectGcSchemaValid(preview);
    for (const target of [taskSentinel, untracked, drafts, bare]) {
      expect(await gone(target)).toBe(false);
    }

    // gc removes the sentinels without a skipReason and skips the others, each in the order of the preview.
    const reaped = await reapTerminating(root);
    expect(reaped.reaped).toEqual(preview.sentinels.filter((sentinel) => sentinel.skipReason === null).map((sentinel) => sentinel.path));
    expect(reaped.skipped.map((entry) => entry.path)).toEqual(preview.sentinels.filter((sentinel) => sentinel.skipReason !== null).map((sentinel) => sentinel.path));
    // With --delete-protected, the preview and the run agree too.
    const withDelete = await previewTerminating(root, { deleteProtected: true });
    expect(withDelete.sentinels.map((sentinel) => sentinel.path).sort()).toEqual([untracked, drafts].sort());
    expect(withDelete.sentinels.every((sentinel) => sentinel.skipReason === null && sentinel.holdsProtectedFiles)).toBe(true);
    expect((await reapTerminating(root, { deleteProtected: true })).reaped).toEqual(withDelete.sentinels.map((sentinel) => sentinel.path));
    expect(await previewTerminating(root)).toEqual({ dryRun: true, sentinels: [] });
  });

  it('removes what an interrupted archive prune left, protected content and all, and keeps the staging of an end next to it', async () => {
    const { root } = await initRoot(await makeTempDir('betty-reclaim-pruned-'));
    const { archive } = rootPaths(root as string);
    const [pruned, staged] = [path.join(archive, 'a1.terminating-prune-1-2'), path.join(archive, 'b2.terminating-1-2')];
    for (const directory of [pruned, staged]) await tree(directory, { 'protected-untracked/web/.env.local': 'A=1\n', 'task-files/draft.md': 'x\n' });
    const preview = await previewTerminating(root as string);
    expectGcSchemaValid(preview);
    expect(preview.sentinels).toEqual([
      { path: pruned, kind: 'pruned-archive', holdsProtectedFiles: false, skipReason: null },
      { path: staged, kind: 'archive-staging', holdsProtectedFiles: true, taskId: 'b2', taskLocked: false, skipReason: 'holds-protected-files' }
    ]);
    const result = await reapTerminating(root as string);
    expectGcSchemaValid(result);
    expect(result).toMatchObject({ reaped: [pruned], skipped: [{ path: staged, reason: 'holds-protected-files' }] });
    expect(await fs.readdir(archive)).toEqual([path.basename(staged)]);
  });

  it('holdsProtectedFiles counts either directory, also when it is empty', async () => {
    const dir = await makeTempDir('betty-gc-holds-');
    expect(await holdsProtectedFiles(dir)).toBe(false);
    await fs.mkdir(path.join(dir, 'task-files'));
    expect(await holdsProtectedFiles(dir)).toBe(true);
    await fs.rmdir(path.join(dir, 'task-files'));
    await fs.mkdir(path.join(dir, 'protected-untracked'));
    expect(await holdsProtectedFiles(dir)).toBe(true);
    // A staging path that is not a directory (ENOTDIR) holds nothing.
    const file = path.join(dir, 'not-a-directory');
    await fs.writeFile(file, '');
    expect(await holdsProtectedFiles(file)).toBe(false);
  });

  it('marks the staging of a task whose workspace lock a live process holds, and only that one', async () => {
    const root = await makeTempDir('betty-gc-preview-locked-');
    const sources = await makeTempDir('betty-reclaim-src-');
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const live = await startTask(root, 'gc-live-end', ['repo-a'], {});
    const liveRoot = live.taskRoot as string;
    const liveId = (await readManifest(liveRoot)).task.id;
    const archive = rootPaths(root).archive;
    const inFlight = path.join(archive, `${liveId}.terminating-1700000000000-cafef00d`);
    const deadOwner = path.join(archive, 'dddd4444.terminating-1700000000000-cafef00d');
    const runLock = path.join(archive, 'eeee5555.terminating-1700000000000-cafef00d');
    await tree(inFlight, { 'protected-untracked/repo-a/.env.local': 'SECRET=1\n' });
    await tree(deadOwner, { 'protected-untracked/repo-a/.env.local': 'SECRET=1\n' });
    await tree(runLock, { 'task-files/draft.md': 'draft\n' });
    // A dead owner's workspace lock and a live process's run lock do not mark their staging.
    const locks = path.join(hookStore(root), 'workspace-locks');
    await fs.mkdir(locks, { recursive: true });
    const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
    await fs.writeFile(path.join(locks, 'dead.json'), JSON.stringify({ id: 'dead', taskId: 'dddd4444', runId: null, pid: deadPid, createdAt: new Date().toISOString() }));
    await fs.writeFile(path.join(locks, 'run.json'), JSON.stringify({ id: 'run', taskId: 'eeee5555', runId: 'r', pid: process.pid, createdAt: new Date().toISOString() }));

    // The lock an end --execute of the task holds while it stages.
    const release = await acquireHookWorkspaceLock(root, liveId, liveRoot);
    try {
      const preview = await previewTerminating(root);
      expect(preview.sentinels).toHaveLength(3);
      expect(preview.sentinels).toEqual(expect.arrayContaining([
        { path: deadOwner, kind: 'archive-staging', holdsProtectedFiles: true, taskId: 'dddd4444', taskLocked: false, skipReason: 'holds-protected-files' },
        { path: runLock, kind: 'archive-staging', holdsProtectedFiles: true, taskId: 'eeee5555', taskLocked: false, skipReason: 'holds-protected-files' },
        { path: inFlight, kind: 'archive-staging', holdsProtectedFiles: true, taskId: liveId, taskLocked: true, skipReason: 'task-locked' }
      ]));
      expectGcSchemaValid(preview);
    } finally {
      await release();
    }
    expect((await previewTerminating(root)).sentinels.find((sentinel) => sentinel.path === inFlight)).toMatchObject({ taskLocked: false });
  });

  it('gc --dry-run --json names the staging that end --dry-run reports as stranded, gc skips it and gc --delete-protected removes it', async () => {
    const root = await makeTempDir('betty-gc-preview-cli-');
    const sources = await makeTempDir('betty-reclaim-src-');
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'gc-preview-cli', ['repo-a'], {});
    const taskRoot = started.taskRoot as string;
    const taskId = (await readManifest(taskRoot)).task.id;
    const stranded = path.join(rootPaths(root).archive, `${taskId}.terminating-1700000000000-deadbeef`);
    const other = path.join(rootPaths(root).archive, `${taskId}.terminating-1700000000001-deadbeef`);
    await tree(stranded, { 'protected-untracked/repo-a/.env.local': 'SECRET=1\n' });
    await tree(other, { 'context/manifest.yaml': 'x' });

    const end = await runCli(['--root', root, '--json', 'end', path.basename(taskRoot), '--dry-run']);
    expect(JSON.parse(end.stdout).data.executeBlockers).toEqual([{ reason: 'stranded-staging', staging: [stranded] }]);
    const dry = await runCli(['--root', root, '--json', 'gc', '--dry-run']);
    expect(dry.exitCode).toBe(0);
    const payload = JSON.parse(dry.stdout) as { command: string; data: { dryRun: true; sentinels: Array<{ path: string; holdsProtectedFiles: boolean }> } };
    expect(payload.command).toBe('gc');
    expect(payload.data.sentinels.filter((sentinel) => sentinel.holdsProtectedFiles).map((sentinel) => sentinel.path)).toEqual([stranded]);
    expect(payload.data.sentinels.map((sentinel) => sentinel.path).sort()).toEqual([stranded, other]);
    expectGcSchemaValid(payload.data);
    expect(await gone(stranded)).toBe(false);
    expect(await gone(other)).toBe(false);

    const gc = await runCli(['--root', root, '--json', 'gc']);
    expect(JSON.parse(gc.stdout).data).toMatchObject({
      reaped: [other],
      skipped: [{ path: stranded, kind: 'archive-staging', reason: 'holds-protected-files', taskId }]
    });
    expect(await gone(stranded)).toBe(false);
    const forced = await runCli(['--root', root, '--json', 'gc', '--delete-protected']);
    expect(JSON.parse(forced.stdout).data).toEqual({ reaped: [stranded], skipped: [] });
    expect(await gone(stranded)).toBe(true);
  });
});

describe('gc keeps the staging directories that hold protected files', () => {
  const holdsHint = 'gc left the staging directories that hold protected files: they may be the only copy of files that an interrupted end --execute moved out of its task. `betty gc --dry-run --json` lists them with holdsProtectedFiles true. For each, copy anything under protected-untracked/<repo>/ that is missing from that task\'s repos back to its path and anything under task-files/ that is missing from the task root back beside it, or confirm that it is not needed, then run `betty gc --delete-protected --json`.';
  const lockedHint = 'A directory skipped as task-locked belongs to a task whose workspace lock a live process holds, such as an end --execute that is still running: it is left until that process has finished, and `betty gc --dry-run --json` then shows what is left.';

  it('plain gc skips them and those of a locked task, gc --delete-protected removes them but not those of a locked task, each run idempotent', async () => {
    const root = await makeTempDir('betty-gc-skip-');
    const sources = await makeTempDir('betty-reclaim-src-');
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const live = await startTask(root, 'gc-skip-live', ['repo-a'], {});
    const liveRoot = live.taskRoot as string;
    const liveId = (await readManifest(liveRoot)).task.id;
    const { tasks, archive } = rootPaths(root);
    const taskSentinel = path.join(tasks, 'task-old-abcd1234.terminating-1700000000000-deadbeef');
    const empty = path.join(archive, 'aaaa1111.terminating-1700000000000-cafef00d');
    const untracked = path.join(archive, 'bbbb2222.terminating-1700000000000-cafef00d');
    const drafts = path.join(archive, 'cccc3333.terminating-1700000000000-cafef00d');
    const lockedWithFiles = path.join(archive, `${liveId}.terminating-1700000000000-cafef00d`);
    const lockedEmpty = path.join(archive, `${liveId}.terminating-1700000000001-cafef00d`);
    await tree(taskSentinel, { 'repos/repo-a/.env.local': 'SECRET=1\n' });
    await fs.mkdir(empty, { recursive: true });
    await tree(untracked, { 'protected-untracked/repo-a/.env.local': 'SECRET=1\n', 'context/manifest.yaml': 'x' });
    await tree(drafts, { 'task-files/draft.md': 'draft\n' });
    await tree(lockedWithFiles, { 'protected-untracked/repo-a/.env.local': 'SECRET=1\n' });
    await tree(lockedEmpty, { 'context/manifest.yaml': 'x' });
    const sortByPath = <T extends { path: string }>(entries: T[]): T[] => [...entries].sort((a, b) => a.path.localeCompare(b.path));
    const gcData = async (...flags: string[]) => {
      const result = await runCli(['--root', root, '--json', 'gc', ...flags]);
      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout) as { command: string; data: { reaped: string[]; skipped: Array<{ path: string }>; hint?: string } };
      expect(payload.command).toBe('gc');
      expectGcSchemaValid(payload.data);
      return { ...payload.data, skipped: sortByPath(payload.data.skipped) };
    };
    const lockedSkips = sortByPath([
      { path: lockedWithFiles, kind: 'archive-staging', reason: 'task-locked', taskId: liveId },
      { path: lockedEmpty, kind: 'archive-staging', reason: 'task-locked', taskId: liveId }
    ]);

    // The lock an end --execute of the task holds while it stages, taken by this live process.
    const release = await acquireHookWorkspaceLock(root, liveId, liveRoot);
    try {
      // The dry run says what each run would skip, with the same classification.
      const dry = await runCli(['--root', root, '--json', 'gc', '--dry-run']);
      const sentinels = (JSON.parse(dry.stdout).data.sentinels as Array<{ path: string; skipReason: string | null }>).map((entry) => [entry.path, entry.skipReason]);
      expect(sentinels.sort()).toEqual([
        [taskSentinel, null], [empty, null], [untracked, 'holds-protected-files'], [drafts, 'holds-protected-files'],
        [lockedWithFiles, 'task-locked'], [lockedEmpty, 'task-locked']
      ].sort());
      const dryDelete = await runCli(['--root', root, '--json', 'gc', '--dry-run', '--delete-protected']);
      expect(dryDelete.exitCode).toBe(0);
      const dryDeleteData = JSON.parse(dryDelete.stdout).data;
      expectGcSchemaValid(dryDeleteData);
      expect(dryDeleteData.dryRun).toBe(true);
      expect((dryDeleteData.sentinels as Array<{ path: string; skipReason: string | null }>).map((entry) => [entry.path, entry.skipReason]).sort()).toEqual([
        [taskSentinel, null], [empty, null], [untracked, null], [drafts, null], [lockedWithFiles, 'task-locked'], [lockedEmpty, 'task-locked']
      ].sort());
      for (const target of [taskSentinel, empty, untracked, drafts, lockedWithFiles, lockedEmpty]) {
        expect(await gone(target)).toBe(false);
      }

      const plain = await gcData();
      expect(plain.reaped).toEqual([taskSentinel, empty]);
      expect(plain.skipped).toEqual(sortByPath([
        { path: untracked, kind: 'archive-staging', reason: 'holds-protected-files', taskId: 'bbbb2222' },
        { path: drafts, kind: 'archive-staging', reason: 'holds-protected-files', taskId: 'cccc3333' },
        ...lockedSkips
      ]));
      expect(plain.hint).toBe(`${holdsHint} ${lockedHint}`);
      expect(await readdirSorted(archive)).toEqual([untracked, drafts, lockedWithFiles, lockedEmpty].map((dir) => path.basename(dir)).sort());
      expect(await fs.readFile(path.join(untracked, 'protected-untracked', 'repo-a', '.env.local'), 'utf8')).toBe('SECRET=1\n');
      const plainAgain = await gcData();
      expect(plainAgain).toEqual({ ...plain, reaped: [] });

      const forced = await gcData('--delete-protected');
      expect(forced.reaped.sort()).toEqual([untracked, drafts].sort());
      expect(forced.skipped).toEqual(lockedSkips);
      expect(forced.hint).toBe(lockedHint);
      expect(await gone(untracked)).toBe(true);
      expect(await gone(drafts)).toBe(true);
      expect(await gone(lockedWithFiles)).toBe(false);
      expect(await gone(lockedEmpty)).toBe(false);
      expect(await gcData('--delete-protected')).toEqual({ ...forced, reaped: [] });
    } finally {
      await release();
    }

    // Once the lock is released, the empty staging goes with a plain gc and the one with protected files is kept.
    const unlocked = await gcData();
    expect(unlocked.reaped).toEqual([lockedEmpty]);
    expect(unlocked.skipped).toEqual([{ path: lockedWithFiles, kind: 'archive-staging', reason: 'holds-protected-files', taskId: liveId }]);
    expect(unlocked.hint).toBe(holdsHint);
    // Every command the hint prints runs as printed: the dry run lists the directory, --delete-protected removes it.
    const printed = [...unlocked.hint!.matchAll(/`betty ([^`]+)`/g)].map((match) => match[1].split(' '));
    expect(printed).toEqual([['gc', '--dry-run', '--json'], ['gc', '--delete-protected', '--json']]);
    const listed = await runCli(['--root', root, ...printed[0]!]);
    expect(JSON.parse(listed.stdout).data.sentinels).toEqual([expect.objectContaining({ path: lockedWithFiles, holdsProtectedFiles: true, skipReason: 'holds-protected-files' })]);
    const removed = await runCli(['--root', root, ...printed[1]!]);
    expect(JSON.parse(removed.stdout).data).toEqual({ reaped: [lockedWithFiles], skipped: [] });
    // Nothing left: no hint at all.
    expect(await gcData()).toEqual({ reaped: [], skipped: [] });
    expect(await gone(liveRoot)).toBe(false);
  }, externalTimeout(60_000));
});

describe('gc and the locks that do not belong to a running end --execute', () => {
  it('a dead owner or a run lock does not make a staging task-locked: gc still keeps what holds protected files and removes the rest, --delete-protected removes both', async () => {
    const root = await makeTempDir('betty-gc-stale-locks-');
    const archive = rootPaths(root).archive;
    const deadWithFiles = path.join(archive, 'dddd4444.terminating-1700000000000-cafef00d');
    const deadEmpty = path.join(archive, 'dddd4444.terminating-1700000000001-cafef00d');
    const runLockWithFiles = path.join(archive, 'eeee5555.terminating-1700000000000-cafef00d');
    const runLockEmpty = path.join(archive, 'eeee5555.terminating-1700000000001-cafef00d');
    await tree(deadWithFiles, { 'task-files/draft.md': 'draft\n' });
    await tree(deadEmpty, { 'context/manifest.yaml': 'x' });
    await tree(runLockWithFiles, { 'protected-untracked/repo-a/.env.local': 'SECRET=1\n' });
    await tree(runLockEmpty, { 'context/manifest.yaml': 'x' });
    // The owner of the workspace lock of dddd4444 died in the middle of its end --execute; a live process holds only a
    // run lock of eeee5555, which is not the lock of an end --execute.
    const locks = path.join(hookStore(root), 'workspace-locks');
    await fs.mkdir(locks, { recursive: true });
    const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
    await fs.writeFile(path.join(locks, 'dead.json'), JSON.stringify({ id: 'dead', taskId: 'dddd4444', runId: null, pid: deadPid, createdAt: new Date().toISOString() }));
    await fs.writeFile(path.join(locks, 'run.json'), JSON.stringify({ id: 'run', taskId: 'eeee5555', runId: 'r', pid: process.pid, createdAt: new Date().toISOString() }));

    const plain = await reapTerminating(root);
    expectGcSchemaValid(plain);
    expect(plain.reaped.sort()).toEqual([deadEmpty, runLockEmpty].sort());
    expect(plain.skipped.map((entry) => [entry.path, entry.reason]).sort()).toEqual([[deadWithFiles, 'holds-protected-files'], [runLockWithFiles, 'holds-protected-files']].sort());
    expect(await gone(deadWithFiles)).toBe(false);
    expect(await gone(runLockWithFiles)).toBe(false);
    // The locks stay as they were: gc takes none and releases none.
    expect((await fs.readdir(locks)).sort()).toEqual(['dead.json', 'run.json']);

    const forced = await reapTerminating(root, { deleteProtected: true });
    expectGcSchemaValid(forced);
    expect(forced.reaped.sort()).toEqual([deadWithFiles, runLockWithFiles].sort());
    expect(forced.skipped).toEqual([]);
    expect('hint' in forced).toBe(false);
  });
});

describe('gc and a staging directory it cannot look into', () => {
  // holdsProtectedFiles fails closed: a staging directory without search permission (EACCES) counts as holding
  // protected files, so plain gc leaves it (and end refuses on it), and only --delete-protected removes it.
  // Root ignores modes, so the test is skipped there.
  (process.getuid?.() === 0 ? it.skip : it)('skips a staging directory that holds protected files but cannot be searched', async () => {
    const root = await makeTempDir('betty-gc-unsearchable-');
    const staging = path.join(rootPaths(root).archive, 'ffff6666.terminating-1700000000000-cafef00d');
    await tree(staging, { 'protected-untracked/repo-a/.env.local': 'SECRET=1\n' });
    await fs.chmod(staging, 0o600);
    try {
      expect(await holdsProtectedFiles(staging)).toBe(true);
      expect(await stagingWithProtectedFiles(rootPaths(root).archive, 'ffff6666')).toEqual([staging]);
      expect((await previewTerminating(root)).sentinels).toEqual([
        { path: staging, kind: 'archive-staging', holdsProtectedFiles: true, taskId: 'ffff6666', taskLocked: false, skipReason: 'holds-protected-files' }
      ]);
      const result = await reapTerminating(root);
      expectGcSchemaValid(result);
      expect(result.reaped).toEqual([]);
      expect(result.skipped).toEqual([{ path: staging, kind: 'archive-staging', reason: 'holds-protected-files', taskId: 'ffff6666' }]);
      expect(await readdirSorted(rootPaths(root).archive)).toEqual([path.basename(staging)]);
    } finally {
      await fs.chmod(staging, 0o755).catch(() => undefined);
    }
    await fs.chmod(staging, 0o600);
    const forced = await reapTerminating(root, { deleteProtected: true });
    expect(forced.reaped).toEqual([staging]);
    expect(forced.skipped).toEqual([]);
    expect(await readdirSorted(rootPaths(root).archive)).toEqual([]);
  });
});

async function readdirSorted(dir: string): Promise<string[]> {
  return (await fs.readdir(dir)).sort();
}
