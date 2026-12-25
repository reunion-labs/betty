import { Ajv2020 } from 'ajv/dist/2020.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cacheGc, ensureMirror, mirrorPath } from './cache.js';
import { acquireDirLock, exists } from './fsutil.js';
import { rootPaths } from './paths.js';
import { acquirePoolLock, poolPaths } from './pool-store.js';
import { git } from './shell.js';
import { jsonSchemaDirectory, makeSourceRepo, makeTestRoot, runCli, writeExecutable } from './testing/index.js';
import type { ResolvedRepoSource } from './types.js';

const validateResult = new Ajv2020({ allErrors: true, strict: false }).compile(
  JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), 'cache-gc-result.schema.json'), 'utf8'))
);

function expectSchemaValid(data: unknown): void {
  if (!validateResult(data)) {
    throw new Error(`cache-gc-result.schema.json rejected ${JSON.stringify(data)}: ${JSON.stringify(validateResult.errors, null, 2)}`);
  }
}

const originalPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = originalPath;
  delete process.env.FAKE_GIT_VERSION;
  delete process.env.FILL_ARRIVES;
  delete process.env.MAINTENANCE_ARRIVES;
});

const DRY_RUN_MESSAGE = 'Phase 1 cache gc is conservative and does not prune Git objects.';

// The git this test would otherwise run: a proxy that shadows `git` on PATH delegates to it, never to a fixed path.
function realGit(): string {
  return execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8', env: { ...process.env, PATH: originalPath } }).trim();
}

// A `git` first on PATH that answers `git version` with FAKE_GIT_VERSION when it is set, writes FILL_ARRIVES (a pool
// fill that starts while maintenance runs) when it is set and Git runs maintenance, and creates MAINTENANCE_ARRIVES (the
// objects/maintenance.lock of another git maintenance that starts just before this one takes it) likewise: Git runs
// and finds the lock taken, and the proxy removes the lock afterwards, so a second run would maintain the mirror.
async function installGitProxy(dir: string): Promise<void> {
  await writeExecutable(dir, 'git', `set -euo pipefail
if [ -n "\${FAKE_GIT_VERSION:-}" ] && [ "\${1:-}" = "version" ]; then echo "$FAKE_GIT_VERSION"; exit 0; fi
if [ -n "\${FILL_ARRIVES:-}" ] && [[ " $* " == *" maintenance "* ]]; then mkdir -p "$(dirname "$FILL_ARRIVES")"; echo '{}' > "$FILL_ARRIVES"; fi
if [ -n "\${MAINTENANCE_ARRIVES:-}" ] && [[ " $* " == *" maintenance "* ]]; then
  : > "$MAINTENANCE_ARRIVES"
  status=0
  ${realGit()} "$@" || status=$?
  rm -f "$MAINTENANCE_ARRIVES"
  exit "$status"
fi
exec ${realGit()} "$@"
`);
  process.env.PATH = `${dir}${path.delimiter}${originalPath}`;
}

function localSource(source: string): ResolvedRepoSource {
  return { canonical: source, value: source, type: 'local_path', preference: 'local-first', git_url: null, local_path: source };
}

function commitFiles(repo: string, round: number, files: number): void {
  for (let file = 0; file < files; file += 1) {
    execFileSync('bash', ['-c', `printf '%s\\n' "round ${round} file ${file} $RANDOM$RANDOM" > f${file}.txt`], { cwd: repo });
  }
  git(['add', '-A'], repo);
  git(['commit', '-q', '-m', `round ${round}`], repo);
}

// A mirror with loose objects (one of them unreachable) and several packs: fetches of at least 100 objects
// (transfer.unpackLimit) are kept as packs.
async function mirrorWithLooseObjectsAndPacks(): Promise<{ root: string; source: string; mirror: string; unreachable: string }> {
  const { root, sources } = await makeTestRoot();
  const source = await makeSourceRepo(sources, 'repo-a');
  await ensureMirror(root, 'repo-a', localSource(source), 0);
  const mirror = mirrorPath(root, 'repo-a');
  for (let round = 0; round < 3; round += 1) {
    commitFiles(source, round, 120);
    git(['-C', mirror, 'fetch', '--quiet', source, '+refs/heads/*:refs/heads/*']);
  }
  commitFiles(source, 3, 5);
  git(['-C', mirror, 'fetch', '--quiet', source, '+refs/heads/*:refs/heads/*']);
  const unreachable = execFileSync(realGit(), ['--git-dir', mirror, 'hash-object', '-w', '--stdin'], { input: 'unreachable blob\n', encoding: 'utf8' }).trim();
  return { root, source, mirror, unreachable };
}

// A mirror without a pack file: `git clone --mirror` of a local source copies its loose objects as they are, and a
// fetch of fewer than 100 objects (transfer.unpackLimit) leaves them loose too.
async function mirrorWithoutPack(): Promise<{ root: string; mirror: string }> {
  const { root, sources } = await makeTestRoot();
  const source = await makeSourceRepo(sources, 'repo-a');
  await ensureMirror(root, 'repo-a', localSource(source), 0);
  const mirror = mirrorPath(root, 'repo-a');
  commitFiles(source, 0, 3);
  git(['-C', mirror, 'fetch', '--quiet', source, '+refs/heads/*:refs/heads/*']);
  const counted = git(['--git-dir', mirror, 'count-objects', '-v']).stdout;
  expect(counted).toMatch(/^count: [1-9]\d*$/m);
  expect(counted).toMatch(/^packs: 0$/m);
  return { root, mirror };
}

function config(mirror: string, key: string): string {
  return git(['--git-dir', mirror, 'config', '--get', key]).stdout.trim();
}

describe('cache gc', () => {
  it('reports the loose objects and packs of each mirror and changes nothing without --execute', async () => {
    const { root, mirror } = await mirrorWithLooseObjectsAndPacks();
    const before = git(['--git-dir', mirror, 'count-objects', '-v']).stdout;

    const result = await runCli(['--json', 'cache', 'gc'], { root });
    expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout).data;
    expectSchemaValid(data);
    expect(data).toMatchObject({
      destructivePrune: false,
      dryRun: true,
      maintenance: { tasks: ['loose-objects', 'incremental-repack'], runs: 2, supported: true, gitVersion: expect.stringMatching(/^\d+\.\d+/) },
      // The message of cache gc without --execute is the one it always had; what --execute would do is in the hint.
      message: DRY_RUN_MESSAGE,
      hint: '`chora cache gc --execute --json` packs the loose objects and repacks the small packs of each mirror listed, under its mirror lock; it never prunes a Git object.'
    });
    expect(data.mirrors).toHaveLength(1);
    expect(data.mirrors[0]).toMatchObject({ repo: 'repo-a', mirror, activeTasks: [], lastFetch: expect.any(Object), bytes: expect.any(Number) });
    const objects = data.mirrors[0].objects;
    expect(objects.looseObjects).toBeGreaterThan(5);
    expect(objects.looseBytes).toBeGreaterThan(0);
    expect(objects.packs).toBeGreaterThanOrEqual(3);
    expect(objects.packedObjects).toBeGreaterThan(300);
    expect(objects.multiPackIndex).toBe(false);
    expect(data.mirrors[0].maintenance).toBeUndefined();
    expect(git(['--git-dir', mirror, 'count-objects', '-v']).stdout).toBe(before);
  });

  it('--execute packs every loose object and repacks under the mirror lock without dropping any object or changing the mirror config', async () => {
    const { root, mirror, unreachable } = await mirrorWithLooseObjectsAndPacks();
    const objectsBefore = git(['--git-dir', mirror, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)']).stdout.split('\n').filter(Boolean).sort();
    expect(objectsBefore).toContain(unreachable);

    const result = await runCli(['--json', 'cache', 'gc', 'repo-a', 'repo-a', '--execute'], { root });
    expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout).data;
    expectSchemaValid(data);
    expect(data).toMatchObject({
      destructivePrune: false,
      dryRun: false,
      message: 'Maintained 1 of 1 mirror without pruning any Git object (0 skipped, 0 failed); mirrors[].maintenance has the outcome of each.',
      hint: null
    });
    expect(data.mirrors).toHaveLength(1);
    const [entry] = data.mirrors;
    expect(entry.objects.looseObjects).toBeGreaterThan(5);
    expect(entry.maintenance).toMatchObject({ status: 'done', after: { looseObjects: 0, prunePackable: 0, multiPackIndex: true } });
    expect(entry.maintenance.after.packedObjects).toBeGreaterThanOrEqual(entry.objects.packedObjects + entry.objects.looseObjects);

    // Every object is still there, the unreachable one included, and the mirror is whole.
    const objectsAfter = git(['--git-dir', mirror, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)']).stdout.split('\n').filter(Boolean).sort();
    expect(objectsAfter).toEqual(objectsBefore);
    expect(git(['--git-dir', mirror, 'cat-file', '-t', unreachable]).stdout.trim()).toBe('blob');
    expect(git(['--git-dir', mirror, 'fsck', '--no-dangling'], undefined, true).status).toBe(0);
    expect([config(mirror, 'gc.auto'), config(mirror, 'maintenance.auto'), config(mirror, 'gc.pruneExpire')]).toEqual(['0', 'false', 'never']);
    // The locks are released, and a repo without a pool directory gets none.
    expect(await exists(path.join(rootPaths(root).locks, 'repo-a.lock'))).toBe(false);
    expect(await exists(poolPaths(root, 'repo-a').dir)).toBe(false);
  });

  it('skips a mirror whose lock another command holds, or whose pool is being filled, and keeps a pool directory a fill made meanwhile', async () => {
    const { root, mirror } = await mirrorWithLooseObjectsAndPacks();
    const lock = await acquireDirLock(path.join(rootPaths(root).locks, 'repo-a.lock'), { timeoutMs: 0, pollMs: 10, timeoutError: () => new Error('held') });
    const locked = await cacheGc(root, { execute: true });
    expect((locked.mirrors as Array<Record<string, unknown>>)[0]!.maintenance).toEqual({
      status: 'skipped',
      reason: 'mirror-locked',
      owner: { pid: process.pid, at: expect.any(String) }
    });
    expect(locked).toMatchObject({
      message: 'Maintained 0 of 1 mirror without pruning any Git object (1 skipped, 0 failed); mirrors[].maintenance has the outcome of each.',
      hint: 'Another command holds the lock of a mirror-locked mirror: wait for it to end. Then run `chora cache gc repo-a --execute --json`.'
    });
    expectSchemaValid(locked);
    await lock();

    const pool = poolPaths(root, 'repo-a');
    const fill = (await acquirePoolLock(pool))!;
    const filling = await cacheGc(root, { execute: true, repos: ['repo-a'] });
    expect((filling.mirrors as Array<Record<string, unknown>>)[0]!.maintenance).toEqual({ status: 'skipped', reason: 'fill-running' });
    expect(filling.hint).toBe('A pool fill runs for a fill-running mirror: wait for it to end. Then run `chora cache gc repo-a --execute --json`.');
    expectSchemaValid(filling);
    await fill.release();
    // The skip released the mirror lock and left the pool directory that was there.
    expect(await exists(path.join(rootPaths(root).locks, 'repo-a.lock'))).toBe(false);
    expect(await exists(pool.dir)).toBe(true);
    await fs.rm(pool.dir, { recursive: true });
    expect(git(['--git-dir', mirror, 'count-objects', '-v']).stdout).toMatch(/^count: [1-9]/m);

    // A fill that starts while maintenance runs keeps the directory it made.
    await installGitProxy(path.join(root, 'proxy-bin'));
    process.env.FILL_ARRIVES = pool.state;
    const raced = await cacheGc(root, { execute: true });
    expect((raced.mirrors as Array<Record<string, unknown>>)[0]!.maintenance).toMatchObject({ status: 'done' });
    expect(await exists(pool.state)).toBe(true);
    expect(await exists(pool.lock)).toBe(false);
  });

  it('--execute reclaims a mirror lock and a fill lock whose owners have exited, maintains the mirror and keeps the pool directory', async () => {
    const { root } = await mirrorWithLooseObjectsAndPacks();
    const deadPid = spawnSync(process.execPath, ['-e', '0']).pid!;
    const lockDir = path.join(rootPaths(root).locks, 'repo-a.lock');
    await fs.mkdir(lockDir, { recursive: true });
    await fs.writeFile(path.join(lockDir, 'owner'), `${deadPid}\n${new Date().toISOString()}\n`);
    const pool = poolPaths(root, 'repo-a');
    await fs.mkdir(pool.dir, { recursive: true });
    await fs.writeFile(pool.lock, JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), nonce: 'deadbeefdeadbeef' }));

    const result = await runCli(['--json', 'cache', 'gc', 'repo-a', '--execute'], { root });
    expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout).data;
    expectSchemaValid(data);
    expect(data.mirrors[0].maintenance).toMatchObject({ status: 'done', after: { looseObjects: 0, multiPackIndex: true } });
    expect(await exists(lockDir)).toBe(false);
    expect(await exists(pool.lock)).toBe(false);
    expect(await exists(pool.dir)).toBe(true);
  });

  it('a usage error of cache gc or gc comes out as the JSON error envelope', async () => {
    const { root } = await makeTestRoot();
    for (const [argv, command] of [[['cache', 'gc', '--exec'], 'cache gc'], [['gc', '--dryrun'], 'gc']] as const) {
      const result = await runCli(['--json', ...argv], { root });
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr)).toMatchObject({
        ok: false,
        command,
        error: { code: 'VALIDATION_ERROR', hint: `Run \`chora ${command} --help\` for usage.`, details: { commanderCode: 'commander.unknownOption' } }
      });
    }
  });

  // `git maintenance run` exits 0 and does nothing while objects/maintenance.lock exists: another git maintenance runs on
  // the mirror (the orphaned child of a cache gc --execute that was killed, say), or one killed with SIGKILL left it.
  it('skips a mirror whose objects/maintenance.lock another git maintenance holds or left, instead of reporting it done', async () => {
    const { root, mirror } = await mirrorWithLooseObjectsAndPacks();
    const lock = path.join(mirror, 'objects', 'maintenance.lock');
    await fs.writeFile(lock, '');
    const before = git(['--git-dir', mirror, 'count-objects', '-v']).stdout;

    const result = await runCli(['--json', 'cache', 'gc', '--execute'], { root });
    expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout).data;
    expectSchemaValid(data);
    expect(data.mirrors[0].maintenance).toEqual({ status: 'skipped', reason: 'maintenance-running', lock });
    expect(data).toMatchObject({
      message: 'Maintained 0 of 1 mirror without pruning any Git object (1 skipped, 0 failed); mirrors[].maintenance has the outcome of each.',
      hint: 'A maintenance-running mirror has the Git lock file its maintenance.lock names: another git maintenance holds it, or one that was killed left it; once no git maintenance process runs on that mirror, remove the file. Then run `chora cache gc repo-a --execute --json`.'
    });
    // Nothing ran: the objects are as they were, and the lock, which is not ours, stays.
    expect(git(['--git-dir', mirror, 'count-objects', '-v']).stdout).toBe(before);
    expect(await exists(lock)).toBe(true);
    expect(await exists(path.join(rootPaths(root).locks, 'repo-a.lock'))).toBe(false);

    // Once the lock is gone the mirror is maintained.
    await fs.rm(lock);
    const again = await cacheGc(root, { execute: true, repos: ['repo-a'] });
    expect((again.mirrors as Array<Record<string, unknown>>)[0]!.maintenance).toMatchObject({ status: 'done', after: { looseObjects: 0, multiPackIndex: true } });
  });

  it('skips a mirror when another git maintenance takes its objects/maintenance.lock just before Git runs', async () => {
    const { root, mirror } = await mirrorWithLooseObjectsAndPacks();
    const lock = path.join(mirror, 'objects', 'maintenance.lock');
    const before = git(['--git-dir', mirror, 'count-objects', '-v']).stdout;
    await installGitProxy(path.join(root, 'proxy-bin'));
    process.env.MAINTENANCE_ARRIVES = lock;

    const result = await cacheGc(root, { execute: true });
    expect((result.mirrors as Array<Record<string, unknown>>)[0]!.maintenance).toEqual({ status: 'skipped', reason: 'maintenance-running', lock });
    expectSchemaValid(result);
    expect(git(['--git-dir', mirror, 'count-objects', '-v']).stdout).toBe(before);
  });

  it('runs incremental-repack on a mirror whose config turns the multi-pack-index off, which Git would skip with exit 0', async () => {
    const { root, mirror } = await mirrorWithLooseObjectsAndPacks();
    git(['--git-dir', mirror, 'config', 'core.multiPackIndex', 'false']);

    const result = await cacheGc(root, { execute: true });
    expect((result.mirrors as Array<Record<string, unknown>>)[0]!.maintenance).toMatchObject({ status: 'done', after: { looseObjects: 0, multiPackIndex: true } });
    expect(config(mirror, 'core.multiPackIndex')).toBe('false');
  });

  it('--execute maintains a mirror that has loose objects and no pack file', async () => {
    const { root, mirror } = await mirrorWithoutPack();
    const objectsBefore = git(['--git-dir', mirror, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)']).stdout.split('\n').filter(Boolean).sort();

    const result = await runCli(['--json', 'cache', 'gc', '--execute'], { root });
    expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout).data;
    expectSchemaValid(data);
    expect(data.message).toBe('Maintained 1 of 1 mirror without pruning any Git object (0 skipped, 0 failed); mirrors[].maintenance has the outcome of each.');
    const [entry] = data.mirrors;
    expect(entry.objects).toMatchObject({ packs: 0, packedObjects: 0, looseObjects: objectsBefore.length });
    expect(entry.maintenance).toMatchObject({ status: 'done', after: { looseObjects: 0, prunePackable: 0, packedObjects: objectsBefore.length, multiPackIndex: true } });
    expect(entry.maintenance.after.packs).toBeGreaterThanOrEqual(1);
    // Every object is still there and the mirror is whole; a second run has nothing left to do and succeeds too.
    expect(git(['--git-dir', mirror, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)']).stdout.split('\n').filter(Boolean).sort()).toEqual(objectsBefore);
    expect(git(['--git-dir', mirror, 'fsck', '--no-dangling'], undefined, true).status).toBe(0);
    const again = await cacheGc(root, { execute: true });
    expect((again.mirrors as Array<Record<string, unknown>>)[0]!.maintenance).toMatchObject({ status: 'done', after: { looseObjects: 0, packedObjects: objectsBefore.length } });
  });

  it('--execute reports a mirror without any object as done', async () => {
    const { root } = await makeTestRoot();
    await fs.mkdir(rootPaths(root).mirrors, { recursive: true });
    const mirror = path.join(rootPaths(root).mirrors, 'empty.git');
    git(['init', '-q', '--bare', mirror]);

    const result = await runCli(['--json', 'cache', 'gc', '--execute'], { root });
    expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout).data;
    expectSchemaValid(data);
    expect(data.mirrors).toHaveLength(1);
    expect(data.mirrors[0].maintenance).toEqual({
      status: 'done',
      after: { looseObjects: 0, looseBytes: 0, packedObjects: 0, packs: 0, packBytes: 0, prunePackable: 0, garbage: 0, garbageBytes: 0, multiPackIndex: false }
    });
    expect(data).toMatchObject({ message: 'Maintained 1 of 1 mirror without pruning any Git object (0 skipped, 0 failed); mirrors[].maintenance has the outcome of each.', hint: null });
    expect(await exists(path.join(mirror, 'objects', 'maintenance.lock'))).toBe(false);
  });

  it('skips a mirror without a pack file whose objects/maintenance.lock is held, before anything runs on it', async () => {
    const { root, mirror } = await mirrorWithoutPack();
    const lock = path.join(mirror, 'objects', 'maintenance.lock');
    await fs.writeFile(lock, '');
    const before = git(['--git-dir', mirror, 'count-objects', '-v']).stdout;

    const result = await cacheGc(root, { execute: true });
    expect((result.mirrors as Array<Record<string, unknown>>)[0]!.maintenance).toEqual({ status: 'skipped', reason: 'maintenance-running', lock });
    expect(git(['--git-dir', mirror, 'count-objects', '-v']).stdout).toBe(before);
  });

  it('--execute on a cache without mirrors maintains none and has nothing to suggest', async () => {
    const { root } = await makeTestRoot();
    const result = await cacheGc(root, { execute: true });
    expect(result).toEqual({
      destructivePrune: false,
      dryRun: false,
      mirrors: [],
      maintenance: { tasks: ['loose-objects', 'incremental-repack'], runs: 2, gitVersion: expect.any(String), supported: true },
      message: 'Maintained 0 of 0 mirrors without pruning any Git object (0 skipped, 0 failed); mirrors[].maintenance has the outcome of each.',
      hint: null
    });
    expectSchemaValid(result);
  });

  it('--execute maintains every mirror, then fails with exit code 4 when the maintenance of one failed, with the whole result in error.details', async () => {
    const { root } = await mirrorWithLooseObjectsAndPacks();
    await fs.mkdir(path.join(rootPaths(root).mirrors, 'broken.git'));
    const logDir = path.join(root, 'gc-log');
    const result = await runCli(['--json', '--log-dir', logDir, 'cache', 'gc', '--execute'], { root });
    expect(result.exitCode).toBe(4);
    expect(result.stdout).toBe('');
    const envelope = JSON.parse(result.stderr);
    const hint = "A failed mirror has Git's stderr in its maintenance.error: fix what it reports. Then run `chora cache gc broken --execute --json`.";
    expect(envelope).toMatchObject({
      ok: false,
      command: 'cache gc',
      error: {
        code: 'GIT_CACHE_ERROR',
        message: 'cache gc --execute: the maintenance of 1 of 2 mirrors failed (broken); error.details holds the whole result, mirrors[].maintenance the outcome of each.',
        hint
      }
    });
    // The details are the result the command returns when nothing failed: a caller loses nothing by the change of stream.
    const details = envelope.error.details;
    expectSchemaValid(details);
    expect(details).toMatchObject({
      destructivePrune: false,
      dryRun: false,
      maintenance: { tasks: ['loose-objects', 'incremental-repack'], runs: 2, supported: true },
      message: 'Maintained 1 of 2 mirrors without pruning any Git object (0 skipped, 1 failed); mirrors[].maintenance has the outcome of each.',
      hint
    });
    const mirrors = details.mirrors as Array<Record<string, any>>;
    expect(mirrors.map((entry) => entry.repo).sort()).toEqual(['broken', 'repo-a']);
    const broken = mirrors.find((entry) => entry.repo === 'broken')!;
    expect(broken.objects).toBeNull();
    expect(broken.maintenance).toMatchObject({ status: 'failed', exitCode: expect.any(Number), error: expect.stringMatching(/not a git repository/i) });
    // The good mirror was maintained all the same.
    expect(mirrors.find((entry) => entry.repo === 'repo-a')!.maintenance).toMatchObject({ status: 'done', after: { looseObjects: 0, multiPackIndex: true } });
    expect(git(['--git-dir', mirrorPath(root, 'repo-a'), 'count-objects', '-v']).stdout).toMatch(/^count: 0$/m);
    // The run record holds the failure envelope like that of any failed command.
    const logged = JSON.parse(await fs.readFile(path.join(logDir, 'command-result.json'), 'utf8'));
    expect(logged).toMatchObject({ ok: false, command: 'cache gc', error: envelope.error, logDir });

    // Every mirror left is named in the command, and each reason has its advice, in a fixed order; a skipped mirror
    // beside the failed one does not change the outcome.
    await fs.writeFile(path.join(mirrorPath(root, 'repo-a'), 'objects', 'maintenance.lock'), '');
    const both = await cacheGc(root, { execute: true }).then(() => null, (error: unknown) => error as { code: string; message: string; details: Record<string, unknown> });
    const names = ((both!.details.mirrors) as Array<Record<string, any>>).map((entry) => entry.repo).join(' ');
    expect(both).toMatchObject({
      code: 'GIT_CACHE_ERROR',
      message: 'cache gc --execute: the maintenance of 1 of 2 mirrors failed (broken); error.details holds the whole result, mirrors[].maintenance the outcome of each.',
      details: {
        message: 'Maintained 0 of 2 mirrors without pruning any Git object (1 skipped, 1 failed); mirrors[].maintenance has the outcome of each.',
        hint: 'A maintenance-running mirror has the Git lock file its maintenance.lock names: another git maintenance holds it, or one that was killed left it; once no git maintenance process runs on that mirror, remove the file. '
          + `A failed mirror has Git's stderr in its maintenance.error: fix what it reports. Then run \`chora cache gc ${names} --execute --json\`.`
      }
    });

    // Two failures are counted and named, in the order of the mirrors; naming only the good mirror succeeds.
    await fs.rm(path.join(mirrorPath(root, 'repo-a'), 'objects', 'maintenance.lock'));
    await fs.mkdir(path.join(rootPaths(root).mirrors, 'cracked.git'));
    const two = await runCli(['--json', 'cache', 'gc', '--execute'], { root });
    expect(two.exitCode).toBe(4);
    expect(JSON.parse(two.stderr).error.message).toBe('cache gc --execute: the maintenance of 2 of 3 mirrors failed (broken, cracked); error.details holds the whole result, mirrors[].maintenance the outcome of each.');
    const one = await runCli(['--json', 'cache', 'gc', 'cracked', '--execute'], { root });
    expect(one.exitCode).toBe(4);
    expect(JSON.parse(one.stderr).error).toMatchObject({
      message: 'cache gc --execute: the maintenance of 1 of 1 mirror failed (cracked); error.details holds the whole result, mirrors[].maintenance the outcome of each.',
      hint: "A failed mirror has Git's stderr in its maintenance.error: fix what it reports. Then run `chora cache gc cracked --execute --json`."
    });
    const good = await runCli(['--json', 'cache', 'gc', 'repo-a', '--execute'], { root });
    expect(good.exitCode).toBe(0);
    expect(JSON.parse(good.stdout).data).toMatchObject({ hint: null, mirrors: [{ repo: 'repo-a', maintenance: { status: 'done' } }] });
    // Without --execute nothing changes: the report succeeds, broken mirrors included.
    const report = await runCli(['--json', 'cache', 'gc'], { root });
    expect(report.exitCode).toBe(0);
    expect(JSON.parse(report.stdout).data).toMatchObject({ dryRun: true, message: DRY_RUN_MESSAGE });
  });

  it('refuses a repo without a mirror, and fails when the lock directory cannot be made', async () => {
    const { root } = await mirrorWithLooseObjectsAndPacks();
    const missing = await runCli(['--json', 'cache', 'gc', 'repo-a', 'ghost', 'other'], { root });
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stderr).error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'No mirror in the cache for: ghost, other',
      hint: '`chora cache inspect --json` lists the mirrors.',
      details: { missing: ['ghost', 'other'], mirrors: ['repo-a'] }
    });

    await fs.rm(rootPaths(root).locks, { recursive: true, force: true });
    await fs.writeFile(rootPaths(root).locks, 'not a directory');
    await expect(cacheGc(root, { execute: true })).rejects.toMatchObject({ code: expect.stringMatching(/^E(EXIST|NOTDIR)$/) });
    await expect(cacheGc(root)).resolves.toMatchObject({ dryRun: true });
  });

  it('needs Git 2.30 for --execute and says so in the dry run, naming the repos given', async () => {
    const { root, mirror } = await mirrorWithLooseObjectsAndPacks();
    const before = git(['--git-dir', mirror, 'count-objects', '-v']).stdout;
    await installGitProxy(path.join(root, 'proxy-bin'));

    process.env.FAKE_GIT_VERSION = 'git version 2.20.1';
    const dry = await cacheGc(root, { repos: ['repo-a'] });
    expect(dry).toMatchObject({
      dryRun: true,
      maintenance: { gitVersion: '2.20.1', supported: false },
      message: DRY_RUN_MESSAGE,
      hint: 'cache gc --execute needs Git 2.30 or later; the Git on PATH is 2.20.1. Put Git 2.30 or later first on PATH, then run `chora cache gc repo-a --execute --json`.'
    });
    expectSchemaValid(dry);
    const refused = await runCli(['--json', 'cache', 'gc', 'repo-a', '--execute'], { root });
    expect(refused.exitCode).toBe(4);
    expect(JSON.parse(refused.stderr).error).toEqual({
      code: 'GIT_CACHE_ERROR',
      message: 'cache gc --execute needs Git 2.30 or later for git maintenance; the Git on PATH is 2.20.1.',
      hint: 'Put Git 2.30 or later first on PATH, then run `chora cache gc repo-a --execute --json`.',
      details: { gitVersion: '2.20.1' }
    });

    process.env.FAKE_GIT_VERSION = 'not a version';
    expect(await cacheGc(root)).toMatchObject({ maintenance: { gitVersion: null, supported: false }, message: DRY_RUN_MESSAGE, hint: expect.stringContaining('the Git on PATH is unknown.') });
    await expect(cacheGc(root, { execute: true })).rejects.toMatchObject({ details: { gitVersion: null }, message: expect.stringContaining('is unknown.') });

    // 2.30 itself is enough, and a later major too.
    for (const [version, name] of [['git version 2.30.0', '2.30.0'], ['git version 3.0.0 (Apple Git-200)', '3.0.0']]) {
      process.env.FAKE_GIT_VERSION = version;
      expect(await cacheGc(root)).toMatchObject({ maintenance: { gitVersion: name, supported: true } });
    }
    expect(git(['--git-dir', mirror, 'count-objects', '-v']).stdout).toBe(before);
  });
});
