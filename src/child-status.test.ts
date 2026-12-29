// `child status`: the commits of a child task against what its parent has checked out. Every number is compared with one
// that Git gives in another way.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listHookLocks } from './hooks-lock.js';
import { externalTimeout } from './testing/external-timeout.js';
import {
  addBusinessRepo, git, initRoot, jsonSchemaDirectory, makeSourceRepo, makeTempDir, readManifest, resetTestDistribution, runCli, useFakeCheckoutProvider, writeExecutable, writeManifest, writeRegistry
} from './testing/index.js';

const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];
let base: string;
let root: string;
let validate: ReturnType<Ajv2020['compile']>;
let parent: string;
let child: string;
// The checkouts of `web`.
let ours: string;
let theirs: string;

beforeEach(async () => {
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  validate = new Ajv2020({ allErrors: true, strict: true, strictTypes: false }).compile(JSON.parse(await fs.readFile(path.join(jsonSchemaDirectory(), 'child-status-result.schema.json'), 'utf8')));
  base = await makeTempDir('betty-child-status-');
  root = path.join(base, 'root');
  await initRoot(root);
  const repos: Record<string, unknown> = {};
  for (const name of ['web', 'api']) {
    const source = await makeSourceRepo(path.join(base, 'sources'), name);
    git(['clone', '-q', '--bare', source, path.join(base, `${name}.git`)]);
    repos[name] = { git_url: `file://${path.join(base, `${name}.git`)}`, source_preference: 'git-url-first', base_ref: 'main', read_only: false };
  }
  await writeRegistry(root, { repos } as Parameters<typeof writeRegistry>[1]);
  parent = (await run('start', 'main', '--repo', 'web', '--repo', 'api')).data.taskRoot;
  child = (await run('child', 'create', 'main', 'kid', '--repo', 'web')).data.taskRoot;
  [ours, theirs] = [path.join(child, 'repos', 'web'), path.join(parent, 'repos', 'web')];
});

afterEach(() => {
  resetTestDistribution();
  vi.unstubAllEnvs();
});

async function run(...args: string[]): Promise<{ code: number; data: any; error: any }> {
  const result = await runCli(['--json', ...args], { root });
  const envelope = JSON.parse(result.stdout || result.stderr);
  return { code: result.exitCode, data: envelope.data, error: envelope.error };
}

async function status(task = 'kid'): Promise<any> {
  const { code, data, error } = await run('child', 'status', task);
  expect(code, JSON.stringify(error)).toBe(0);
  expect(validate({ ok: true, command: 'child status', data }), JSON.stringify(validate.errors)).toBe(true);
  return data;
}

const at = (repo: string, rev = 'HEAD') => git(['rev-parse', rev], repo).stdout.trim();
const branchOf = async (task: string) => (await readManifest(task)).repos.web!.task_branch;

function commit(repo: string, ...subjects: string[]): string {
  for (const subject of subjects) git([...identity, 'commit', '-q', '--allow-empty', '-m', subject], repo);
  return at(repo);
}

/** The repo in the result, after checking its numbers with other commands of Git. */
async function web(): Promise<any> {
  const { repos } = await status();
  expect(Object.keys(repos)).toEqual(['web']);
  const only = (from: string, to: string) => git(['log', '--format=%H', `${from}..${to}`], ours).stdout.split('\n').filter(Boolean).length;
  expect([repos.web.ahead, repos.web.behind]).toEqual([only(at(theirs), at(ours)), only(at(ours), at(theirs))]);
  expect(repos.web.canFastForward).toBe(git(['merge-base', '--is-ancestor', at(theirs), at(ours)], ours, true).status === 0);
  expect(repos.web.unpushed).toBe((await run('end', 'kid', '--dry-run')).data.plan.web.unpushed.length);
  expect([repos.web.child.head, repos.web.parent.head]).toEqual([at(ours), at(theirs)]);
  expect(repos.web).not.toHaveProperty('reason');
  return repos.web;
}

describe('child status', () => {
  it('compares the commits of the child with those that the parent has checked out now', async () => {
    const [baseSha, childBranch, parentBranch] = [at(theirs), await branchOf(child), await branchOf(parent)];
    const clean = { baseSha, child: { branch: childBranch, head: baseSha, hasUncommittedChanges: false }, parent: { branch: parentBranch, head: baseSha, hasUncommittedChanges: false } };
    expect(await status()).toEqual({
      child: { id: child.slice(-8), slug: 'kid', name: path.basename(child), root: child },
      parent: { id: parent.slice(-8), slug: 'main', name: path.basename(parent), root: parent },
      repos: { web: { ...clean, ahead: 0, behind: 0, canFastForward: true, unpushed: 0 } }
    });
    commit(ours, 'child 1', 'child 2');
    expect(await web()).toMatchObject({ baseSha, ahead: 2, behind: 0, canFastForward: true, unpushed: 2 });
    commit(theirs, 'parent 1');
    expect(await web()).toMatchObject({ baseSha, ahead: 2, behind: 1, canFastForward: false, unpushed: 2 });
    git(['reset', '-q', '--hard', baseSha], ours);
    expect(await web()).toMatchObject({ ahead: 0, behind: 1, canFastForward: false, unpushed: 0 });

    // The parent takes over what the child did, and then goes on.
    commit(ours, 'child 3');
    git(['reset', '-q', '--hard', baseSha], theirs);
    git(['merge', '-q', '--ff-only', childBranch], theirs);
    expect(await web()).toMatchObject({ ahead: 0, behind: 0, canFastForward: true, unpushed: 1 });
    git(['push', '-q', 'origin', 'HEAD'], ours);
    commit(theirs, 'parent 2');
    expect(await web()).toMatchObject({ ahead: 0, behind: 1, canFastForward: false, unpushed: 0 });
  }, externalTimeout(60_000));

  it('goes by what is checked out, says whether something is not committed, and leaves both tasks as they are', async () => {
    commit(ours, 'child 1');
    git(['checkout', '-q', '--detach'], theirs);
    await fs.writeFile(path.join(ours, 'new.txt'), 'x');
    await fs.appendFile(path.join(theirs, 'README.md'), 'x');
    // Git refreshes the index when a file has a new time and the old content, unless it is told not to write.
    await fs.utimes(path.join(ours, 'README.md'), 1_600_000_000, 1_600_000_000);
    const state = async () => Promise.all([ours, theirs].map(async (repo) => [
      await fs.readFile(path.resolve(repo, git(['rev-parse', '--git-path', 'index'], repo).stdout.trim()), 'base64'),
      git(['for-each-ref'], repo).stdout, await fs.readFile(path.resolve(repo, git(['rev-parse', '--git-path', 'HEAD'], repo).stdout.trim()), 'utf8'),
      await Promise.all((await fs.readdir(repo)).sort().map(async (name) => `${name} ${(await fs.lstat(path.join(repo, name))).mtimeMs}`))
    ]));
    const runs = async () => Promise.all([child, parent].map((task) => fs.readdir(path.join(task, 'context/runs')).then((names) => names.length)));
    const before = [await state(), await runs()];
    const { repos } = await status();
    expect([await state(), await runs()]).toEqual(before);
    expect(await listHookLocks(root)).toEqual([]);
    expect(repos.web).toMatchObject({
      child: { branch: await branchOf(child), hasUncommittedChanges: true }, parent: { branch: null, head: at(theirs), hasUncommittedChanges: true }, ahead: 1, behind: 0, canFastForward: true
    });
  });

  it('has no numbers for a repo that the parent has removed', async () => {
    commit(ours, 'child 1');
    expect((await run('remove-repo', 'main', '--repo', 'web')).code).toBe(0);
    expect((await status()).repos.web).toMatchObject({ child: { head: at(ours) }, parent: null, ahead: null, behind: null, canFastForward: null, unpushed: 1, reason: 'not-in-parent' });
    // It comes back as a worktree of the same mirror.
    expect((await run('add-repo', 'main', '--repo', 'web')).code).toBe(0);
    expect(await web()).toMatchObject({ ahead: 1, behind: 0, canFastForward: true });
  }, externalTimeout(60_000));

  it('compares with a clone that the parent got instead, as long as one of the two repositories has both commits', async () => {
    const work = commit(ours, 'child 1');
    expect((await run('remove-repo', 'main', '--repo', 'web')).code).toBe(0);
    useFakeCheckoutProvider();
    await addBusinessRepo(root, 'shop', 'web', { type: 'fake', selectors: ['pkg-a'] });
    expect((await run('add-repo', 'main', '--business-repo', 'shop/web')).code).toBe(0);
    theirs = path.join(parent, (await readManifest(parent)).repos.web!.path);
    expect(git(['rev-parse', '--git-common-dir'], theirs).stdout.trim()).toBe('.git');
    // Its commit is the one that the child started at, which the mirror has.
    expect(await web()).toMatchObject({ ahead: 1, behind: 0, canFastForward: true });
    // Now each has a commit that the other does not.
    commit(theirs, 'parent 1');
    expect((await status()).repos.web).toMatchObject({ parent: { head: at(theirs) }, ahead: null, behind: null, canFastForward: null, unpushed: 1, reason: 'separate-repositories' });
    // After the clone fetched the work of the child, it has both.
    git(['push', '-q', 'origin', 'HEAD'], ours);
    git(['fetch', '-q', 'origin'], theirs);
    expect((await status()).repos.web).toMatchObject({ ahead: 1, behind: 1, canFastForward: false, unpushed: 0 });
    git([...identity, 'merge', '-q', '--no-edit', work], theirs);
    expect((await status()).repos.web).toMatchObject({ ahead: 0, behind: 2, canFastForward: false });
  }, externalTimeout(60_000));

  it('says which side has no commit or cannot be read, and gives the Git command that failed', async () => {
    const [old, mid] = [commit(ours, 'child 1'), at(ours)];
    commit(ours, 'child 2');
    const branch = await branchOf(child);
    const unknown = { ahead: null, behind: null, canFastForward: null };
    const empty = { branch: null, head: null, hasUncommittedChanges: null };
    const object = path.join(path.resolve(ours, git(['rev-parse', '--git-path', 'objects'], ours).stdout.trim()), old.slice(0, 2), old.slice(2));
    await fs.rename(object, path.join(base, 'object'));
    const broken = (await status()).repos.web;
    expect(broken).toMatchObject({ ...unknown, unpushed: null, reason: 'git-failed', error: { stderr: expect.stringContaining(mid), status: 128 } });
    await fs.rename(path.join(base, 'object'), object);
    expect(await web()).toMatchObject({ ahead: 2 });

    // The numbers of the child itself can be known all the same.
    await fs.rename(theirs, path.join(base, 'theirs'));
    expect((await status()).repos.web).toMatchObject({ ...unknown, parent: empty, unpushed: 2, reason: 'parent-head-unknown', error: { command: expect.stringContaining('status --porcelain'), stderr: expect.stringContaining('ENOENT') } });
    await fs.rename(path.join(base, 'theirs'), theirs);
    git(['checkout', '-q', '--orphan', 'scratch'], theirs);
    const unborn = (await status()).repos.web;
    expect(unborn).toMatchObject({ ...unknown, parent: { branch: 'scratch', head: null, hasUncommittedChanges: true }, reason: 'parent-head-unknown' });
    expect(unborn).not.toHaveProperty('error');
    git(['checkout', '-q', '-f', await branchOf(parent)], theirs);
    git(['checkout', '-q', '--orphan', 'scratch'], ours);
    expect((await status()).repos.web).toMatchObject({ ...unknown, child: { branch: 'scratch', head: null }, unpushed: 2, reason: 'child-head-unknown' });
    git(['checkout', '-q', '-f', branch], ours);
    await fs.rename(ours, path.join(base, 'ours'));
    expect((await status()).repos.web).toMatchObject({ ...unknown, child: empty, unpushed: null, reason: 'child-head-unknown', error: { status: 1 } });
  }, externalTimeout(60_000));

  it('gives the Git command that failed when only the comparison does', async () => {
    // The parent has a commit whose own parent is gone; the child does not need it.
    const lost = commit(theirs, 'parent 1');
    commit(theirs, 'parent 2');
    const objects = path.resolve(theirs, git(['rev-parse', '--git-path', 'objects'], theirs).stdout.trim());
    await fs.rm(path.join(objects, lost.slice(0, 2), lost.slice(2)), { force: true });
    expect((await status()).repos.web).toMatchObject({ ahead: null, unpushed: 0, reason: 'git-failed', error: { command: `git rev-list --left-right --count ${at(theirs)}...${at(ours)}`, stderr: expect.stringContaining(lost) } });
  });

  it('takes no answer that Git does not give for a number, for another repository or for a detached HEAD', async () => {
    commit(ours, 'child 1');
    const unknown = { ahead: null, behind: null, canFastForward: null };
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const path0 = process.env.PATH;
    // A `git` that runs `script` instead when its arguments have the pattern.
    const answers = async (pattern: string, script: string): Promise<any> => {
      await writeExecutable(path.join(base, 'bin'), 'git', `#!/bin/sh\ncase "$*" in ${pattern}) ${script};; esac\nexec '${real}' "$@"\n`);
      vi.stubEnv('PATH', `${path.join(base, 'bin')}:${path0}`);
      const { repos } = await status();
      vi.stubEnv('PATH', path0);
      return repos.web;
    };
    // Without output, "0 behind" would be a fast-forward.
    for (const script of ['exit 0', 'echo; exit 0', 'echo 0; exit 0', "printf '0\\t1'; exit 0", 'echo; exit 7']) {
      expect(await answers('*--left-right*', script), script).toMatchObject({ ...unknown, unpushed: 1, reason: 'git-failed', error: { command: expect.stringContaining('rev-list --left-right') } });
    }
    for (const script of ['exit 0', 'exit 128', 'echo tree; exit 0', 'kill -9 $$']) {
      expect(await answers("*'batch-check=%(objecttype)'", script), script).toMatchObject({ ...unknown, unpushed: 1, reason: 'git-failed', error: { command: 'git cat-file --batch-check=%(objecttype)' } });
    }
    for (const script of ['exit 0', 'exit 128', 'echo maybe; exit 0']) {
      expect(await answers('*--is-shallow-repository', script), script).toMatchObject({ ...unknown, unpushed: null, reason: 'git-failed', error: { command: 'git rev-parse --is-shallow-repository' } });
    }
    for (const script of ['exit 0', 'exit 128', 'echo "# branch.oid 1"; exit 0']) {
      expect(await answers('*--porcelain=v2*', script), script).toMatchObject({ ...unknown, child: { branch: null, head: null, hasUncommittedChanges: null }, reason: 'child-head-unknown', error: { command: expect.stringContaining('status --porcelain=v2') } });
    }
    expect(await web()).toMatchObject({ ahead: 1, behind: 0, canFastForward: true });
    // A line separator in the name of a branch ends no line of Git's.
    git(['checkout', '-q', '-b', 'one\u2028two'], ours);
    expect((await web()).child.branch).toBe('one\u2028two');
  }, externalTimeout(60_000));

  it('compares in no shallow repository, when the other one can do it, and says so when it cannot', async () => {
    commit(ours, 'child 1', 'child 2', 'child 3');
    git(['push', '-q', 'origin', 'HEAD'], ours);
    // The parent has a shallow clone, with the last commit of the child and one of its own.
    await fs.rename(theirs, path.join(base, 'worktree'));
    git(['clone', '-q', '--depth', '1', `file://${path.join(base, 'web.git')}`, theirs]);
    git(['fetch', '-q', '--depth', '1', 'origin', await branchOf(child)], theirs);
    // Its HEAD is the start commit, which the mirror has.
    expect(await web()).toMatchObject({ ahead: 3, behind: 0, canFastForward: true });
    const own = commit(theirs, 'parent 1');
    const range = `${own}...${at(ours)}`;
    expect(git(['rev-list', '--left-right', '--count', range], theirs).stdout).toBe('2\t1\n');
    expect((await status()).repos.web).toMatchObject({ parent: { head: own }, ahead: null, behind: null, canFastForward: null, unpushed: 0, reason: 'shallow-repository' });
    git(['fetch', '-q', '--unshallow', 'origin'], theirs);
    expect(git(['rev-list', '--left-right', '--count', range], theirs).stdout).toBe('1\t3\n');
    expect((await status()).repos.web).toMatchObject({ ahead: 3, behind: 1, canFastForward: false });
  }, externalTimeout(60_000));

  it('compares in the repository of the parent when that of the child is shallow', async () => {
    const start = at(ours);
    const tip = commit(ours, 'child 1', 'child 2', 'child 3');
    git(['push', '-q', 'origin', 'HEAD'], ours);
    await fs.rename(theirs, path.join(base, 'worktree'));
    git(['clone', '-q', `file://${path.join(base, 'web.git')}`, theirs]);
    await fs.writeFile(path.join(path.resolve(ours, git(['rev-parse', '--git-common-dir'], ours).stdout.trim()), 'shallow'), `${tip}\n`);
    // The child has both commits, but would count wrong.
    expect(git(['cat-file', '-t', start], ours).stdout).toBe('commit\n');
    expect(git(['rev-list', '--left-right', '--count', `${start}...${tip}`], ours).stdout).toBe('1\t1\n');
    expect((await status()).repos.web).toMatchObject({ parent: { head: start }, ahead: 3, behind: 0, canFastForward: true });
  }, externalTimeout(60_000));

  it('reads a partial clone in which a file was renamed and its old content is not there', async () => {
    await fs.rename(theirs, path.join(base, 'worktree'));
    git(['clone', '-q', `file://${path.join(base, 'web.git')}`, theirs]);
    const text = Array.from({ length: 50 }, (_, index) => `line ${index}\n`).join('');
    await fs.writeFile(path.join(theirs, 'old.txt'), text);
    git(['add', '.'], theirs);
    const head = commit(theirs, 'a file');
    const blob = at(theirs, 'HEAD:old.txt');
    git(['mv', 'old.txt', 'new.txt'], theirs);
    await fs.appendFile(path.join(theirs, 'new.txt'), 'one more\n');
    git(['add', '.'], theirs);
    for (const [key, value] of [['remote.origin.promisor', 'true'], ['remote.origin.partialclonefilter', 'blob:none'], ['extensions.partialClone', 'origin']]) git(['config', key!, value!], theirs);
    await fs.rm(path.join(theirs, '.git/objects', blob.slice(0, 2), blob.slice(2)));
    vi.stubEnv('GIT_NO_LAZY_FETCH', '1');
    expect(git(['status', '--porcelain=v2'], theirs, true).status).not.toBe(0);
    vi.stubEnv('GIT_NO_LAZY_FETCH', undefined);
    const { web: compared } = (await status()).repos;
    expect(compared).toMatchObject({ parent: { branch: 'main', head, hasUncommittedChanges: true }, ahead: 0, behind: 1 });
    expect(compared).not.toHaveProperty('error');
  }, externalTimeout(60_000));

  it('knows that one commit is itself, also in a shallow repository', async () => {
    const mirror = path.resolve(ours, git(['rev-parse', '--git-common-dir'], ours).stdout.trim());
    await fs.writeFile(path.join(mirror, 'shallow'), `${at(ours)}\n`);
    expect((await status()).repos.web).toMatchObject({ ahead: 0, behind: 0, canFastForward: true, unpushed: 0 });
    commit(ours, 'child 1');
    expect((await status()).repos.web).toMatchObject({ ahead: null, behind: null, canFastForward: null, unpushed: null, reason: 'shallow-repository' });
  });

  it('gives no number of unpushed commits when the task branch of the child cannot be read', async () => {
    const start = at(ours);
    const tip = commit(ours, 'child 1', 'child 2');
    git(['checkout', '-q', '--detach', start], ours);
    const object = path.join(path.resolve(ours, git(['rev-parse', '--git-path', 'objects'], ours).stdout.trim()), tip.slice(0, 2), tip.slice(2));
    await fs.rename(object, path.join(base, 'object'));
    expect((await status()).repos.web).toMatchObject({ ahead: 0, behind: 0, canFastForward: true, unpushed: null, error: { reason: 'unreadable-branches', branches: [{ branch: await branchOf(child), cause: 'commit', status: 128 }] } });
    await fs.rename(path.join(base, 'object'), object);
    expect(await web()).toMatchObject({ ahead: 0, unpushed: 2 });
  });

  it('refuses what child return refuses, with the same code and message', async () => {
    const same = async (task: string, expected: Record<string, unknown>) => {
      const [compared, returned] = [await run('child', 'status', task), await run('child', 'return', task, '--path', 'current-task.md', '--dry-run')];
      expect(compared.error).toMatchObject(expected);
      expect({ ...compared, error: { ...compared.error, hint: undefined, message: compared.error.message.replace('child status', 'child return') } }).toEqual({ ...returned, error: { ...returned.error, hint: undefined } });
      return compared.error;
    };
    await same('nope', { code: 'CONFIG_ERROR', message: 'Task not found: nope' });
    expect((await same('main', { code: 'VALIDATION_ERROR', message: 'child status only works for child tasks.' })).hint).toBe('Pass a task created with betty child create.');
    // A task directory that is none of this root.
    const elsewhere = path.join(base, 'elsewhere');
    await fs.mkdir(path.join(elsewhere, 'context'), { recursive: true });
    await writeManifest(elsewhere, await readManifest(child));
    expect((await same(elsewhere, { message: 'The child must be an active task of this agent root.' })).hint).toContain('is not compared');
    // A parent whose manifest cannot be read is not known to be active.
    const manifest = path.join(parent, 'context/manifest.yaml');
    const text = await fs.readFile(manifest, 'utf8');
    await fs.writeFile(manifest, `${text}broken: [\n`);
    expect((await same('kid', { message: 'The parent task is not active.', details: { childRoot: child, parentId: parent.slice(-8) } })).hint).toContain('has checked out');
    await fs.writeFile(manifest, text);
    expect((await status(child)).parent.root).toBe(parent);
  });
});
