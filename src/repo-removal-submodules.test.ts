// remove-repo and the repositories of submodules. Deleting a checkout deletes them: a standalone clone keeps them in its
// own git dir, and a worktree in the mirror's record of the worktree. `git submodule status` stops at the first index
// gitlink that .gitmodules does not register and prints nothing for the gitlinks after it, so remove-repo reads them as
// end does (`submoduleRepositories`): every gitlink whose path holds a repository blocks, not forceable.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addBusinessRepo, git, initRoot, makeTempDir, readManifest, removeReposFromTask, resetTestDistribution, startTask, useFakeCheckoutProvider, writeRegistry
} from './testing/index.js';
import { externalTimeout } from './testing/external-timeout.js';

const schemaDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'docs', 'json-schemas');
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const schemaFile of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, schemaFile), 'utf8')), schemaFile);
}

function expectSchemaValid(label: string, value: unknown): void {
  const validate = ajv.getSchema('remove-repo-result.schema.json')!;
  if (!validate({ ok: true, command: 'remove-repo', data: value })) {
    throw new Error(`remove-repo-result.schema.json rejected ${label}: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

let base = '';
let root = '';
let sources = '';
let appSource = '';
let worktreeSource = '';
let remote = '';
let sub = '';

const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];
// Submodules come from local paths here, which Git refuses by default.
const allowFile = ['-c', 'protocol.file.allow=always'];

// The hint of the blocker for registered submodules.
const deinitHint = 'Push the submodules\' work, then run `git submodule deinit --all` in the checkout.';
const nonForceable = 'Resolve the non-forceable blockers in details.plan; --force does not override them.';

async function makeSource(name: string): Promise<string> {
  const repo = path.join(sources, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-q', '-b', 'main'], repo);
  git(['add', '-A'], repo);
  git([...identity, 'commit', '-q', '-m', 'init'], repo);
  return repo;
}

beforeEach(async () => {
  useFakeCheckoutProvider();
  base = await makeTempDir('betty-remove-submodules-');
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await initRoot(root);
  sub = await makeSource('sub');
  appSource = await makeSource('app-source');
  worktreeSource = await makeSource('repo-a');
  git([...allowFile, 'submodule', 'add', '--quiet', sub, 'libs/sub'], worktreeSource);
  git([...identity, 'commit', '-q', '-m', 'add the submodule'], worktreeSource);
  remote = path.join(sources, 'app.git');
  git(['clone', '--quiet', '--bare', appSource, remote]);
  await writeRegistry(root, {
    repos: {
      app: { local_path: appSource, git_url: `file://${remote}`, source_preference: 'git-url-first', base_ref: 'main', read_only: false },
      'repo-a': { local_path: worktreeSource, source_preference: 'local-first', base_ref: 'main', read_only: false }
    }
  });
  await addBusinessRepo(root, 'webapp', 'app', { type: 'fake', selectors: ['pkg-a'] });
});

afterEach(async () => {
  resetTestDistribution();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface Fixture {
  taskRoot: string;
  clone: string;
  worktree: string;
}

async function startFixture(slug: string): Promise<Fixture> {
  const started = await startTask(root, slug, ['repo-a'], {}, { deps: 'off', refreshLocal: false, businessRepoPairs: ['webapp/app'] });
  const taskRoot = started.taskRoot as string;
  const manifest = await readManifest(taskRoot);
  return { taskRoot, clone: path.join(taskRoot, manifest.repos.app.path), worktree: path.join(taskRoot, manifest.repos['repo-a'].path) };
}

/** Checks out the registered submodule `libs/sub` of a checkout. */
function initSubmodule(checkout: string): void {
  git([...allowFile, 'submodule', 'update', '--init', '--quiet', 'libs/sub'], checkout);
}

/** Adds a clone of `sub` at `gitlink` in the checkout and commits it as a gitlink that .gitmodules does not register. */
function embedRepository(checkout: string, gitlink: string): void {
  git(['clone', '--quiet', sub, path.join(checkout, gitlink)]);
  git(['add', gitlink], checkout);
  git([...identity, 'commit', '-q', '-m', `embed ${gitlink}`], checkout);
}

/** The line `git submodule status` prints for one registered submodule. */
function statusLine(checkout: string, submodule: string): string {
  const line = git(['submodule', 'status', '--', submodule], checkout).stdout.replace(/\n$/, '');
  expect(line).toMatch(new RegExp(`^ [0-9a-f]{40} ${submodule}( \\(.*\\))?$`));
  return line;
}

async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected remove-repo to refuse');
    },
    (error: unknown) => error
  );
}

function nonForceableBlockers(plan: { blockers: Array<{ forceable: boolean }> }): unknown[] {
  return plan.blockers.filter((blocker) => !blocker.forceable);
}

describe('remove-repo on a worktree with submodules that git submodule status does not list', () => {
  it('blocks on an initialized submodule sorted after an unregistered gitlink, and on the embedded repository, even with --force', async () => {
    const fixture = await startFixture('remove-hidden-submodule');
    initSubmodule(fixture.worktree);
    const line = statusLine(fixture.worktree, 'libs/sub');
    // `git submodule status` fails on `aaa`, which sorts first, and prints nothing for `libs/sub`.
    embedRepository(fixture.worktree, 'aaa');
    expect(git(['submodule', 'status', '--recursive'], fixture.worktree, true)).toMatchObject({ status: 128, stdout: '' });

    const hint = `${deinitHint} .gitmodules does not register aaa, so deinit leaves it: push the work in it, then move it out of the checkout and leave its directory empty.`;
    const blocker = { reason: 'submodules-initialized', forceable: false, count: 2, detail: ['aaa', line], hint };
    const dry = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
    expect(dry).toMatchObject({ hasBlock: true });
    expect(nonForceableBlockers((dry.plan as Record<string, any>)['repo-a'])).toEqual([blocker]);
    expectSchemaValid('dry run with a hidden submodule', dry);

    for (const force of [false, true]) {
      const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force }));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', message: 'Repository state blocks removal.' });
      expect(nonForceableBlockers(error.details.plan['repo-a'])).toEqual([blocker]);
      expect(error.hint).toBe(`${nonForceable} ${hint}`);
    }
    expect(existsSync(path.join(fixture.worktree, 'aaa', '.git'))).toBe(true);
    expect(existsSync(path.join(fixture.worktree, 'libs', 'sub', '.git'))).toBe(true);
    expect(existsSync(path.join(fixture.taskRoot, 'context', 'restore-points'))).toBe(false);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toContain('repo-a');

    // Following the hint clears both; the commit that embedded aaa is unpushed work, which --force keeps.
    git(['submodule', 'deinit', '--all', '--quiet'], fixture.worktree);
    await fs.rename(path.join(fixture.worktree, 'aaa'), path.join(base, 'aaa'));
    await fs.mkdir(path.join(fixture.worktree, 'aaa'));
    const done = await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    expect(done.removedRepos).toEqual(['repo-a']);
  }, externalTimeout(60_000));

  it('counts a repository put by hand at the path of a registered submodule that was never initialized, by its path', async () => {
    const fixture = await startFixture('remove-hand-cloned');
    await fs.rmdir(path.join(fixture.worktree, 'libs', 'sub'));
    git(['clone', '--quiet', sub, path.join(fixture.worktree, 'libs', 'sub')]);
    expect(git(['submodule', 'status', '--recursive'], fixture.worktree).stdout).toMatch(/^-[0-9a-f]{40} libs\/sub$/m);
    expect(git(['status', '--porcelain'], fixture.worktree).stdout).toBe('');

    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true }));
    expect(error.details.plan['repo-a'].blockers).toEqual([
      { reason: 'submodules-initialized', forceable: false, count: 1, detail: ['libs/sub'], hint: deinitHint }
    ]);
    expect(error.hint).toBe(`${nonForceable} ${deinitHint}`);
  }, externalTimeout(60_000));

  it('lists the submodules nested in a registered one by the lines Git prints, whether or not an unregistered gitlink hides them', async () => {
    const deep = await makeSource('deep');
    const outer = await makeSource('outer');
    git([...allowFile, 'submodule', 'add', '--quiet', deep, 'deep'], outer);
    git([...identity, 'commit', '-q', '-m', 'add deep'], outer);
    git([...allowFile, 'submodule', 'add', '--quiet', outer, 'libs/outer'], worktreeSource);
    git([...identity, 'commit', '-q', '-m', 'add outer'], worktreeSource);
    const fixture = await startFixture('remove-nested-submodule');
    git([...allowFile, 'submodule', 'update', '--init', '--recursive', '--quiet', 'libs/outer'], fixture.worktree);

    // Every gitlink is registered: the lines of `git submodule status --recursive`.
    // (`libs/sub` of the fixture is registered and never initialized: Git marks its line '-', and it holds no repository.)
    const lines = git(['submodule', 'status', '--recursive'], fixture.worktree).stdout.split('\n').filter((line) => line !== '' && !line.startsWith('-'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^ [0-9a-f]{40} libs\/outer( \(.*\))?$/);
    expect(lines[1]).toMatch(/^ [0-9a-f]{40} libs\/outer\/deep( \(.*\))?$/);
    const plain = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true }));
    expect(plain.details.plan['repo-a'].blockers).toEqual([
      { reason: 'submodules-initialized', forceable: false, count: 2, detail: lines, hint: deinitHint }
    ]);

    // An unregistered gitlink sorted first hides both from `git submodule status`: they are read with a run for their path.
    embedRepository(fixture.worktree, 'aaa');
    expect(git(['submodule', 'status', '--recursive'], fixture.worktree, true)).toMatchObject({ status: 128, stdout: '' });
    const hidden = await caught(removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true }));
    expect(nonForceableBlockers(hidden.details.plan['repo-a'])).toEqual([
      {
        reason: 'submodules-initialized',
        forceable: false,
        count: 3,
        detail: ['aaa', ...lines],
        hint: `${deinitHint} .gitmodules does not register aaa, so deinit leaves it: push the work in it, then move it out of the checkout and leave its directory empty.`
      }
    ]);
    expect(existsSync(path.join(fixture.worktree, 'libs', 'outer', 'deep', '.git'))).toBe(true);
  }, externalTimeout(60_000));

  it('blocks with git-ls-files-failed, not forceable, when Git cannot list the index, and still names what git submodule status lists', async () => {
    const fixture = await startFixture('remove-ls-files-failed');
    initSubmodule(fixture.worktree);
    const line = statusLine(fixture.worktree, 'libs/sub');
    vi.resetModules();
    vi.doMock('./shell.js', async () => {
      const actual = await vi.importActual<typeof import('./shell.js')>('./shell.js');
      return {
        ...actual,
        run: vi.fn((command: string, args: string[], options?: Parameters<typeof actual.run>[2]) =>
          command === 'git' && args[0] === 'ls-files' && options?.cwd === fixture.worktree
            ? { stdout: 'partial', stderr: 'fatal: simulated index failure', status: 128 }
            : actual.run(command, args, options))
      };
    });
    try {
      const testing = await import('./testing/index.js');
      testing.useFakeCheckoutProvider();
      const failed = { reason: 'git-ls-files-failed', forceable: false, detail: { command: 'git ls-files --stage -z', status: 128, stderr: 'fatal: simulated index failure' } };
      const submodules = { reason: 'submodules-initialized', forceable: false, count: 1, detail: [line], hint: deinitHint };
      const dry = await testing.removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { dryRun: true });
      expect((dry.plan as Record<string, any>)['repo-a'].blockers).toEqual([failed, submodules]);
      expectSchemaValid('dry run with a failed git ls-files', dry);

      // Without initialized submodules the failure blocks alone, also with --force.
      git(['submodule', 'deinit', '--all', '--quiet'], fixture.worktree);
      const error = await caught(testing.removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true }));
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { requiresForce: false } });
      expect(error.details.plan['repo-a'].blockers).toEqual([failed]);
      expect(error.hint).toBe(nonForceable);
    } finally {
      vi.doUnmock('./shell.js');
      vi.resetModules();
    }
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toContain('repo-a');
  }, externalTimeout(60_000));
});

describe('remove-repo on a standalone clone with gitlinks that .gitmodules does not register', () => {
  it('names them by path and gives no deinit sentence when nothing is registered; --force does not pass', async () => {
    const fixture = await startFixture('remove-clone-unregistered');
    embedRepository(fixture.clone, 'nested');
    embedRepository(fixture.clone, 'other');
    const hint = '.gitmodules does not register nested and other, so deinit leaves them: push the work in each one, then move them out of the checkout and leave their directories empty.';
    const blocker = { reason: 'submodules-initialized', forceable: false, count: 2, detail: ['nested', 'other'], hint };
    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['app'], { force: true }));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { requiresForce: true } });
    expect(nonForceableBlockers(error.details.plan.app)).toEqual([blocker]);
    expect(error.hint).toBe(`${nonForceable} ${hint}`);
    expect(existsSync(path.join(fixture.clone, 'nested', '.git'))).toBe(true);
    expect(Object.keys((await readManifest(fixture.taskRoot)).repos)).toContain('app');
  }, externalTimeout(60_000));

  it('joins three unregistered paths with commas and an and', async () => {
    const fixture = await startFixture('remove-clone-three-unregistered');
    for (const gitlink of ['one', 'two', 'three']) {
      embedRepository(fixture.clone, gitlink);
    }
    const error = await caught(removeReposFromTask(root, fixture.taskRoot, ['app'], { force: true }));
    expect(nonForceableBlockers(error.details.plan.app)).toEqual([
      {
        reason: 'submodules-initialized',
        forceable: false,
        count: 3,
        detail: ['one', 'three', 'two'],
        hint: '.gitmodules does not register one, three and two, so deinit leaves them: push the work in each one, then move them out of the checkout and leave their directories empty.'
      }
    ]);
  }, externalTimeout(60_000));
});
