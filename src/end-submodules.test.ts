// end and the repositories of initialized submodules. Teardown deletes them with every checkout it removes: a standalone
// clone keeps them in its own git dir, and a linked worktree (a core one, or a provider's worktree of the shared mirror)
// in the mirror's record of the worktree, `<mirror>/worktrees/<name>/modules/`, which `git worktree prune` deletes once
// the task root is renamed. The superproject's `git status` only sees a submodule that is dirty or whose HEAD moved, so
// end blocks on them for every kind of checkout it removes, as remove-repo does.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  endTask, git, initRoot, readManifest, repoWorkingPath, resetTestDistribution, run, startTask, useDistribution, useFakeCheckoutProvider, writeRegistry,
  addBusinessRepo, makeTempDir
} from './testing/index.js';
import { externalTimeout } from './testing/external-timeout.js';

const schemaDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'docs', 'json-schemas');
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const schemaFile of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, schemaFile), 'utf8')), schemaFile);
}

function expectSchemaValid(label: string, value: unknown): void {
  const validate = ajv.getSchema('end-result.schema.json')!;
  if (!validate(value)) {
    throw new Error(`end-result.schema.json rejected ${label}: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

function expectErrorSchemaValid(label: string, error: any): void {
  const validate = ajv.getSchema('command-result.schema.json')!;
  const envelope = { ok: false, command: 'end', error: { code: error.code, message: error.message, hint: error.hint, details: error.details } };
  if (!validate(envelope)) {
    throw new Error(`command-result.schema.json rejected ${label}: ${JSON.stringify(validate.errors, null, 2)}`);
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

async function makeSource(name: string): Promise<string> {
  const repo = path.join(sources, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-q', '-b', 'main'], repo);
  git(['add', '-A'], repo);
  git([...identity, 'commit', '-q', '-m', 'init'], repo);
  return repo;
}

/** Registers `sub` as the submodule `libs/sub` of `source` and commits it. */
function addSubmodule(source: string): void {
  git([...allowFile, 'submodule', 'add', '--quiet', sub, 'libs/sub'], source);
  git([...identity, 'commit', '-q', '-m', 'add the submodule'], source);
}

beforeEach(async () => {
  useFakeCheckoutProvider();
  base = await makeTempDir('chora-end-submodules-');
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
  sub = await makeSource('sub');
  appSource = await makeSource('app-source');
  worktreeSource = await makeSource('repo-a');
  addSubmodule(worktreeSource);
  remote = path.join(sources, 'app.git');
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
  task: string;
  clone: string;
  worktree: string;
  mirror: string;
}

async function startFixture(slug: string): Promise<Fixture> {
  // The provider's clone is made from the remote, which gets the app source as it is now.
  if (!existsSync(remote)) {
    git(['clone', '--quiet', '--bare', appSource, remote]);
  }
  const started = await startTask(root, slug, ['repo-a'], {}, { deps: 'off', refreshLocal: false, businessRepoPairs: ['webapp/app'] });
  const taskRoot = started.taskRoot as string;
  const manifest = await readManifest(taskRoot);
  return {
    taskRoot,
    task: path.basename(taskRoot),
    clone: path.join(taskRoot, manifest.repos.app.path),
    worktree: path.join(taskRoot, manifest.repos['repo-a'].path),
    mirror: manifest.repos['repo-a'].cache
  };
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

/** Stops a merge on a conflict of the gitlink `libs/sub`: both sides move it to commits the submodule does not have. */
function conflictOnGitlink(checkout: string): void {
  const branch = git(['symbolic-ref', '--short', 'HEAD'], checkout).stdout.trim();
  // Worktrees of one mirror share its branches.
  const side = `${branch}-side`;
  git(['checkout', '-q', '-b', side], checkout);
  git(['update-index', '--cacheinfo', `160000,${'2'.repeat(40)},libs/sub`], checkout);
  git([...identity, 'commit', '-q', '-m', 'move the submodule on side'], checkout);
  git(['checkout', '-q', branch], checkout);
  git(['update-index', '--cacheinfo', `160000,${'3'.repeat(40)},libs/sub`], checkout);
  git([...identity, 'commit', '-q', '-m', 'move the submodule on the task branch'], checkout);
  expect(git([...identity, 'merge', '-q', side], checkout, true).status).not.toBe(0);
  expect(git(['submodule', 'status', '--recursive'], checkout).stdout).toMatch(/^U0{40} libs\/sub$/m);
}

async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('expected end --execute to refuse');
    },
    (error: unknown) => error
  );
}

/** The `git ...` commands of a hint, as printed between backticks. */
function hintedGitCommands(hint: string): string[] {
  return [...hint.matchAll(/`(git [^`]+)`/g)].map((match) => match[1]!);
}

/** Runs a hinted command through a POSIX shell exactly as printed. */
function runAsPrinted(command: string): void {
  const result = run('sh', ['-c', command]);
  expect(result.status, `${command}\n${result.stderr}`).toBe(0);
}

const cleanPlan = { block: [], archive: [], delete: [], unpushed: [], errors: [] };

const refusedHint = 'Commit, discard, export patches, or repair unreadable repos before end --execute.';

function worktreeHint(name: string, checkout: string, paths: string): string {
  return `end removes the worktree of ${name} with the repositories of its initialized submodules (${paths}). ` +
    'Git keeps a submodule\'s repository in the mirror\'s record of this worktree, which goes when the worktree is pruned. ' +
    'Push the work in each one first: deinit keeps the repository in that record, where end no longer checks it. ' +
    `Then run \`git -C ${checkout} submodule deinit --all\`.`;
}

describe('end on a worktree with initialized submodules', () => {
  it('blocks on the submodule repositories in the mirror\'s record of the worktree, says so, and ends once they are deinitialized', async () => {
    const fixture = await startFixture('end-worktree-submodule');
    // A registered submodule that is not checked out holds no repository: nothing blocks.
    const before = await endTask(root, fixture.taskRoot, false);
    expect((before.plan as Record<string, any>)['repo-a']).toEqual(cleanPlan);

    initSubmodule(fixture.worktree);
    // Git keeps the submodule's repository in the mirror's record of this worktree, not in the task.
    const modules = path.resolve(fixture.worktree, git(['rev-parse', '--git-path', 'modules'], fixture.worktree).stdout.trim());
    expect(path.dirname(path.dirname(modules))).toBe(path.join(fixture.mirror, 'worktrees'));
    expect(existsSync(path.join(modules, 'libs', 'sub', 'HEAD'))).toBe(true);
    // A commit made in the submodule and not pushed from there leaves the superproject's status clean once the
    // superproject records it, which is the work end would lose.
    git([...identity, 'commit', '-q', '--allow-empty', '-m', 'work in the submodule'], path.join(fixture.worktree, 'libs', 'sub'));
    git(['add', 'libs/sub'], fixture.worktree);
    git([...identity, 'commit', '-q', '-m', 'record the submodule work'], fixture.worktree);
    expect(git(['status', '--porcelain'], fixture.worktree).stdout).toBe('');

    const hint = worktreeHint('repo-a', fixture.worktree, 'libs/sub');
    const dry = await endTask(root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    expect((dry.plan as Record<string, any>)['repo-a']).toEqual({
      ...cleanPlan,
      block: ['<submodules-initialized>'],
      unpushed: [expect.objectContaining({ subject: 'record the submodule work' })],
      errors: [{ reason: 'submodules-initialized', paths: ['libs/sub'], hint }]
    });
    expect((dry.plan as Record<string, any>).app).toEqual(cleanPlan);
    expectSchemaValid('end dry-run with worktree submodules', { ok: true, command: 'end', data: dry });

    // --execute refuses on what the dry run showed, with the same plan, whatever flags it is given.
    for (const options of [{}, { archiveUntracked: true, archiveUnpushed: true }]) {
      const refused = await caught(endTask(root, fixture.taskRoot, true, { ...options, reclaim: 'sync' }));
      expect(refused).toMatchObject({ code: 'BLOCKING_STATE', message: 'Task has blocking repository state.' });
      expect(refused.hint).toBe(`${refusedHint} ${hint}`);
      expect(refused.details.plan['repo-a']).toEqual((dry.plan as Record<string, any>)['repo-a']);
      expectErrorSchemaValid('end refused for worktree submodules', refused);
    }
    expect(existsSync(path.join(modules, 'libs', 'sub', 'HEAD'))).toBe(true);

    const [deinit] = hintedGitCommands(hint);
    expect(deinit).toBe(`git -C ${fixture.worktree} submodule deinit --all`);
    runAsPrinted(deinit!);
    const ended = await endTask(root, fixture.taskRoot, true, { archiveUnpushed: true, reclaim: 'sync' });
    expect(ended).toMatchObject({ dryRun: false, removedTaskRoot: fixture.taskRoot });
    // The prune deleted the worktree's record with the repository deinit kept there, as the hint says.
    expect(existsSync(path.dirname(path.dirname(modules)))).toBe(false);
  }, externalTimeout(60_000));

  it('names a repository that .gitmodules does not register, and a registered submodule that it hides from git submodule status', async () => {
    const fixture = await startFixture('end-worktree-unregistered');
    initSubmodule(fixture.worktree);
    // `git submodule status` fails on `aaa`, which sorts first, and prints nothing for `libs/sub`.
    embedRepository(fixture.worktree, 'aaa');
    expect(git(['submodule', 'status', '--recursive'], fixture.worktree, true)).toMatchObject({ status: 128, stdout: '' });
    expect(git(['status', '--porcelain'], fixture.worktree).stdout).toBe('');

    const hint = `${worktreeHint('repo-a', fixture.worktree, 'aaa, libs/sub')} ` +
      '.gitmodules does not register aaa, so deinit leaves it: push the work in it, then move it out of the worktree and leave its directory empty.';
    const dry = await endTask(root, fixture.taskRoot, false);
    const plan = (dry.plan as Record<string, any>)['repo-a'];
    expect(plan.block).toEqual(['<submodules-initialized>']);
    expect(plan.errors).toEqual([{ reason: 'submodules-initialized', paths: ['aaa', 'libs/sub'], hint }]);
    expectSchemaValid('end dry-run with an unregistered gitlink', { ok: true, command: 'end', data: dry });

    // Following the hint clears both.
    runAsPrinted(hintedGitCommands(hint)[0]!);
    await fs.rename(path.join(fixture.worktree, 'aaa'), path.join(base, 'aaa'));
    await fs.mkdir(path.join(fixture.worktree, 'aaa'));
    const cleared = await endTask(root, fixture.taskRoot, false);
    expect((cleared.plan as Record<string, any>)['repo-a']).toMatchObject({ block: [], errors: [] });
  }, externalTimeout(60_000));

  it('counts a conflicted submodule only when its path holds a repository; the unmerged entry blocks either way', async () => {
    const never = await startFixture('end-worktree-conflict-never');
    conflictOnGitlink(never.worktree);
    const unpopulated = await endTask(root, never.taskRoot, false);
    expect(unpopulated).toMatchObject({ hasBlock: true });
    expect((unpopulated.plan as Record<string, any>)['repo-a']).toMatchObject({ block: ['libs/sub'], errors: [] });
    const refused = await caught(endTask(root, never.taskRoot, true, { reclaim: 'sync' }));
    expect(refused.hint).toBe(refusedHint);

    const checkedOut = await startFixture('end-worktree-conflict-checked-out');
    initSubmodule(checkedOut.worktree);
    conflictOnGitlink(checkedOut.worktree);
    const populated = await endTask(root, checkedOut.taskRoot, false);
    expect((populated.plan as Record<string, any>)['repo-a']).toMatchObject({
      block: ['libs/sub', '<submodules-initialized>'],
      errors: [{ reason: 'submodules-initialized', paths: ['libs/sub'], hint: worktreeHint('repo-a', checkedOut.worktree, 'libs/sub') }]
    });
  }, externalTimeout(60_000));

  it('lists the nested submodules of a checked-out one, and the hinted deinit clears them with it', async () => {
    const deep = await makeSource('deep');
    const outer = await makeSource('outer');
    git([...allowFile, 'submodule', 'add', '--quiet', deep, 'deep'], outer);
    git([...identity, 'commit', '-q', '-m', 'add deep'], outer);
    git([...allowFile, 'submodule', 'add', '--quiet', outer, 'libs/outer'], worktreeSource);
    git([...identity, 'commit', '-q', '-m', 'add outer'], worktreeSource);
    const fixture = await startFixture('end-worktree-nested');
    git([...allowFile, 'submodule', 'update', '--init', '--recursive', '--quiet', 'libs/outer'], fixture.worktree);
    expect(git(['status', '--porcelain'], fixture.worktree).stdout).toBe('');

    const hint = worktreeHint('repo-a', fixture.worktree, 'libs/outer, libs/outer/deep');
    const dry = await endTask(root, fixture.taskRoot, false);
    expect((dry.plan as Record<string, any>)['repo-a']).toEqual({
      ...cleanPlan,
      block: ['<submodules-initialized>'],
      errors: [{ reason: 'submodules-initialized', paths: ['libs/outer', 'libs/outer/deep'], hint }]
    });

    // `deinit --all` is not recursive, but clearing the outer submodule's directory takes the nested one with it.
    runAsPrinted(hintedGitCommands(hint)[0]!);
    const cleared = await endTask(root, fixture.taskRoot, false);
    expect(cleared).toMatchObject({ hasBlock: false });
    expect((cleared.plan as Record<string, any>)['repo-a']).toEqual(cleanPlan);
  }, externalTimeout(60_000));

  it('lists the nested submodules of a registered one that an unregistered gitlink hides, and tells registration from .gitmodules', async () => {
    const deep = await makeSource('deep');
    const outer = await makeSource('outer');
    git([...allowFile, 'submodule', 'add', '--quiet', deep, 'deep'], outer);
    git([...identity, 'commit', '-q', '-m', 'add deep'], outer);
    git([...allowFile, 'submodule', 'add', '--quiet', outer, 'libs/outer'], worktreeSource);
    git([...identity, 'commit', '-q', '-m', 'add outer'], worktreeSource);
    const fixture = await startFixture('end-worktree-hidden-nested');
    git([...allowFile, 'submodule', 'update', '--init', '--recursive', '--quiet', 'libs/outer'], fixture.worktree);
    // `git submodule status` fails on `aaa`, which sorts first, and prints nothing for `libs/outer` and what it holds.
    embedRepository(fixture.worktree, 'aaa');
    expect(git(['submodule', 'status', '--recursive'], fixture.worktree, true)).toMatchObject({ status: 128, stdout: '' });
    expect(git(['status', '--porcelain'], fixture.worktree).stdout).toBe('');

    const unregisteredAaa = '.gitmodules does not register aaa, so deinit leaves it: push the work in it, then move it out of the worktree and leave its directory empty.';
    const hint = `${worktreeHint('repo-a', fixture.worktree, 'aaa, libs/outer, libs/outer/deep')} ${unregisteredAaa}`;
    const dry = await endTask(root, fixture.taskRoot, false);
    expect((dry.plan as Record<string, any>)['repo-a']).toMatchObject({
      block: ['<submodules-initialized>'],
      errors: [{ reason: 'submodules-initialized', paths: ['aaa', 'libs/outer', 'libs/outer/deep'], hint }]
    });

    // A run of `git submodule status` for one path that fails does not make a path that .gitmodules registers count as
    // unregistered: the hint still gives the deinit command, and names only aaa as left by deinit.
    vi.resetModules();
    vi.doMock('./shell.js', async () => {
      const actual = await vi.importActual<typeof import('./shell.js')>('./shell.js');
      return {
        ...actual,
        git: vi.fn((args: string[], cwd?: string, allowFailure?: boolean) =>
          args[0] === 'submodule' && args.includes(':(literal)libs/outer')
            ? { stdout: '', stderr: 'fatal: simulated failure', status: 128 }
            : actual.git(args, cwd, allowFailure))
      };
    });
    try {
      const testing = await import('./testing/index.js');
      testing.useFakeCheckoutProvider();
      const failing = await testing.endTask(root, fixture.taskRoot, false);
      expect((failing.plan as Record<string, any>)['repo-a'].errors).toEqual([
        { reason: 'submodules-initialized', paths: ['aaa', 'libs/outer'], hint: `${worktreeHint('repo-a', fixture.worktree, 'aaa, libs/outer')} ${unregisteredAaa}` }
      ]);
    } finally {
      vi.doUnmock('./shell.js');
      vi.resetModules();
    }

    // Following the hint clears all three.
    runAsPrinted(hintedGitCommands(hint)[0]!);
    await fs.rename(path.join(fixture.worktree, 'aaa'), path.join(base, 'aaa'));
    await fs.mkdir(path.join(fixture.worktree, 'aaa'));
    const cleared = await endTask(root, fixture.taskRoot, false);
    expect((cleared.plan as Record<string, any>)['repo-a']).toMatchObject({ block: [], errors: [] });
  }, externalTimeout(60_000));

  it('blocks with <git-ls-files-failed> when Git cannot list the index, in the dry run and in the final check after archival', async () => {
    const fixture = await startFixture('end-worktree-ls-files-failed');
    initSubmodule(fixture.worktree);
    await fs.writeFile(path.join(fixture.worktree, 'notes.txt'), 'protected\n');
    let listings = 0;
    let failFrom = 1;
    const failure = { command: 'git ls-files --stage -z', status: 128, stderr: 'fatal: simulated index failure', stdout: '' };
    vi.resetModules();
    vi.doMock('./shell.js', async () => {
      const actual = await vi.importActual<typeof import('./shell.js')>('./shell.js');
      return {
        ...actual,
        run: vi.fn((command: string, args: string[], options?: Parameters<typeof actual.run>[2]) => {
          if (command === 'git' && args[0] === 'ls-files' && options?.cwd === fixture.worktree && ++listings >= failFrom) {
            expect(options.allowFailure).toBe(true);
            return { stdout: '', stderr: failure.stderr, status: failure.status };
          }
          return actual.run(command, args, options);
        })
      };
    });
    try {
      const testing = await import('./testing/index.js');
      testing.useFakeCheckoutProvider();
      // The paths that git submodule status lists are still named.
      const dry = await testing.endTask(root, fixture.taskRoot, false);
      expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
      expect((dry.plan as Record<string, any>)['repo-a']).toEqual({
        ...cleanPlan,
        block: ['<git-ls-files-failed>', '<submodules-initialized>'],
        archive: ['notes.txt'],
        errors: [failure, { reason: 'submodules-initialized', paths: ['libs/sub'], hint: worktreeHint('repo-a', fixture.worktree, 'libs/sub') }]
      });
      expectSchemaValid('end dry-run with a failed git ls-files', { ok: true, command: 'end', data: dry });

      // Once the submodule is deinitialized, only a failure in the final check after archival blocks: end puts the
      // moved protected file back and keeps the task.
      git(['submodule', 'deinit', '--all', '--quiet'], fixture.worktree);
      listings = 0;
      failFrom = 3;
      const error = await caught(testing.endTask(root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
      expect(listings).toBe(3);
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', message: 'Task state changed during teardown.' });
      expect(error.details.plan['repo-a']).toMatchObject({ block: ['<git-ls-files-failed>'], errors: [failure] });
      expectErrorSchemaValid('end refused for a failed git ls-files in the final check', error);
    } finally {
      vi.doUnmock('./shell.js');
      vi.resetModules();
    }
    expect(readFileSync(path.join(fixture.worktree, 'notes.txt'), 'utf8')).toBe('protected\n');
    await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
  }, externalTimeout(60_000));

  it('counts a repository put by hand at the path of a registered submodule that was never initialized', async () => {
    const fixture = await startFixture('end-worktree-hand-cloned');
    // The directory Git left for the uninitialized submodule now holds a clone at the recorded commit: git submodule
    // status marks it '-' and the superproject's status is clean, but the prune would delete its repository after it
    // is absorbed, and teardown deletes it with the task root before that.
    await fs.rmdir(path.join(fixture.worktree, 'libs', 'sub'));
    git(['clone', '--quiet', sub, path.join(fixture.worktree, 'libs', 'sub')]);
    expect(git(['submodule', 'status', '--recursive'], fixture.worktree).stdout).toMatch(/^-[0-9a-f]{40} libs\/sub$/m);
    expect(git(['status', '--porcelain'], fixture.worktree).stdout).toBe('');

    // It is registered, so the hint gives the deinit command, and deinit (which absorbs its .git directory first) clears it.
    const hint = worktreeHint('repo-a', fixture.worktree, 'libs/sub');
    const dry = await endTask(root, fixture.taskRoot, false);
    expect((dry.plan as Record<string, any>)['repo-a']).toEqual({
      ...cleanPlan,
      block: ['<submodules-initialized>'],
      errors: [{ reason: 'submodules-initialized', paths: ['libs/sub'], hint }]
    });
    runAsPrinted(hintedGitCommands(hint)[0]!);
    const cleared = await endTask(root, fixture.taskRoot, false);
    expect((cleared.plan as Record<string, any>)['repo-a']).toEqual(cleanPlan);
  }, externalTimeout(60_000));

  it('refuses when a submodule is initialized after the plan under the operation lock, and keeps the task', async () => {
    const fixture = await startFixture('end-worktree-submodule-race');
    let statusCalls = 0;
    vi.resetModules();
    vi.doMock('./shell.js', async () => {
      const actual = await vi.importActual<typeof import('./shell.js')>('./shell.js');
      return {
        ...actual,
        git: vi.fn((args: string[], cwd?: string, allowFailure?: boolean) => {
          // The plan of endTask and the plan under the operation lock have read the worktree; the third status is the
          // final check after archival.
          if (args[0] === 'status' && cwd === fixture.worktree && ++statusCalls === 3) {
            actual.git([...allowFile, 'submodule', 'update', '--init', '--quiet', 'libs/sub'], fixture.worktree);
          }
          return actual.git(args, cwd, allowFailure);
        })
      };
    });
    try {
      // A fresh module graph has its own distribution, so the fake provider is registered in it again.
      const testing = await import('./testing/index.js');
      testing.useFakeCheckoutProvider();
      const error = await caught(testing.endTask(root, fixture.taskRoot, true, { reclaim: 'sync' }));
      expect(statusCalls).toBe(3);
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: 'Task state changed during teardown.' });
      expect(error.details.plan['repo-a']).toMatchObject({
        block: ['<submodules-initialized>'],
        errors: [{ reason: 'submodules-initialized', paths: ['libs/sub'] }]
      });
      expectErrorSchemaValid('end refused for a submodule initialized during teardown', error);
    } finally {
      vi.doUnmock('./shell.js');
      vi.resetModules();
    }
    await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    expect(existsSync(path.join(fixture.worktree, 'libs', 'sub', '.git'))).toBe(true);
  }, externalTimeout(60_000));
});

describe('end on a standalone clone with gitlinks that .gitmodules does not register', () => {
  it('names them, says that deinit leaves them, and gives no deinit command when nothing else is registered', async () => {
    const fixture = await startFixture('end-clone-unregistered');
    embedRepository(fixture.clone, 'nested');
    embedRepository(fixture.clone, 'other');
    const hint = 'end deletes the clone of app with the repositories of its initialized submodules (nested, other). ' +
      '.gitmodules does not register nested and other, so deinit leaves them: push the work in each one, then move them out of the clone and leave their directories empty.';
    const dry = await endTask(root, fixture.taskRoot, false);
    expect((dry.plan as Record<string, any>).app).toMatchObject({
      block: ['<submodules-initialized>'],
      errors: [{ reason: 'submodules-initialized', paths: ['nested', 'other'], hint }]
    });
    const refused = await caught(endTask(root, fixture.taskRoot, true, { reclaim: 'sync' }));
    expect(refused.hint).toBe(`${refusedHint} ${hint}`);
  }, externalTimeout(60_000));

  it('names an unregistered gitlink sorted after a registered submodule, with the deinit command and what deinit leaves', async () => {
    addSubmodule(appSource);
    const fixture = await startFixture('end-clone-mixed');
    initSubmodule(fixture.clone);
    embedRepository(fixture.clone, 'zzz');
    expect(git(['submodule', 'status', '--recursive'], fixture.clone, true).status).not.toBe(0);
    expect(git(['status', '--porcelain'], fixture.clone).stdout).toBe('');

    const hint = 'end deletes the clone of app with the repositories of its initialized submodules (libs/sub, zzz). ' +
      'Push the work in each one first: deinit keeps a submodule\'s repository inside the clone, where end no longer checks it. ' +
      `Then run \`git -C ${fixture.clone} submodule deinit --all\`. ` +
      '.gitmodules does not register zzz, so deinit leaves it: push the work in it, then move it out of the clone and leave its directory empty.';
    const dry = await endTask(root, fixture.taskRoot, false);
    expect((dry.plan as Record<string, any>).app).toMatchObject({
      block: ['<submodules-initialized>'],
      errors: [{ reason: 'submodules-initialized', paths: ['libs/sub', 'zzz'], hint }]
    });
    const refused = await caught(endTask(root, fixture.taskRoot, true, { archiveUnpushed: true, reclaim: 'sync' }));
    expect(refused).toMatchObject({ code: 'BLOCKING_STATE', message: 'Task has blocking repository state.' });
    expect(refused.hint).toBe(`${refusedHint} ${hint}`);

    // Following the hint clears both.
    runAsPrinted(hintedGitCommands(hint)[0]!);
    await fs.rename(path.join(fixture.clone, 'zzz'), path.join(base, 'zzz'));
    await fs.mkdir(path.join(fixture.clone, 'zzz'));
    const cleared = await endTask(root, fixture.taskRoot, false);
    expect((cleared.plan as Record<string, any>).app).toMatchObject({ block: [], errors: [] });
  }, externalTimeout(60_000));
});

describe('end on a source-backed repo (dangerously-cursor-source)', () => {
  it('does not check the submodules of the source checkout, which end does not remove', async () => {
    const started = await startTask(root, 'end-source-submodule', ['repo-a'], {}, { deps: 'off', refreshLocal: false, repoBackend: 'dangerously-cursor-source' });
    const taskRoot = started.taskRoot as string;
    const manifest = await readManifest(taskRoot);
    const checkout = repoWorkingPath(taskRoot, manifest.repos['repo-a']);
    expect(checkout).toBe(worktreeSource);
    initSubmodule(checkout);
    expect(existsSync(path.join(checkout, 'libs', 'sub', '.git'))).toBe(true);

    const dry = await endTask(root, taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: false });
    expect((dry.plan as Record<string, any>)['repo-a']).toEqual(cleanPlan);
  }, externalTimeout(60_000));
});

describe('end on a provider checkout that is a worktree of the shared mirror (usesMirror: true)', () => {
  it('blocks on its initialized submodules with the worktree hint, also when no loaded plugin provides its type', async () => {
    // Another task's full checkout of the same registry repo creates the shared mirror.
    addSubmodule(appSource);
    git(['clone', '--quiet', '--bare', appSource, remote]);
    await startTask(root, 'mirror-other', ['app'], {}, { deps: 'off', refreshLocal: false });
    useFakeCheckoutProvider({
      usesMirror: true,
      restore: undefined,
      provision({ repo, repoPath }) {
        git(['--git-dir', repo.cache, 'worktree', 'add', '-q', '-b', repo.task_branch, repoPath, repo.base_ref]);
        git(['config', '--worktree', 'core.bare', 'false'], repoPath);
        git(['config', '--worktree', 'remote.origin.url', repo.source.git_url as string], repoPath);
        git(['config', '--worktree', 'core.fakeSelection', 'pkg-a'], repoPath);
        return { baseSha: git(['rev-parse', 'HEAD'], repoPath).stdout.trim(), fetchStatus: 'fake' };
      }
    });
    const fixture = await startFixture('end-mirror-provider-submodule');
    expect(git(['rev-parse', '--git-dir'], fixture.clone).stdout.trim()).not.toBe(git(['rev-parse', '--git-common-dir'], fixture.clone).stdout.trim());
    initSubmodule(fixture.clone);

    const expected = {
      ...cleanPlan,
      block: ['<submodules-initialized>'],
      errors: [{ reason: 'submodules-initialized', paths: ['libs/sub'], hint: worktreeHint('app', fixture.clone, 'libs/sub') }]
    };
    const dry = await endTask(root, fixture.taskRoot, false);
    expect((dry.plan as Record<string, any>).app).toEqual(expected);
    useDistribution({ plugins: [] });
    const unloaded = await endTask(root, fixture.taskRoot, false);
    expect((unloaded.plan as Record<string, any>).app).toEqual(expected);
  }, externalTimeout(60_000));
});
