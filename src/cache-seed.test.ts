// `--seed-path`: a mirror that does not exist yet is cloned with the objects of a local repository borrowed, against a real
// Git remote (a bare repository on disk reached through file://, so that the pack protocol runs, as it does for a
// network remote).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureMirror } from './cache.js';
import {
  addBusinessRepo, addReposToTask, git, makeSourceRepo, makeTempDir, makeTestRoot, mirrorPath, readManifest, readRegistry,
  removeTemporaries, resetTestDistribution, rootPaths, runCli, startTask, useFakeCheckoutProvider, writeRegistry
} from './testing/index.js';

let root: string;
let sources: string;
let remoteUrl: string;
let seedClone: string;
let seedMirror: string;

const options = { deps: 'off' as const, refreshLocal: false };
const BIG_BLOB_BYTES = 300_000;

function packBytesSent(hookDir: string): Promise<number[]> {
  return fs.readdir(hookDir).then((names) => Promise.all(names.filter((name) => name.endsWith('.bin')).map(async (name) => (await fs.stat(path.join(hookDir, name))).size)));
}

// Runs `work` with a Git configuration whose upload-pack hook keeps a copy of every pack the remote sends, and returns
// the sizes of those packs: what the clone actually received from the remote.
async function receivedPackBytes(work: () => Promise<unknown>): Promise<number[]> {
  const hookDir = await makeTempDir('chora-seed-hook-');
  const hook = path.join(hookDir, 'hook.sh');
  await fs.writeFile(hook, `#!/bin/sh\n"$@" | tee "${hookDir}/pack-$$.bin"\n`, { mode: 0o755 });
  const config = path.join(hookDir, 'gitconfig');
  await fs.writeFile(config, `[uploadpack]\n\tpackObjectsHook = ${hook}\n`);
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  try {
    await work();
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  }
  return packBytesSent(hookDir);
}

async function register(name: string, base = 'main'): Promise<void> {
  const registry = await readRegistry(root);
  registry.repos[name] = { git_url: remoteUrl, source_preference: 'git-url-first', base_ref: base, read_only: false };
  await writeRegistry(root, registry);
}

async function newTask(slug: string, repo: string, seedPath: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return startTask(root, slug, [repo], {}, { ...options, seedPaths: { [repo]: seedPath }, ...extra });
}

async function alternates(mirror: string): Promise<string | null> {
  return fs.readFile(path.join(mirror, 'objects', 'info', 'alternates'), 'utf8').catch(() => null);
}

beforeEach(async () => {
  ({ root, sources } = await makeTestRoot());
  // The remote: one commit with a large incompressible file, copied to the seeds, then one more commit the seeds lack.
  const work = await makeSourceRepo(sources, 'work');
  await fs.writeFile(path.join(work, 'big.bin'), randomBytes(BIG_BLOB_BYTES));
  git(['add', '.'], work);
  git(['commit', '-m', 'big file'], work);
  const remote = path.join(sources, 'remote.git');
  git(['clone', '--bare', work, remote]);
  remoteUrl = `file://${remote}`;
  seedClone = path.join(sources, 'seed-clone');
  git(['clone', work, seedClone]);
  seedMirror = path.join(sources, 'seed-mirror.git');
  git(['clone', '--mirror', work, seedMirror]);
  await fs.writeFile(path.join(work, 'new.txt'), 'only the remote has this\n');
  git(['add', '.'], work);
  git(['commit', '-m', 'new commit'], work);
  git(['push', remote, 'main'], work);
  await register('svc');
});

afterEach(async () => {
  resetTestDistribution();
  await removeTemporaries();
});

describe.each([
  ['an ordinary clone', () => seedClone],
  ['a bare mirror', () => seedMirror]
])('a mirror seeded from %s', (_label, seed) => {
  it('is created detached from the seed, fetches from the registered remote, and only the missing objects travel', async () => {
    let started: Record<string, unknown> = {};
    const packs = await receivedPackBytes(async () => {
      started = await newTask('seeded', 'svc', seed());
    });
    expect(started.seed).toEqual({ svc: { path: seed(), used: true } });
    const mirror = mirrorPath(root, 'svc');
    expect(await alternates(mirror)).toBeNull();
    expect(git(['-C', mirror, 'count-objects', '-v']).stdout).not.toMatch(/^alternate/m);
    expect(git(['-C', mirror, 'fsck', '--no-dangling']).status).toBe(0);
    expect(git(['-C', mirror, 'config', `remote.${rootPaths(root).storage.mirrorRemote}.url`]).stdout.trim()).toBe(remoteUrl);
    // The mirror has the new commit (from the remote) and the big file (from the seed, copied in by --dissociate).
    expect(git(['-C', mirror, 'cat-file', '-e', 'refs/heads/main:new.txt']).status).toBe(0);
    expect(git(['-C', mirror, 'cat-file', '-e', 'refs/heads/main:big.bin']).status).toBe(0);
    // The remote sent one small pack: the commit, tree and blob the seed lacks, not the 300 kB file.
    expect(packs).toHaveLength(1);
    expect(packs[0]).toBeLessThan(BIG_BLOB_BYTES / 10);
    const taskRoot = started.taskRoot as string;
    expect((await readManifest(taskRoot)).repos.svc.base_ref_resolved_sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('costs the whole repository from the remote when it is not seeded', async () => {
    const packs = await receivedPackBytes(async () => {
      await startTask(root, 'plain', ['svc'], {}, options);
    });
    expect(packs).toHaveLength(1);
    expect(packs[0]).toBeGreaterThan(BIG_BLOB_BYTES);
  });
});

describe('what a seed path leaves behind', () => {
  it('is in no registry entry, manifest, mirror configuration or generated file, and the registry stays readable', async () => {
    const started = await newTask('traceless', 'svc', seedClone);
    const taskRoot = started.taskRoot as string;
    const registryFile = await fs.readFile(rootPaths(root).registry, 'utf8');
    const manifestFile = await fs.readFile(path.join(taskRoot, 'context', 'manifest.yaml'), 'utf8');
    const mirrorConfig = await fs.readFile(path.join(mirrorPath(root, 'svc'), 'config'), 'utf8');
    const lastFetch = await fs.readFile(rootPaths(root).lastFetch, 'utf8');
    for (const content of [registryFile, manifestFile, mirrorConfig, lastFetch]) {
      expect(content).not.toContain(seedClone);
      expect(content).not.toMatch(/seed/i);
    }
    expect(Object.keys((await readRegistry(root)).repos.svc).sort()).toEqual(['base_ref', 'git_url', 'read_only', 'source_preference']);
    expect(Object.keys((await readManifest(taskRoot)).repos.svc).sort()).toEqual(
      ['base_ref', 'base_ref_resolved_sha', 'cache', 'fetch', 'path', 'read_only', 'runtime', 'source', 'task_branch'].sort()
    );
  });
});

describe('a seed that cannot be used', () => {
  it.each([
    ['a directory that does not exist', async () => path.join(sources, 'missing'), 'path-missing'],
    ['a directory that is not a Git repository', async () => makeTempDir('chora-seed-plain-'), 'not-a-git-repo'],
    [
      'a shallow clone',
      async () => {
        const shallow = path.join(sources, 'shallow');
        git(['clone', '--depth', '1', remoteUrl, shallow]);
        return shallow;
      },
      'shallow'
    ],
    [
      'a partial clone',
      async () => {
        git(['-C', path.join(sources, 'remote.git'), 'config', 'uploadpack.allowFilter', 'true']);
        const partial = path.join(sources, 'partial');
        git(['clone', '--filter=blob:none', '--no-checkout', remoteUrl, partial]);
        return partial;
      },
      'partial'
    ]
  ])('is skipped for %s and the mirror is made by a plain clone', async (_label, makeSeed, reason) => {
    const seedPath = await makeSeed();
    const started = await newTask('skipped', 'svc', seedPath);
    expect(started.seed).toEqual({ svc: { path: seedPath, used: false, reason } });
    const mirror = mirrorPath(root, 'svc');
    expect(git(['-C', mirror, 'fsck', '--no-dangling']).status).toBe(0);
    expect(git(['-C', mirror, 'cat-file', '-e', 'refs/heads/main:new.txt']).status).toBe(0);
  });

  it('borrows from the repository a linked worktree belongs to, and reports the worktree path it was given', async () => {
    const linked = path.join(sources, 'seed-linked');
    git(['-C', seedClone, 'worktree', 'add', '-q', '-b', 'linked', linked]);
    const packs = await receivedPackBytes(async () => {
      const started = await newTask('linked', 'svc', linked);
      expect(started.seed).toEqual({ svc: { path: linked, used: true } });
    });
    expect(packs).toHaveLength(1);
    expect(packs[0]).toBeLessThan(BIG_BLOB_BYTES / 10);
    expect(await alternates(mirrorPath(root, 'svc'))).toBeNull();
  });

  it('is resolved against the working directory when relative, and reported as an absolute path', async () => {
    const mirror = mirrorPath(root, 'svc');
    const result = await ensureMirror(root, 'svc', { canonical: remoteUrl, value: remoteUrl, type: 'git_url', preference: 'git-url-first', git_url: remoteUrl, local_path: null }, 0, {
      seedPath: path.relative(process.cwd(), seedClone)
    });
    expect(result).toMatchObject({ status: 'initialized', seeded: true, seed: { path: seedClone, used: true }, mirror });
  });

  it('falls back to a plain clone, and removes what the failed seeded clone left, when the seed has damaged objects', async () => {
    const damaged = path.join(sources, 'damaged');
    git(['clone', '--no-hardlinks', seedClone, damaged]);
    for (const dir of await fs.readdir(path.join(damaged, '.git', 'objects'))) {
      if (!/^[0-9a-f]{2}$/.test(dir)) continue;
      for (const object of await fs.readdir(path.join(damaged, '.git', 'objects', dir))) {
        const file = path.join(damaged, '.git', 'objects', dir, object);
        await fs.chmod(file, 0o644);
        await fs.writeFile(file, 'garbage');
      }
    }
    const mirror = mirrorPath(root, 'svc');
    const started = await newTask('damaged', 'svc', damaged);
    expect(started.seed).toEqual({ svc: { path: damaged, used: false, reason: 'clone-failed' } });
    expect(await alternates(mirror)).toBeNull();
    expect(git(['-C', mirror, 'fsck', '--no-dangling']).status).toBe(0);
    expect(git(['-C', mirror, 'cat-file', '-e', 'refs/heads/main:big.bin']).status).toBe(0);
  });

  it('fails with GIT_CACHE_ERROR only when the plain clone fails too', async () => {
    await expect(
      ensureMirror(root, 'gone', { canonical: 'file:///nowhere', value: 'file:///nowhere', type: 'git_url', preference: 'git-url-first', git_url: 'file:///nowhere', local_path: null }, 0, { seedPath: seedClone })
    ).rejects.toMatchObject({ code: 'GIT_CACHE_ERROR' });
    await expect(fs.stat(mirrorPath(root, 'gone'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('a mirror that already exists', () => {
  it('ignores the seed path: the task still starts and the report says why', async () => {
    await startTask(root, 'first', ['svc'], {}, options);
    const mirror = mirrorPath(root, 'svc');
    const before = git(['-C', mirror, 'count-objects', '-v']).stdout;
    const second = await newTask('second', 'svc', seedClone);
    expect(second.seed).toEqual({ svc: { path: seedClone, used: false, reason: 'mirror-exists' } });
    expect(git(['-C', mirror, 'count-objects', '-v']).stdout).toBe(before);
    expect(await alternates(mirror)).toBeNull();
  });

  it('reports mirror-exists on a fresh, a fetched and a failed refresh alike', async () => {
    const source = { canonical: remoteUrl, value: remoteUrl, type: 'git_url' as const, preference: 'git-url-first' as const, git_url: remoteUrl, local_path: null };
    await ensureMirror(root, 'svc', source, 0);
    const seed = { path: seedClone, used: false, reason: 'mirror-exists' };
    await expect(ensureMirror(root, 'svc', source, 300, { seedPath: seedClone })).resolves.toMatchObject({ status: 'fresh', seeded: false, seed });
    await expect(ensureMirror(root, 'svc', source, 0, { seedPath: seedClone })).resolves.toMatchObject({ status: 'fetched', seeded: false, seed });
    await fs.rm(path.join(sources, 'remote.git'), { recursive: true, force: true });
    await expect(ensureMirror(root, 'svc', source, 0, { seedPath: seedClone })).resolves.toMatchObject({ status: 'stale-fetch-failed', seeded: false, seed });
  });

  it('adds nothing to the result of a call without a seed path', async () => {
    const source = { canonical: remoteUrl, value: remoteUrl, type: 'git_url' as const, preference: 'git-url-first' as const, git_url: remoteUrl, local_path: null };
    expect(Object.keys(await ensureMirror(root, 'svc', source, 0)).sort()).toEqual(['lastFetchAt', 'mirror', 'status']);
    expect(Object.keys(await ensureMirror(root, 'svc', source, 0)).sort()).toEqual(['lastFetchAt', 'mirror', 'status']);
    await fs.rm(mirrorPath(root, 'svc'), { recursive: true, force: true });
    expect(Object.keys(await ensureMirror(root, 'svc', source, 0)).sort()).toEqual(['lastFetchAt', 'mirror', 'status']);
  });
});

describe('add-repo and start', () => {
  it('add-repo seeds the mirror of a repo added to a task, and reports it per repo', async () => {
    const task = await startTask(root, 'empty', [], {}, { deps: 'off' });
    const added = await addReposToTask(root, task.taskRoot as string, ['svc'], {}, { ...options, seedPaths: { svc: seedClone } });
    expect(added.seed).toEqual({ svc: { path: seedClone, used: true } });
    expect(await alternates(mirrorPath(root, 'svc'))).toBeNull();
  });

  it('seeds only the repos it is given a seed path for', async () => {
    await register('svc2');
    const started = await startTask(root, 'two', ['svc', 'svc2'], {}, { ...options, seedPaths: { svc2: seedMirror } });
    expect(started.seed).toEqual({ svc2: { path: seedMirror, used: true } });
    expect(await alternates(mirrorPath(root, 'svc'))).toBeNull();
    expect(await alternates(mirrorPath(root, 'svc2'))).toBeNull();
  });

  it('reports a seed path for a repo that has no mirror as not-mirror-backed', async () => {
    useFakeCheckoutProvider();
    await addBusinessRepo(root, 'webapp', 'svc', { type: 'fake', selectors: ['pkg-a'] });
    const started = await startTask(root, 'provider', [], {}, { ...options, businessRepoPairs: ['webapp/svc'], seedPaths: { svc: seedClone } });
    expect(started.seed).toEqual({ svc: { path: seedClone, used: false, reason: 'not-mirror-backed' } });
  });

  it('gives no seed field without --seed-path', async () => {
    const started = await startTask(root, 'plain-result', ['svc'], {}, options);
    expect(started).not.toHaveProperty('seed');
  });

  it('rejects a seed path for a repo that is not in this task, before anything is created', async () => {
    await register('other');
    await expect(newTask('rejected', 'svc', seedClone, { seedPaths: { other: seedClone } })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { unknownRepos: ['other'], requestedRepos: ['svc'] }
    });
    const task = await startTask(root, 'host', ['svc'], {}, options);
    await expect(addReposToTask(root, task.taskRoot as string, ['svc'], {}, { ...options, seedPaths: { other: seedClone } })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { unknownRepos: ['other'] }
    });
  });

  it('rejects --seed-path on a start without repositories', async () => {
    await expect(startTask(root, 'norepo', [], {}, { ...options, seedPaths: { svc: seedClone } })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { conflicts: expect.arrayContaining(['--seed-path']) }
    });
  });
});

describe('the --seed-path option', () => {
  it('seeds from the command line, and the JSON result carries the report', async () => {
    const empty = JSON.parse((await runCli(['start', 'cli', '--json'], { root })).stdout);
    expect(empty.ok).toBe(true);
    const added = await runCli(['add-repo', 'cli', '--repo', 'svc', '--seed-path', `svc=${seedClone}`, '--no-refresh-local', '--json'], { root });
    expect(added.exitCode).toBe(0);
    expect(JSON.parse(added.stdout).data.seed).toEqual({ svc: { path: seedClone, used: true } });
    const started = await runCli(['start', 'cli-two', '--repo', 'svc', '--seed-path', `svc=${seedClone}`, '--no-refresh-local', '--json'], { root });
    expect(JSON.parse(started.stdout).data.seed).toEqual({ svc: { path: seedClone, used: false, reason: 'mirror-exists' } });
  });

  it.each([
    ['no equals sign', 'svc', 'Invalid --seed-path value.'],
    ['an empty directory', 'svc=', 'Invalid --seed-path value.'],
    ['an empty repo name', '=/tmp/x', 'Invalid --seed-path value.']
  ])('rejects %s', async (_label, value, message) => {
    const result = await runCli(['start', 'whatever', '--repo', 'svc', '--seed-path', value, '--json'], { root });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr).error).toMatchObject({ code: 'VALIDATION_ERROR', message });
  });

  it('rejects the same repo twice', async () => {
    const result = await runCli(['start', 'dup', '--repo', 'svc', '--seed-path', 'svc=/a', '--seed-path', 'svc=/b', '--json'], { root });
    expect(JSON.parse(result.stderr).error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Duplicate --seed-path value for repo.' });
  });

  it('still rejects an invalid --base-ref the way it did', async () => {
    const result = await runCli(['start', 'base', '--repo', 'svc', '--base-ref', 'svc', '--json'], { root });
    expect(JSON.parse(result.stderr).error).toMatchObject({ message: 'Invalid --base-ref value.', hint: 'Use --base-ref <repo=ref>, for example --base-ref api=release/2026-05.' });
    const twice = await runCli(['start', 'base', '--repo', 'svc', '--base-ref', 'svc=a', '--base-ref', 'svc=b', '--json'], { root });
    expect(JSON.parse(twice.stderr).error).toMatchObject({ message: 'Duplicate --base-ref value for repo.', hint: 'Pass each repo base ref at most once.' });
  });
});
