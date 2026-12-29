// `delivery` in `status`: how many commits a checkout has since the task began and how many are not pushed. Every number
// is compared with one that Git gives in another way, and `unpushed` with what `end --dry-run` lists.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { externalTimeout } from './testing/external-timeout.js';
import {
  addBusinessRepo, git, initRoot, jsonSchemaDirectory, makeTempDir, readManifest, resetTestDistribution, runCli, useFakeCheckoutProvider, writeExecutable, writeManifest, writeRegistry
} from './testing/index.js';

const ajv = new Ajv2020({ allErrors: true, strict: false });
const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];
let base: string;
let root: string;
let remote: string;
let upstream: string;

beforeEach(async () => {
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  base = await makeTempDir('betty-delivery-');
  root = path.join(base, 'root');
  remote = path.join(base, 'web.git');
  upstream = path.join(base, 'upstream');
  await initRoot(root);
  git(['init', '-q', '-b', 'main', upstream]);
  commit(upstream, 'init');
  git(['clone', '-q', '--bare', upstream, remote]);
  git(['remote', 'add', 'origin', remote], upstream);
  await writeRegistry(root, { repos: { web: { git_url: `file://${remote}`, source_preference: 'git-url-first', base_ref: 'main', read_only: false } } });
  for (const file of await fs.readdir(jsonSchemaDirectory())) {
    if (file.endsWith('.schema.json') && !ajv.getSchema(file)) ajv.addSchema(JSON.parse(await fs.readFile(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
  }
});

afterEach(() => {
  resetTestDistribution();
  vi.unstubAllEnvs();
});

function commit(repo: string, ...subjects: string[]): string {
  for (const subject of subjects) git([...identity, 'commit', '-q', '--allow-empty', '-m', subject], repo);
  return git(['rev-parse', 'HEAD'], repo).stdout.trim();
}

function upstreamMoves(...subjects: string[]): void {
  commit(upstream, ...subjects);
  git(['push', '-q', 'origin', 'main'], upstream);
}

async function run(...args: string[]): Promise<any> {
  const result = await runCli(['--json', ...args], { root });
  expect(result.exitCode, result.stderr).toBe(0);
  const envelope = JSON.parse(result.stdout);
  if (args[0] === 'status') {
    const validate = ajv.getSchema('status-result.schema.json')!;
    expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
  }
  return envelope.data;
}

async function start(...args: string[]): Promise<{ taskRoot: string; checkout: string; branch: string }> {
  const { taskRoot } = await run('start', 'demo', ...(args.length ? args : ['--repo', 'web']));
  const { web } = (await readManifest(taskRoot)).repos;
  return { taskRoot, checkout: path.join(taskRoot, web!.path), branch: web!.task_branch };
}

/** The numbers of `status` alone, where `end` fails or would get what is missing. */
const read = async () => (await run('status', 'demo')).repos.web.delivery;

/**
 * The numbers of `status`, after checking that `end --dry-run` lists as many commits as `unpushed` says, and that the two
 * name the same branches that cannot be read.
 */
async function delivery(): Promise<any> {
  const { web } = (await run('status', 'demo')).repos;
  expect(Object.keys(web).slice(-2)).toEqual(['lastFetch', 'delivery']);
  const plan = (await run('end', 'demo', '--dry-run')).plan.web;
  const unreadable = plan.errors.find((error: any) => error.reason === 'unreadable-branches');
  expect(plan.block.includes('<unreadable-branches>')).toBe(unreadable !== undefined);
  if (unreadable || web.delivery.error?.reason) expect(web.delivery).toMatchObject({ unpushed: null, error: { reason: 'unreadable-branches', branches: unreadable.branches } });
  // Where Git cannot answer, `end` blocks and lists nothing, which is not the same as nothing to push.
  if (!unreadable && plan.block.some((entry: string) => entry.startsWith('<git-'))) expect(web.delivery).toMatchObject({ unpushed: null, error: { status: expect.any(Number) } });
  else if (web.delivery.unpushed !== null) expect(web.delivery.unpushed).toBe(plan.unpushed.length);
  return web.delivery;
}

async function setBase(taskRoot: string, sha: string | null): Promise<void> {
  const manifest = await readManifest(taskRoot);
  manifest.repos.web!.base_ref_resolved_sha = sha;
  await writeManifest(taskRoot, manifest);
}

describe('delivery of a worktree', () => {
  it('counts through commits, pushes, a rebase, a merge and a detached HEAD', async () => {
    const { checkout, branch } = await start();
    const start0 = git(['rev-parse', 'HEAD'], checkout).stdout.trim();
    const lines = (...args: string[]) => git(args, checkout).stdout.split('\n').filter(Boolean).length;
    expect(await delivery()).toEqual({ commits: 0, unpushed: 0 });
    commit(checkout, 'one', 'two', 'three');
    expect(await delivery()).toEqual({ commits: 3, unpushed: 3 });
    git(['push', '-q', 'origin', `HEAD~2:refs/heads/${branch}`], checkout);
    expect(await delivery()).toEqual({ commits: 3, unpushed: 2 });
    git(['push', '-q', 'origin', 'HEAD'], checkout);
    expect(await delivery()).toEqual({ commits: 3, unpushed: 0 });

    // Somebody else pushes to main. Nothing counts before a fetch, and `status` does not fetch.
    upstreamMoves('theirs 1', 'theirs 2');
    expect(await delivery()).toEqual({ commits: 3, unpushed: 0 });
    git(['fetch', '-q', 'origin'], checkout);
    expect(await delivery()).toEqual({ commits: 3, unpushed: 0 });
    // The rebased commits are new, and the two of main are now between the start commit and HEAD.
    git([...identity, 'rebase', '-q', 'origin/main'], checkout);
    expect(await delivery()).toEqual({ commits: 5, unpushed: 3 });
    expect(lines('log', '--format=%H', `${start0}..HEAD`)).toBe(5);
    expect(lines('log', '--format=%H', `origin/${branch}..HEAD`, '--not', 'origin/main')).toBe(3);
    git(['push', '-q', '--force', 'origin', 'HEAD'], checkout);
    expect(await delivery()).toEqual({ commits: 5, unpushed: 0 });

    // A merge counts itself and what it brings; what it brings is pushed already.
    upstreamMoves('theirs 3');
    git(['fetch', '-q', 'origin'], checkout);
    git([...identity, 'merge', '-q', '--no-edit', 'origin/main'], checkout);
    expect(git(['rev-list', '--parents', '-1', 'HEAD'], checkout).stdout.trim().split(' ')).toHaveLength(3);
    expect(await delivery()).toEqual({ commits: 7, unpushed: 1 });

    // `commits` follows HEAD. `unpushed` counts what the task branch has as well, because `end` would lose both.
    git(['checkout', '-q', '--detach', 'HEAD~1'], checkout);
    commit(checkout, 'aside');
    expect(await delivery()).toEqual({ commits: lines('log', '--format=%H', `${start0}..HEAD`), unpushed: 2 });
    git(['checkout', '-q', '--detach', start0], checkout);
    expect(await delivery()).toEqual({ commits: 0, unpushed: 1 });
  }, externalTimeout(60_000));

  it('gives null and not 0 for what is not known', async () => {
    const { taskRoot, checkout, branch } = await start();
    commit(checkout, 'one', 'two');
    // The start commit is not recorded, or is not in the repository: every commit is unpushed for `end` then, as this
    // mirror has no remote-tracking branch yet.
    for (const sha of [null, 'f'.repeat(40)]) {
      await setBase(taskRoot, sha);
      expect(await delivery(), String(sha)).toEqual({ commits: null, unpushed: 3 });
    }
    await setBase(taskRoot, git(['rev-parse', 'HEAD~2'], checkout).stdout.trim());
    expect(await delivery()).toEqual({ commits: 2, unpushed: 2 });

    // A HEAD without a commit. The task branch still has its two, and nothing is known without it.
    git(['checkout', '-q', '--orphan', 'scratch'], checkout);
    expect(await delivery()).toEqual({ commits: null, unpushed: 2 });
    git(['branch', '-q', '-D', branch], checkout);
    expect(await delivery()).toEqual({ commits: null, unpushed: null });
  });

  it('gives the Git command that failed', async () => {
    const { taskRoot, checkout, branch } = await start();
    const parent = commit(checkout, 'one');
    commit(checkout, 'two');
    const sha = git(['rev-parse', 'HEAD~2'], checkout).stdout.trim();
    const objects = path.resolve(checkout, git(['rev-parse', '--git-path', 'objects'], checkout).stdout.trim());
    const object = path.join(objects, parent.slice(0, 2), parent.slice(2));
    await fs.rename(object, path.join(base, 'object'));
    const broken = await delivery();
    expect(broken).toEqual({ commits: null, unpushed: null, error: { command: `git rev-list --count HEAD --not ${sha}`, status: 128, stderr: expect.stringContaining(parent), stdout: '' } });
    // Without a start commit, the other number is the one that fails.
    await setBase(taskRoot, null);
    expect((await delivery()).error.command).toBe(`git rev-list --count HEAD refs/heads/${branch} --not --remotes`);
    await fs.rename(path.join(base, 'object'), object);
    expect(await delivery()).toEqual({ commits: null, unpushed: 3 });

    await fs.rename(checkout, path.join(base, 'moved'));
    expect(await delivery()).toEqual({ commits: null, unpushed: null, error: { command: 'git status --porcelain', status: 1, stderr: expect.stringContaining('ENOENT'), stdout: '' } });
  });
});

describe('delivery of other checkouts', () => {
  it('counts every local branch of a standalone clone as unpushed, as end does', async () => {
    useFakeCheckoutProvider();
    await addBusinessRepo(root, 'shop', 'web', { type: 'fake', selectors: ['pkg-a'] });
    const { checkout, branch } = await start('--business-repo', 'shop/web');
    expect(git(['rev-parse', '--git-dir', '--git-common-dir'], checkout).stdout).toBe('.git\n.git\n');
    commit(checkout, 'one');
    git(['checkout', '-q', '-b', 'side'], checkout);
    commit(checkout, 'two', 'three');
    git(['checkout', '-q', branch], checkout);
    expect(await delivery()).toEqual({ commits: 1, unpushed: 3 });
    git(['push', '-q', 'origin', 'side'], checkout);
    expect(await delivery()).toEqual({ commits: 1, unpushed: 0 });
  });

  it('does not say what is unpushed in the checkout of the user, where end does not look', async () => {
    const source = path.join(base, 'source');
    git(['clone', '-q', remote, source]);
    await writeRegistry(root, { repos: { web: { local_path: source, git_url: `file://${remote}`, source_preference: 'local-first', base_ref: 'main', read_only: false } } });
    await run('start', 'demo', '--repo', 'web', '--repo-backend', 'dangerously-cursor-source');
    commit(source, 'one', 'two');
    expect(await delivery()).toEqual({ commits: 2, unpushed: null });
    expect((await run('end', 'demo', '--dry-run')).plan.web.unpushed).toEqual([]);
  });
});

const shaOf = (repo: string, revision: string) => git(['rev-parse', revision], repo).stdout.trim();
/** Where a file of the repository itself is, in the mirror for a worktree. */
const inGit = (repo: string, file: string) => path.resolve(repo, git(['rev-parse', '--git-path', file], repo).stdout.trim());

/** Runs `look` while a file has other content, or is away. */
async function without(file: string, content: string | null, look: () => Promise<void>): Promise<void> {
  const kept = await fs.readFile(file);
  await fs.rm(file);
  if (content !== null) await fs.writeFile(file, content);
  await look();
  await fs.rm(file, { force: true });
  await fs.writeFile(file, kept);
}

async function startClone(): Promise<{ taskRoot: string; checkout: string; branch: string }> {
  useFakeCheckoutProvider();
  await addBusinessRepo(root, 'shop', 'web', { type: 'fake', selectors: ['pkg-a'] });
  return start('--business-repo', 'shop/web');
}

/** A `git` first on PATH that runs `script` when its arguments have the pattern, with the real one in $GIT. */
async function fakeGit(pattern: string, script: string): Promise<void> {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: { PATH: process.env.PATH!.replace(`${path.join(base, 'bin')}:`, '') } }).trim();
  await writeExecutable(path.join(base, 'bin'), 'git', `#!/bin/sh\nGIT='${real}'\ncase "$*" in ${pattern}) ${script};; esac\nexec "$GIT" "$@"\n`);
  if (!process.env.PATH!.startsWith(base)) vi.stubEnv('PATH', `${path.join(base, 'bin')}:${process.env.PATH}`);
}

/** What Git says on stderr when nothing is asked of its language. */
const run_ = (args: string, repo: string) => git(args.split(' '), repo, true).stderr;

/** A number that is not known because of these branches, each given as its name, cause and what Git said. */
const unread = (...branches: Array<[string, string, unknown?]>) =>
  ({ reason: 'unreadable-branches', branches: branches.map(([branch, cause, stderr = expect.any(String)]) => expect.objectContaining({ branch, cause, stderr })) });

describe('a branch that cannot be read', () => {
  it('leaves what is unpushed in a clone unknown, whichever part of the branch is damaged', async () => {
    const { checkout, branch } = await startClone();
    commit(checkout, 'one');
    git(['checkout', '-q', '-b', 'side'], checkout);
    const tip = commit(checkout, 'two', 'three');
    git(['checkout', '-q', branch], checkout);
    expect(await delivery()).toEqual({ commits: 1, unpushed: 3 });
    const object = path.join(checkout, '.git/objects', tip.slice(0, 2), tip.slice(2));
    for (const content of [null, '', 'garbage']) {
      await without(object, content, async () => {
        expect(await delivery(), String(content)).toEqual({ commits: 1, unpushed: null, error: unread(['side', 'commit', expect.stringContaining('fatal: ')]) });
      });
    }
    const file = path.join(checkout, '.git/refs/heads/side');
    for (const content of ['', 'garbage\n', `${tip.slice(0, 20)}\n`, `${'0'.repeat(40)}\n`]) {
      await without(file, content, async () => {
        expect(await delivery(), JSON.stringify(content)).toEqual({ commits: 1, unpushed: null, error: unread(['side', 'file', 'warning: ignoring broken ref refs/heads/side']) });
      });
    }
    // A name that is no UTF-8 cannot be asked about.
    await fs.rename(file, Buffer.concat([Buffer.from(path.join(checkout, '.git/refs/heads/s')), Buffer.from([0xff])]));
    expect(await delivery()).toEqual({ commits: 1, unpushed: null, error: unread(['s\uFFFD', 'name']) });
    git(['update-ref', 'refs/heads/side', tip], checkout);
    await fs.rm(Buffer.concat([Buffer.from(path.join(checkout, '.git/refs/heads/s')), Buffer.from([0xff])]));
    // A name for a branch that does not exist holds nothing.
    git(['symbolic-ref', 'refs/heads/alias', 'refs/heads/none'], checkout);
    expect(await delivery()).toEqual({ commits: 1, unpushed: 3 });
  }, externalTimeout(60_000));

  it('is found out and shown in English, whatever language Git speaks otherwise', async () => {
    const { checkout, branch } = await startClone();
    git(['checkout', '-q', '-b', 'side'], checkout);
    const tip = commit(checkout, 'one');
    git(['checkout', '-q', branch], checkout);
    vi.stubEnv('LC_ALL', 'xx_XX.UTF-8');
    await fakeGit('*', 'if [ "$LC_ALL" != C ]; then "$GIT" "$@" 2> "$0.said"; code=$?; sed "s/ignoring broken ref/ref cassée ignorée/; s/fatal:/fatal :/" "$0.said" >&2; exit $code; fi');
    const file = path.join(checkout, '.git/refs/heads/side');
    await without(file, '', async () => {
      expect(run_('for-each-ref', checkout)).toContain('ref cassée ignorée');
      expect((await read()), 'the ref').toEqual({ commits: 0, unpushed: null, error: unread(['side', 'file', 'warning: ignoring broken ref refs/heads/side']) });
    });
    await without(path.join(checkout, '.git/objects', tip.slice(0, 2), tip.slice(2)), null, async () => {
      expect(run_(`cat-file commit ${tip}`, checkout)).toContain('fatal :');
      expect((await read()), 'the commit').toEqual({ commits: 0, unpushed: null, error: unread(['side', 'commit', expect.stringContaining('fatal: ')]) });
      // `end` runs Git in the language of the user, but not for this.
      const { branches } = (await run('end', 'demo', '--dry-run')).plan.web.errors.find((error: any) => error.reason === 'unreadable-branches');
      expect(branches).toEqual((await read()).error.branches);
      expect(branches).toHaveLength(1);
    });
  }, externalTimeout(60_000));

  it('is named also when Git cannot count the commits of HEAD', async () => {
    const { checkout, branch } = await startClone();
    const gone = commit(checkout, 'one');
    commit(checkout, 'two');
    git(['checkout', '-q', '-b', 'side'], checkout);
    commit(checkout, 'three');
    git(['checkout', '-q', branch], checkout);
    await without(path.join(checkout, '.git/objects', gone.slice(0, 2), gone.slice(2)), null, async () => {
      expect((await read()).error).toMatchObject({ command: expect.stringMatching(/^git rev-list --count HEAD /), stderr: expect.stringContaining(gone) });
      await without(path.join(checkout, '.git/refs/heads/side'), '', async () => {
        // The helper compares with the plan of `end`, which has both.
        expect(await delivery()).toEqual({ commits: null, unpushed: null, error: unread(['side', 'file']) });
      });
    });
  }, externalTimeout(60_000));

  it('leaves it unknown in a worktree when HEAD is elsewhere, and not when the branch was deleted or belongs to another task', async () => {
    const { checkout, branch } = await start();
    const start0 = shaOf(checkout, 'HEAD');
    const tip = commit(checkout, 'one', 'two');
    git(['checkout', '-q', '--detach', start0], checkout);
    expect(await delivery()).toEqual({ commits: 0, unpushed: 2 });
    await without(path.join(inGit(checkout, 'objects'), tip.slice(0, 2), tip.slice(2)), null, async () => {
      expect(await delivery()).toEqual({ commits: 0, unpushed: null, error: unread([branch, 'commit']) });
    });
    const file = inGit(checkout, `refs/heads/${branch}`);
    await without(file, '', async () => {
      const damaged = unread([branch, 'file', `warning: ignoring broken ref refs/heads/${branch}`]);
      expect(await delivery()).toEqual({ commits: 0, unpushed: null, error: damaged });
      // The checkout on the damaged branch looks as if it had no commit yet.
      git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], checkout);
      expect(await delivery()).toEqual({ commits: null, unpushed: null, error: damaged });
      git(['checkout', '-q', '--detach', start0], checkout);
    });
    // Another branch that is checked out counts as well, and one that is not does not. A line separator ends no line of Git's.
    const other = 'refs/heads/oth\u2028er';
    git(['checkout', '-q', '-b', other.slice('refs/heads/'.length)], checkout);
    commit(checkout, 'three');
    await without(inGit(checkout, other), '', async () => {
      const damaged = { commits: null, unpushed: null, error: unread([other.slice('refs/heads/'.length), 'file', `warning: ignoring broken ref ${other}`]) };
      expect(await delivery()).toEqual(damaged);
      // A Git that gives the name of the branch all the same.
      await fakeGit('symbolic-ref*', `echo '${other}'; exit 0`);
      expect(await delivery()).toEqual(damaged);
      git(['checkout', '-q', '-f', '--detach', start0], checkout);
      expect(await delivery()).toEqual({ commits: 0, unpushed: 2 });
      git(['branch', '-q', '-D', branch], checkout);
      expect(await delivery()).toEqual({ commits: 0, unpushed: 0 });
    });
  }, externalTimeout(60_000));

  it('leaves it unknown as well when only the log still tells of commits', async () => {
    const { checkout, branch } = await startClone();
    commit(checkout, 'one');
    git(['checkout', '-q', '-b', 'side'], checkout);
    commit(checkout, 'two');
    git(['pack-refs', '--all'], checkout);
    commit(checkout, 'three');
    git(['checkout', '-q', branch], checkout);
    expect(await delivery()).toEqual({ commits: 1, unpushed: 3 });
    // The older commit comes back, and the count would be one too low.
    await fs.rm(path.join(checkout, '.git/refs/heads/side'));
    expect(await delivery()).toEqual({ commits: 1, unpushed: null, error: unread(['side', 'moved']) });
    // Nothing would be left to push of a branch that is gone.
    git(['push', '-q', 'origin', branch], checkout);
    const packed = path.join(checkout, '.git/packed-refs');
    await fs.writeFile(packed, (await fs.readFile(packed, 'utf8')).replace(/.* refs\/heads\/side\n/, ''));
    expect(await delivery()).toEqual({ commits: 1, unpushed: null, error: unread(['side', 'gone']) });
    git(['branch', 'side', shaOf(checkout, branch)], checkout);
    git(['branch', '-q', '-D', 'side'], checkout);
    expect(await delivery()).toEqual({ commits: 1, unpushed: 0 });
  });

  it('says so when Git fails to tell whether the branch is there', async () => {
    const { checkout, branch } = await start();
    git(['checkout', '-q', '--detach'], checkout);
    git(['branch', '-q', '-D', branch], checkout);
    await fakeGit('for-each-ref*refs/heads/task*', 'exit 9');
    const command = `git for-each-ref --format=%(refname) refs/heads/${branch}`;
    expect(await read()).toEqual({ commits: 0, unpushed: null, error: { command, status: 9, stderr: '', stdout: '' } });
    expect(JSON.parse((await runCli(['--json', 'end', 'demo', '--dry-run'], { root })).stderr).error).toMatchObject({ code: 'GIT_CACHE_ERROR', message: `${command} failed` });
    git(['checkout', '-q', '--orphan', 'new'], checkout);
    // Without an answer of Git, HEAD itself says which branch it is, which has no commit yet.
    await fakeGit('symbolic-ref*', 'exit 1');
    expect(await delivery()).toEqual({ commits: null, unpushed: null });
    // An older Git warns of every damaged branch of the repository that it comes by.
    await fakeGit('for-each-ref*refs/heads/task*', 'echo "warning: ignoring broken ref refs/heads/task/another" >&2; exit 0');
    expect(await delivery()).toEqual({ commits: null, unpushed: null });
  });
});

describe('a repository that changes or a Git that is killed meanwhile', () => {
  it('has no error when no Git command failed: a start commit that nobody can pass to one', async () => {
    const { taskRoot, checkout } = await start();
    commit(checkout, 'one');
    await setBase(taskRoot, 'a\0b');
    // The end of the task fails for it. `run` checks the result of status against its schema.
    expect((await runCli(['--json', 'end', 'demo', '--dry-run'], { root })).stderr).toContain('null bytes');
    expect(await read()).toEqual({ commits: null, unpushed: null });
  });

  it('leaves the number unknown and does not fail status', async () => {
    const { checkout } = await startClone();
    commit(checkout, 'one');
    // Two answers about a branch whose name is no UTF-8 do not agree, which is no failure of a Git command.
    await fs.writeFile(Buffer.concat([Buffer.from(path.join(checkout, '.git/refs/heads/s')), Buffer.from([0xff])]), `${shaOf(checkout, 'HEAD')}\n`);
    await fakeGit('*objectname*refname*', 'exit 0');
    expect(await read()).toEqual({ commits: 1, unpushed: null });
    // It is not taken for a revision without a commit.
    await fakeGit('cat-file*|rev-parse*--quiet*', 'kill -9 $$');
    expect(await read()).toMatchObject({ commits: null, unpushed: null, error: { command: expect.stringMatching(/^git rev-parse --verify --quiet HEAD/), status: 1 } });
  });
});

describe('a clone that does not have everything', () => {
  it('is not completed from its remote, also by a Git that does not know how to be told', async () => {
    const { taskRoot, checkout } = await startClone();
    git(['config', 'uploadpack.allowFilter', 'true'], remote);
    git(['config', 'uploadpack.allowAnySHA1InWant', 'true'], remote);
    for (const [key, value] of [['remote.origin.promisor', 'true'], ['remote.origin.partialclonefilter', 'blob:none'], ['extensions.partialClone', 'origin']]) git(['config', key!, value!], checkout);
    commit(checkout, 'one');
    // The start commit is only in the remote.
    const far = commit(upstream, 'far');
    git(['push', '-q', 'origin', 'HEAD:refs/hidden/far'], upstream);
    await setBase(taskRoot, far);
    const objects = async () => (await fs.readdir(path.join(checkout, '.git/objects'), { recursive: true })).length;
    const before = await objects();
    expect(await read()).toEqual({ commits: null, unpushed: 1 });
    await fakeGit('*', 'unset GIT_NO_LAZY_FETCH');
    expect(await read()).toEqual({ commits: null, unpushed: 1 });
    expect(await objects()).toBe(before);
    // `end` does what it always did: Git gets the commit, and the number is known after that.
    expect((await run('end', 'demo', '--dry-run')).plan.web.unpushed).toHaveLength(1);
    expect(await objects()).toBeGreaterThan(before);
    expect(await read()).toMatchObject({ commits: 1, unpushed: 1 });

    // The same for the commit of a branch, for one in a file whose name is none for a branch, and for one that only a log names.
    for (const [file, line] of [
      ['refs/heads/away', (sha: string) => sha], ['refs/heads/away 2', (sha: string) => sha],
      ['logs/refs/heads/away', (sha: string) => `${'0'.repeat(40)} ${sha} Fixture <fixture@example.local> 1700000000 +0000\tbranch: Created`]
    ] as const) {
      const away = commit(upstream, file);
      git(['push', '-q', 'origin', '+HEAD:refs/hidden/away'], upstream);
      await fs.writeFile(path.join(checkout, '.git', file), `${line(away)}\n`);
      const kept = await objects();
      expect((await read()).error, file).toMatchObject({ reason: 'unreadable-branches', branches: [{ branch: path.basename(file), commit: null }] });
      expect(await objects(), file).toBe(kept);
      await fs.rm(path.join(checkout, '.git', file));
    }
  });

  it('gives no number that a cut history can make wrong, and still knows when there is nothing', async () => {
    upstreamMoves('m1', 'm2', 'm3');
    const shallow = path.join(base, 'shallow');
    git(['clone', '-q', '--depth', '1', `file://${remote}`, shallow]);
    await writeRegistry(root, { repos: { web: { local_path: shallow, source_preference: 'local-first', base_ref: 'main', read_only: false } } } as Parameters<typeof writeRegistry>[1]);
    // The mirror of a shallow repository is shallow as well.
    const { checkout } = await start('--repo', 'web', '--no-refresh-local');
    expect(git(['rev-parse', '--is-shallow-repository'], checkout).stdout).toBe('true\n');
    expect(await delivery()).toEqual({ commits: 0, unpushed: 0 });
    // A branch from before the cut: only its last commit is there, and Git would say 2 for what are 3.
    git(['checkout', '-q', '-b', 'feature', 'HEAD~3'], upstream);
    commit(upstream, 'f1', 'f2');
    git(['push', '-q', 'origin', 'feature'], upstream);
    git(['fetch', '-q', '--depth', '1', `file://${remote}`, 'feature'], checkout);
    git([...identity, 'merge', '-q', '--allow-unrelated-histories', '-m', 'merge', 'FETCH_HEAD'], checkout);
    const start0 = shaOf(checkout, 'HEAD^1');
    const count = () => git(['rev-list', '--count', 'HEAD', '--not', start0], checkout).stdout;
    expect(count()).toBe('2\n');
    expect(await delivery()).toEqual({ commits: null, unpushed: null });
    // What is pushed is known all the same: a remote-tracking branch has it.
    git(['update-ref', 'refs/remotes/origin/work', 'HEAD'], checkout);
    expect(await delivery()).toEqual({ commits: null, unpushed: 0 });
    git(['update-ref', '-d', 'refs/remotes/origin/work'], checkout);
    await fakeGit('*--is-shallow-repository', 'echo; exit 0');
    expect(await delivery()).toMatchObject({ commits: null, unpushed: null, error: { command: 'git rev-parse --is-shallow-repository' } });
    await fakeGit('nothing', ':');
    git(['fetch', '-q', '--unshallow', `file://${remote}`, 'main', 'feature'], checkout);
    expect(count()).toBe('3\n');
    expect(await delivery()).toEqual({ commits: 3, unpushed: 3 });
  }, externalTimeout(60_000));
});
