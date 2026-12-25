import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRegisteredCache, mirrorPath } from './cache.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { addRepo, readRegistry, requireRepo, scanRepos } from './registry.js';
import { git, run } from './shell.js';
import { startTask } from './task.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeTempDir } from './testing/index.js';

// A registry entry with both a git_url and a local_path names one repository: local-first resolves to the local clone
// while it is there and falls back to the git_url when it is not. The mirror and the tasks made earlier must keep
// working across that flip, in both directions.

let base = '';
let root = '';
let origin = '';
let local = '';

beforeEach(async () => {
  base = await makeTempDir('betty-cache-source-');
  root = path.join(base, 'root');
  origin = path.join(base, 'origin.git');
  local = path.join(base, 'sources', 'repo-a');
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await initRoot(root);
  const author = path.join(base, 'author');
  git(['init', '-q', '--bare', '-b', 'main', origin]);
  git(['clone', '-q', origin, author]);
  await fs.writeFile(path.join(author, 'README.md'), '# repo-a\n');
  git(['add', '-A'], author);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'init'], author);
  git(['push', '-q', 'origin', 'HEAD:refs/heads/main'], author);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// A commit that only the git_url has.
async function pushToOrigin(file: string): Promise<string> {
  const author = path.join(base, 'author');
  await fs.writeFile(path.join(author, file), `${file}\n`);
  git(['add', file], author);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', file], author);
  git(['push', '-q', 'origin', 'HEAD:refs/heads/main'], author);
  return git(['rev-parse', 'HEAD'], author).stdout.trim();
}

// A commit that only a local clone has.
async function commitToLocal(file: string, clone = local): Promise<string> {
  await fs.writeFile(path.join(clone, file), `${file}\n`);
  git(['add', file], clone);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', file], clone);
  return git(['rev-parse', 'HEAD'], clone).stdout.trim();
}

const start = async (slug: string) => (await startTask(root, slug, ['repo-a'], {}, { deps: 'off', refreshLocal: false })).taskRoot as string;
const recordedSource = async (taskRoot: string) => (await readManifest(taskRoot)).repos['repo-a'].source;
const mirrorRemoteUrl = () => git(['--git-dir', mirrorPath(root, 'repo-a'), 'remote', 'get-url', 'betty-source']).stdout.trim();
const mirrorHasCommit = (sha: string) => git(['--git-dir', mirrorPath(root, 'repo-a'), 'cat-file', '-e', `${sha}^{commit}`], undefined, true).status === 0;

describe('a local-first repo whose source flips between its local clone and its git_url', () => {
  it('keeps the mirror made from the local clone, and the task made then, after the clone is gone', async () => {
    git(['clone', '-q', origin, local]);
    await scanRepos(root, path.join(base, 'sources'), true);
    const first = await start('from-local');
    expect(await recordedSource(first)).toMatchObject({ type: 'local_path', value: local, git_url: origin });
    expect(mirrorRemoteUrl()).toBe(local);

    await fs.rename(local, `${local}.moved`);
    const pushed = await pushToOrigin('only-on-origin.txt');
    const second = await start('from-git-url');
    expect(await recordedSource(second)).toMatchObject({ type: 'git_url', value: origin });
    // The mirror's remote now names the git_url it fetched from: Git LFS takes its endpoint from that remote.
    expect(mirrorHasCommit(pushed)).toBe(true);
    expect(mirrorRemoteUrl()).toBe(origin);
    await expect(fetchRegisteredCache(root, 'repo-a', requireRepo(await readRegistry(root), 'repo-a'))).resolves.toMatchObject({ status: 'fetched' });

    // The task recorded the local clone; resumed, it uses the git_url as well, which was fetched a moment ago.
    await expect(start('from-local')).resolves.toBe(first);
    expect((await readManifest(first)).repos['repo-a'].fetch.last_status).toBe('fresh');
    expect(mirrorRemoteUrl()).toBe(origin);

    // Once the clone is back, every task fetches from it again, also the one that recorded the git_url; the mirror's
    // remote stays on the git_url, the repository's identity, which every task of the entry shares.
    await fs.rename(`${local}.moved`, local);
    const localOnly = await commitToLocal('only-in-the-clone.txt');
    await expect(start('from-git-url')).resolves.toBe(second);
    expect(mirrorHasCommit(localOnly)).toBe(true);
    expect(mirrorRemoteUrl()).toBe(origin);
    await expect(start('local-again')).resolves.toEqual(expect.any(String));
    expect(mirrorRemoteUrl()).toBe(origin);
  });

  it('keeps the mirror made from the git_url, and the task made then, once the local clone appears', async () => {
    await addRepo(root, 'repo-a', { gitUrl: origin, localPath: local, baseRef: 'main' });
    const first = await start('before-clone');
    expect(await recordedSource(first)).toMatchObject({ type: 'git_url', value: origin, local_path: local });
    expect(mirrorRemoteUrl()).toBe(origin);

    git(['clone', '-q', origin, local]);
    await fs.writeFile(path.join(local, 'LOCAL.md'), 'local\n');
    git(['add', 'LOCAL.md'], local);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'local only'], local);
    const localOnly = git(['rev-parse', 'HEAD'], local).stdout.trim();
    const second = await start('after-clone');
    expect(await recordedSource(second)).toMatchObject({ type: 'local_path', value: local });
    // Fetched from the clone by its path; the remote stays on the git_url.
    expect(mirrorHasCommit(localOnly)).toBe(true);
    expect(mirrorRemoteUrl()).toBe(origin);

    await expect(start('before-clone')).resolves.toBe(first);
    expect(mirrorRemoteUrl()).toBe(origin);
  });

  it('reports a failed fetch, without failing, when the other source cannot be reached either', async () => {
    git(['clone', '-q', origin, local]);
    await scanRepos(root, path.join(base, 'sources'), true);
    await start('both-gone');
    await fs.rename(local, `${local}.moved`);
    await fs.rename(origin, `${origin}.moved`);

    await expect(fetchRegisteredCache(root, 'repo-a', requireRepo(await readRegistry(root), 'repo-a'))).resolves.toMatchObject({ status: 'stale-fetch-failed' });
    expect(mirrorRemoteUrl()).toBe(origin);
  });

  it('still refuses a mirror cloned from a git_url the entry no longer has', async () => {
    await addRepo(root, 'repo-a', { gitUrl: origin, localPath: local, baseRef: 'main' });
    await start('old-git-url');
    expect(mirrorRemoteUrl()).toBe(origin);
    const other = path.join(base, 'other.git');
    git(['clone', '-q', '--bare', origin, other]);
    await addRepo(root, 'repo-a', { gitUrl: other, localPath: local, baseRef: 'main' });

    await expect(fetchRegisteredCache(root, 'repo-a', requireRepo(await readRegistry(root), 'repo-a'))).rejects.toMatchObject({
      code: 'GIT_CACHE_ERROR',
      message: 'Mirror source does not match registry entry.',
      details: { repo: 'repo-a', expected: other, actual: origin }
    });
    expect(mirrorRemoteUrl()).toBe(origin);
  });

  // The identity of a repo with a git_url is that git_url: the local clone only speeds up fetching. A resume therefore
  // goes on after the clone moved, and fetches from the git_url, since the clone it recorded is gone. (A new task
  // resolves the moved clone, which the mirror's remote does not name: it asks for `remote set-url`, as before.)
  it('resumes a task after the local clone moved while the git_url stayed, fetching from the git_url', async () => {
    git(['clone', '-q', origin, local]);
    await scanRepos(root, path.join(base, 'sources'), true);
    const first = await start('clone-moved');
    const moved = path.join(base, 'elsewhere', 'repo-a');
    await fs.mkdir(path.dirname(moved));
    await fs.rename(local, moved);
    await addRepo(root, 'repo-a', { gitUrl: origin, localPath: moved, baseRef: 'main' });
    const pushed = await pushToOrigin('after-the-move.txt');

    await expect(start('clone-moved')).resolves.toBe(first);
    expect(await recordedSource(first)).toMatchObject({ type: 'local_path', value: local, git_url: origin });
    expect((await readManifest(first)).repos['repo-a'].fetch.last_status).toBe('fetched');
    expect(mirrorHasCommit(pushed)).toBe(true);
    expect(mirrorRemoteUrl()).toBe(origin);
  });

  // Tasks that recorded different local clones of one git_url share the mirror. None of them may point its remote at a
  // clone the others do not know: the next resume of another task would then refuse the mirror.
  it('keeps resuming a task that recorded the old clone after a task of the moved clone started', async () => {
    git(['clone', '-q', origin, local]);
    await scanRepos(root, path.join(base, 'sources'), true);
    const first = await start('old-clone');
    const moved = path.join(base, 'elsewhere', 'repo-a');
    await fs.mkdir(path.dirname(moved));
    await fs.rename(local, moved);
    await addRepo(root, 'repo-a', { gitUrl: origin, localPath: moved, baseRef: 'main' });

    await expect(start('old-clone')).resolves.toBe(first);
    expect(mirrorRemoteUrl()).toBe(origin);
    const movedOnly = await commitToLocal('only-in-the-moved-clone.txt', moved);
    const second = await start('moved-clone');
    expect(await recordedSource(second)).toMatchObject({ type: 'local_path', value: moved, git_url: origin });
    expect(mirrorHasCommit(movedOnly)).toBe(true);
    expect(mirrorRemoteUrl()).toBe(origin);

    await expect(start('old-clone')).resolves.toBe(first);
    expect((await readManifest(first)).repos['repo-a'].fetch.last_status).toBe('fetched');
    await expect(start('moved-clone')).resolves.toBe(second);
    expect(mirrorRemoteUrl()).toBe(origin);
  });

  it('clones the mirror again from the git_url when a resumed task recorded a local clone that is gone', async () => {
    git(['clone', '-q', origin, local]);
    await scanRepos(root, path.join(base, 'sources'), true);
    const first = await start('mirror-and-clone-gone');
    await fs.rename(local, `${local}.moved`);
    await fs.rm(mirrorPath(root, 'repo-a'), { recursive: true });

    await expect(start('mirror-and-clone-gone')).resolves.toBe(first);
    expect((await readManifest(first)).repos['repo-a'].fetch.last_status).toBe('initialized');
    expect(mirrorRemoteUrl()).toBe(origin);
  });

  it('still refuses a resume after the git_url changed', async () => {
    git(['clone', '-q', origin, local]);
    await scanRepos(root, path.join(base, 'sources'), true);
    const first = await start('git-url-changed');
    const other = path.join(base, 'other.git');
    git(['clone', '-q', '--bare', origin, other]);
    await addRepo(root, 'repo-a', { localPath: local, gitUrl: other });

    await expect(start('git-url-changed')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Repository source has changed since this task was created.',
      details: { repo: 'repo-a', existing: expect.objectContaining({ git_url: origin }), current: expect.objectContaining({ git_url: other }) }
    });
    expect(first).toEqual(expect.any(String));
  });
});

// The real git-lfs, as a developer's machine has it; skipped where it is missing or older than 3.0 (see cache.test.ts).
const lfsVersion = run('git', ['lfs', 'version'], { allowFailure: true });
const lfsMajor = lfsVersion.status === 0 ? Number(/git-lfs\/(\d+)\./.exec(lfsVersion.stdout)?.[1] ?? 0) : 0;

describe.skipIf(lfsMajor < 3)('a local-first repo with files in Git LFS whose local clone is gone', () => {
  beforeEach(async () => {
    // A developer's Git configuration with a push default, which stops Git LFS from picking the mirror's only remote by
    // itself: it goes by `remote.lfsdefault`, that is by the URL of the mirror's own remote.
    const gitconfig = path.join(base, 'user.gitconfig');
    await fs.writeFile(gitconfig, '[user]\n\tname = Fixture\n\temail = fixture@example.local\n[init]\n\tdefaultBranch = main\n[remote]\n\tpushDefault = origin\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitconfig);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    run('git', ['lfs', 'install', '--skip-repo']);
  });

  async function commitLfsFile(work: string, file: string, content: string): Promise<void> {
    await fs.writeFile(path.join(work, file), content);
    git(['add', file], work);
    git(['commit', '-q', '-m', file], work);
    git(['lfs', 'push', 'origin', 'main'], work);
    git(['push', '-q', 'origin', 'HEAD:refs/heads/main'], work);
  }

  it('checks out an LFS file that only the git_url has', async () => {
    const lfsOrigin = path.join(base, 'lfs.git');
    const lfsLocal = path.join(base, 'lfs-sources', 'repo-a');
    git(['init', '-q', '--bare', '-b', 'main', lfsOrigin]);
    git(['clone', '-q', lfsOrigin, lfsLocal]);
    await fs.writeFile(path.join(lfsLocal, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    git(['add', '.gitattributes'], lfsLocal);
    await commitLfsFile(lfsLocal, 'old.bin', 'in the local clone and on the git_url\n');
    await addRepo(root, 'repo-a', { gitUrl: lfsOrigin, localPath: lfsLocal, baseRef: 'main' });
    await start('lfs-from-local');
    expect(mirrorRemoteUrl()).toBe(lfsLocal);

    await fs.rename(lfsLocal, `${lfsLocal}.moved`);
    const author = path.join(base, 'lfs-author');
    git(['clone', '-q', lfsOrigin, author]);
    await commitLfsFile(author, 'new.bin', 'only on the git_url\n');
    const taskRoot = await start('lfs-from-git-url');

    const checkout = path.join(taskRoot, (await readManifest(taskRoot)).repos['repo-a'].path);
    expect(await fs.readFile(path.join(checkout, 'new.bin'), 'utf8')).toBe('only on the git_url\n');
    expect(mirrorRemoteUrl()).toBe(lfsOrigin);
  }, externalTimeout(60_000));
});
