// end on a repository that is a standalone clone made by a checkout provider (the fake provider of
// `@reunion-labs/betty/testing`): the clone is deleted whole, so its other local branches, its stash entries and the
// repositories of its initialized submodules are deleted with it. end protects them as remove-repo does.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addBusinessRepo, endTask, git, initRoot, readManifest, removeReposFromTask, resetTestDistribution, rootPaths, run, runCli, startTask, useDistribution,
  useFakeCheckoutProvider, writeRegistry, makeTempDir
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
let liveSource = '';
let remote = '';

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

beforeEach(async () => {
  useFakeCheckoutProvider();
  base = await makeTempDir('betty-end-clone-');
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await initRoot(root);
  liveSource = await makeSource('live-source');
  const plainSource = await makeSource('repo-a');
  remote = path.join(sources, 'app.git');
  git(['clone', '--quiet', '--bare', liveSource, remote]);
  await writeRegistry(root, {
    repos: {
      app: { local_path: liveSource, git_url: `file://${remote}`, source_preference: 'git-url-first', base_ref: 'main', read_only: false },
      'repo-a': { local_path: plainSource, source_preference: 'local-first', base_ref: 'main', read_only: false }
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
  taskBranch: string;
}

async function startClone(slug: string): Promise<Fixture> {
  const started = await startTask(root, slug, ['repo-a'], {}, { deps: 'off', refreshLocal: false, businessRepoPairs: ['webapp/app'] });
  const taskRoot = started.taskRoot as string;
  const manifest = await readManifest(taskRoot);
  return {
    taskRoot,
    task: path.basename(taskRoot),
    clone: path.join(taskRoot, manifest.repos.app.path),
    worktree: path.join(taskRoot, manifest.repos['repo-a'].path),
    taskBranch: manifest.repos.app.task_branch
  };
}

function commitFile(repoPath: string, file: string, subject: string): string {
  writeFileSync(path.join(repoPath, file), `${subject}\n`);
  git(['add', file], repoPath);
  git([...identity, 'commit', '-q', '-m', subject], repoPath);
  return git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
}

function stash(repoPath: string, file: string): void {
  writeFileSync(path.join(repoPath, file), 'work in progress\n');
  git([...identity, 'stash', 'push', '-q', '--include-untracked', '-m', `wip ${file}`], repoPath);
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

/** The CLI commands of a hint, as printed between backticks, as argument lists. */
function hintedBettyCommands(hint: string): string[][] {
  return [...hint.matchAll(/`betty ([^`]+)`/g)].map((match) => match[1]!.split(' '));
}

/** Runs a hinted command through a POSIX shell exactly as printed. */
function runAsPrinted(command: string): void {
  const result = run('sh', ['-c', command]);
  expect(result.status, `${command}\n${result.stderr}`).toBe(0);
}

const cleanPlan = { block: [], archive: [], delete: [], unpushed: [], errors: [] };

describe('end on a standalone clone', () => {
  it('lists the commits of the branches before and behind a branch whose commit is damaged, and refuses the clone for that one', async () => {
    const fixture = await startClone('end-clone-damaged');
    const shas: Record<string, string> = {};
    for (const name of ['a-first', 'm-damaged', 'z-last']) {
      git(['checkout', '-q', '-b', name, 'origin/main'], fixture.clone);
      shas[name] = commitFile(fixture.clone, `${name}.txt`, name);
    }
    git(['checkout', '-q', fixture.taskBranch], fixture.clone);
    const object = path.join(fixture.clone, '.git/objects', shas['m-damaged']!.slice(0, 2), shas['m-damaged']!.slice(2));
    await fs.chmod(object, 0o644);
    await fs.writeFile(object, 'garbage!');
    const run = async (...args: string[]) => {
      const result = await runCli(['--json', ...args], { root });
      return JSON.parse(result.stdout || result.stderr);
    };
    const rescued = [{ sha: shas['a-first'], subject: 'a-first' }, { sha: shas['z-last'], subject: 'z-last' }];
    const dry = (await run('end', fixture.task, '--dry-run')).data;
    expect(dry.plan.app).toMatchObject({ unpushed: expect.arrayContaining(rescued), unpushedBranches: ['a-first', 'z-last'], block: ['<unreadable-branches>'] });
    expect(dry.plan.app.unpushed).toHaveLength(2);
    // `status` says the same of the damaged branch, and does not take the number for known.
    const { branches } = dry.plan.app.errors[0];
    expect(branches).toEqual([expect.objectContaining({ branch: 'm-damaged', cause: 'commit', stderr: expect.stringContaining(shas['m-damaged']!) })]);
    expect((await run('status', fixture.task)).data.repos.app.delivery).toEqual({ commits: 0, unpushed: null, error: { reason: 'unreadable-branches', branches } });
    const removal = (await run('remove-repo', fixture.task, '--repo', 'app', '--dry-run')).data.plan.app;
    expect(removal.unpushed).toEqual(expect.arrayContaining(rescued));
    expect(removal.blockers).toContainEqual(expect.objectContaining({ reason: 'unreadable-branches', detail: branches }));
    expect((await run('end', fixture.task, '--execute')).error).toMatchObject({ code: 'BLOCKING_STATE', message: 'Task has blocking repository state.' });
    expect(git(['rev-parse', 'z-last'], fixture.clone).stdout.trim()).toBe(shas['z-last']);
  });

  it('lists the commits of every local branch of the clone, names the branches, and bundles them with --archive-unpushed', async () => {
    const fixture = await startClone('end-clone-branches');
    const onTask = commitFile(fixture.clone, 'task.txt', 'task work');
    // A branch name that a shell would interpret, so the hint has to quote it.
    git(['checkout', '-q', '-b', 'fix(#1)', 'HEAD~1'], fixture.clone);
    const extra = commitFile(fixture.clone, 'extra.txt', 'extra work');
    git(['branch', 'user/extra', 'HEAD'], fixture.clone);
    // A local branch at a commit the remote has is not listed.
    git(['branch', 'pushed', 'origin/main'], fixture.clone);
    git(['checkout', '-q', fixture.taskBranch], fixture.clone);
    // The worktree repo keeps end's rule: its other branches and its stash live in the shared mirror and survive.
    git(['checkout', '-q', '-b', 'mirror-side'], fixture.worktree);
    commitFile(fixture.worktree, 'side.txt', 'side work in the mirror');
    git(['checkout', '-q', '-'], fixture.worktree);
    stash(fixture.worktree, 'stashed.txt');

    const branchHint =
      `end deletes the clone of app with its local branches fix(#1) and user/extra: push them (\`git -C ${fixture.clone} push origin 'fix(#1)' user/extra\`) ` +
      `or delete them (\`git -C ${fixture.clone} branch -D 'fix(#1)' user/extra\`).`;
    const dry = await endTask(root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: false, requiresArchiveUntracked: false, requiresArchiveUnpushed: true });
    const plan = (dry.plan as Record<string, any>).app;
    expect(plan).toEqual({
      ...cleanPlan,
      unpushed: expect.arrayContaining([{ sha: onTask, subject: 'task work' }, { sha: extra, subject: 'extra work' }]),
      unpushedBranches: ['fix(#1)', 'user/extra'],
      unpushedBranchesHint: branchHint
    });
    expect(plan.unpushed).toHaveLength(2);
    expect((dry.plan as Record<string, any>)['repo-a']).toEqual(cleanPlan);
    expectSchemaValid('end dry-run with other clone branches', { ok: true, command: 'end', data: dry });

    // remove-repo protects the same commits for the same clone.
    const removal = await removeReposFromTask(root, fixture.taskRoot, ['app'], { dryRun: true });
    expect(new Set((removal.plan as any).app.unpushed.map((commit: { sha: string }) => commit.sha))).toEqual(new Set(plan.unpushed.map((commit: { sha: string }) => commit.sha)));

    const refused = await caught(endTask(root, fixture.taskRoot, true, { reclaim: 'sync' }));
    expect(refused).toMatchObject({ code: 'BLOCKING_STATE', message: 'Task has commits that no remote-tracking branch contains.' });
    expect(refused.details.plan.app).toEqual(plan);
    expect(refused.hint).toBe(
      'Push them (run git fetch origin first if they are already pushed), or save them as Git bundles in the archive before teardown with ' +
        `\`betty end ${fixture.task} --execute --archive-unpushed --json\`. ${branchHint}`
    );
    expectErrorSchemaValid('end refused for other clone branches', refused);

    // The command the hint prints runs as printed (here with --reclaim-sync, so the test waits for the reclaim).
    const [printed] = hintedBettyCommands(refused.hint);
    expect(printed).toEqual(['end', fixture.task, '--execute', '--archive-unpushed', '--json']);
    const result = await runCli([...printed!, '--reclaim-sync'], { root });
    expect(result.exitCode, result.stderr).toBe(0);
    const ended = JSON.parse(result.stdout).data as Record<string, unknown>;
    expectSchemaValid('end --execute --archive-unpushed with other clone branches', { ok: true, command: 'end', data: ended });
    const bundle = path.join(ended.archiveRoot as string, 'unpushed', 'app.bundle');
    const [entry] = (ended.unpushedBundles as Array<{ repo: string; bundle: string; refs: string[]; commits: string[] }>);
    expect(entry).toMatchObject({ repo: 'app', bundle });
    expect([...entry!.refs].sort()).toEqual(['HEAD', 'refs/heads/fix(#1)', `refs/heads/${fixture.taskBranch}`, 'refs/heads/user/extra'].sort());
    expect([...entry!.commits].sort()).toEqual([onTask, extra].sort());
    const restore = path.join(base, 'restore');
    git(['clone', '--quiet', `file://${remote}`, restore]);
    git(['fetch', '--quiet', bundle, 'refs/heads/user/extra:refs/heads/restored'], restore);
    expect(git(['rev-parse', 'restored'], restore).stdout.trim()).toBe(extra);
  }, externalTimeout(60_000));

  it('names no branch when only the task branch holds unpushed commits, and runs the printed commands', async () => {
    const fixture = await startClone('end-clone-task-only');
    const onTask = commitFile(fixture.clone, 'task.txt', 'task work');
    const dry = await endTask(root, fixture.taskRoot, false);
    expect((dry.plan as Record<string, any>).app).toEqual({ ...cleanPlan, unpushed: [{ sha: onTask, subject: 'task work' }] });
    const refused = await caught(endTask(root, fixture.taskRoot, true, { reclaim: 'sync' }));
    expect(refused.hint).toBe(
      `Push them (run git fetch origin first if they are already pushed), or save them as Git bundles in the archive before teardown with \`betty end ${fixture.task} --execute --archive-unpushed --json\`.`
    );

    // The branches the hint names can be pushed or deleted with the commands as printed.
    git(['push', '--quiet', 'origin', fixture.taskBranch], fixture.clone);
    for (const branch of ['side', 'gone']) {
      git(['checkout', '-q', '-b', branch, onTask], fixture.clone);
      commitFile(fixture.clone, `${branch}.txt`, `${branch} work`);
    }
    git(['checkout', '-q', fixture.taskBranch], fixture.clone);
    const named = await caught(endTask(root, fixture.taskRoot, true, { reclaim: 'sync' }));
    expect(named.details.plan.app.unpushedBranches).toEqual(['gone', 'side']);
    expect(named.hint).toContain(named.details.plan.app.unpushedBranchesHint);
    const [push, remove] = hintedGitCommands(named.details.plan.app.unpushedBranchesHint);
    expect(push).toBe(`git -C ${fixture.clone} push origin gone side`);
    expect(remove).toBe(`git -C ${fixture.clone} branch -D gone side`);
    runAsPrinted(push!);
    expect(git(['--git-dir', remote, 'rev-parse', 'gone']).stdout.trim()).toBe(git(['rev-parse', 'gone'], fixture.clone).stdout.trim());
    const pushed = await endTask(root, fixture.taskRoot, false);
    expect((pushed.plan as Record<string, any>).app).toEqual(cleanPlan);
    git(['checkout', '-q', '-b', 'scratch'], fixture.clone);
    commitFile(fixture.clone, 'scratch.txt', 'nobody needs this');
    git(['checkout', '-q', fixture.taskBranch], fixture.clone);
    const scratch = await caught(endTask(root, fixture.taskRoot, true, { reclaim: 'sync' }));
    expect(scratch.hint).toContain('with its local branch scratch: push it (');
    runAsPrinted(hintedGitCommands(scratch.hint)[1]!);
    const clean = await endTask(root, fixture.taskRoot, false);
    expect(clean).toMatchObject({ hasBlock: false, requiresArchiveUnpushed: false });
    expect((clean.plan as Record<string, any>).app).toEqual(cleanPlan);

    // Given --archive-untracked, the printed command keeps it, and runs as printed.
    const late = commitFile(fixture.clone, 'late.txt', 'late work');
    writeFileSync(path.join(fixture.clone, 'notes.txt'), 'draft\n');
    const both = await caught(endTask(root, fixture.taskRoot, true, { archiveUntracked: true, reclaim: 'sync' }));
    expect(both.message).toBe('Task has commits that no remote-tracking branch contains.');
    const [printed] = hintedBettyCommands(both.hint);
    expect(printed).toEqual(['end', fixture.task, '--execute', '--archive-untracked', '--archive-unpushed', '--json']);
    const result = await runCli([...printed!, '--reclaim-sync'], { root });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).data.unpushedBundles).toEqual([expect.objectContaining({ repo: 'app', commits: [late] })]);
  }, externalTimeout(60_000));

  it('blocks on the clone\'s stash entries, says how to keep or drop them, and ends once they are gone', async () => {
    const fixture = await startClone('end-clone-stash');
    stash(fixture.clone, 'one.txt');
    stash(fixture.clone, 'two.txt');
    const hint =
      `end deletes the clone of app with its 2 stash entries. For each one, newest first, apply it and commit or push the result (\`git -C ${fixture.clone} stash pop\`), ` +
      `or drop it if nobody needs it (\`git -C ${fixture.clone} stash drop\`); \`git -C ${fixture.clone} stash list\` lists them.`;

    const dry = await endTask(root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true, requiresArchiveUntracked: false, requiresArchiveUnpushed: false });
    expect((dry.plan as Record<string, any>).app).toEqual({ ...cleanPlan, block: ['<stash-entries>'], errors: [{ reason: 'stash-entries', count: 2, hint }] });
    expectSchemaValid('end dry-run with clone stash entries', { ok: true, command: 'end', data: dry });

    for (const options of [{}, { archiveUntracked: true, archiveUnpushed: true }]) {
      const refused = await caught(endTask(root, fixture.taskRoot, true, { ...options, reclaim: 'sync' }));
      expect(refused).toMatchObject({ code: 'BLOCKING_STATE', message: 'Task has blocking repository state.' });
      expect(refused.hint).toBe(`Commit, discard, export patches, or repair unreadable repos before end --execute. ${hint}`);
      expect(refused.details.plan.app).toEqual((dry.plan as Record<string, any>).app);
      expectErrorSchemaValid('end refused for clone stash entries', refused);
    }
    expect(git(['stash', 'list'], fixture.clone).stdout.split('\n').filter(Boolean)).toHaveLength(2);

    const [, drop] = hintedGitCommands(hint);
    runAsPrinted(drop!);
    const one = await endTask(root, fixture.taskRoot, false);
    expect((one.plan as Record<string, any>).app.errors).toEqual([expect.objectContaining({ count: 1, hint: expect.stringContaining('its 1 stash entry.') })]);
    runAsPrinted(drop!);
    const ended = await endTask(root, fixture.taskRoot, true, { reclaim: 'sync' });
    expect(ended).toMatchObject({ dryRun: false, removedTaskRoot: fixture.taskRoot });
  }, externalTimeout(60_000));

  it('blocks on initialized submodules of the clone, names their paths, and ends once they are deinitialized', async () => {
    const sub = await makeSource('sub');
    git([...allowFile, 'submodule', 'add', '--quiet', sub, 'libs/sub'], liveSource);
    git([...allowFile, 'submodule', 'add', '--quiet', sub, 'vendor/other'], liveSource);
    git([...identity, 'commit', '-q', '-m', 'add submodules'], liveSource);
    git(['push', '--quiet', remote, 'main'], liveSource);
    const fixture = await startClone('end-clone-submodule');
    git([...allowFile, 'submodule', 'update', '--init', '--quiet', 'libs/sub'], fixture.clone);
    const hint =
      'end deletes the clone of app with the repositories of its initialized submodules (libs/sub). ' +
      'Push the work in each one first: deinit keeps a submodule\'s repository inside the clone, where end no longer checks it. ' +
      `Then run \`git -C ${fixture.clone} submodule deinit --all\`.`;

    const dry = await endTask(root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true, requiresArchiveUnpushed: false });
    expect((dry.plan as Record<string, any>).app).toEqual({
      ...cleanPlan,
      block: ['<submodules-initialized>'],
      errors: [{ reason: 'submodules-initialized', paths: ['libs/sub'], hint }]
    });
    expectSchemaValid('end dry-run with clone submodules', { ok: true, command: 'end', data: dry });

    const refused = await caught(endTask(root, fixture.taskRoot, true, { reclaim: 'sync' }));
    expect(refused).toMatchObject({ code: 'BLOCKING_STATE', message: 'Task has blocking repository state.' });
    expect(refused.hint).toBe(`Commit, discard, export patches, or repair unreadable repos before end --execute. ${hint}`);

    // A stash and a submodule together: both are named, in that order, and the hint carries both.
    stash(fixture.clone, 'wip.txt');
    const both = await caught(endTask(root, fixture.taskRoot, true, { reclaim: 'sync' }));
    expect(both.details.plan.app.block).toEqual(['<stash-entries>', '<submodules-initialized>']);
    expect(both.hint).toContain(hint);
    expect(both.hint).toContain('its 1 stash entry.');
    git(['stash', 'drop', '-q'], fixture.clone);

    runAsPrinted(hintedGitCommands(hint)[0]!);
    const ended = await endTask(root, fixture.taskRoot, true, { reclaim: 'sync' });
    expect(ended).toMatchObject({ dryRun: false, removedTaskRoot: fixture.taskRoot });
  }, externalTimeout(60_000));

  it('refuses when a commit on another branch or a stash entry lands in the clone after the bundle was written, and keeps both', async () => {
    const fixture = await startClone('end-clone-race');
    const onTask = commitFile(fixture.clone, 'task.txt', 'task work');
    let late = '';
    vi.resetModules();
    vi.doMock('./shell.js', async () => {
      const actual = await vi.importActual<typeof import('./shell.js')>('./shell.js');
      return {
        ...actual,
        git: vi.fn((args: string[], cwd?: string, allowFailure?: boolean) => {
          // The bundle has just been written from the plan's tips; the final check runs after it.
          if (args[0] === 'bundle' && args[1] === 'list-heads' && !late) {
            const tree = actual.git(['rev-parse', 'HEAD^{tree}'], fixture.clone).stdout.trim();
            late = actual.git([...identity, 'commit-tree', tree, '-p', 'HEAD', '-m', 'late work'], fixture.clone).stdout.trim();
            actual.git(['update-ref', 'refs/heads/late', late], fixture.clone);
            stash(fixture.clone, 'late-wip.txt');
          }
          return actual.git(args, cwd, allowFailure);
        })
      };
    });
    try {
      // A fresh module graph has its own distribution, so the fake provider is registered in it again.
      const testing = await import('./testing/index.js');
      testing.useFakeCheckoutProvider();
      const error = await caught(testing.endTask(root, fixture.taskRoot, true, { archiveUnpushed: true, reclaim: 'sync' }));
      expect(late).toMatch(/^[0-9a-f]{40}$/);
      expect(error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: 'Task state changed during teardown.' });
      const finalPlan = error.details.plan.app;
      expect(finalPlan.block).toEqual(['<stash-entries>']);
      expect(finalPlan.errors).toEqual([expect.objectContaining({ reason: 'stash-entries', count: 1 })]);
      expect(finalPlan.unpushedBranches).toEqual(['late']);
      expect(new Set(finalPlan.unpushed.map((commit: { sha: string }) => commit.sha))).toEqual(new Set([onTask, late]));
      expectErrorSchemaValid('end refused for a clone that changed during teardown', error);
    } finally {
      vi.doUnmock('./shell.js');
      vi.resetModules();
    }
    // Nothing was committed: the task and the clone keep the late commit and the stash entry, and no archive exists.
    await expect(fs.access(path.join(fixture.taskRoot, 'context', 'manifest.yaml'))).resolves.toBeUndefined();
    expect(git(['rev-parse', 'refs/heads/late'], fixture.clone).stdout.trim()).toBe(late);
    expect(git(['stash', 'list'], fixture.clone).stdout.split('\n').filter(Boolean)).toHaveLength(1);
    expect(await fs.readdir(rootPaths(root).archive).catch(() => [])).toEqual([]);
  }, externalTimeout(60_000));

  it('quotes a clone path that a shell would split', async () => {
    root = path.join(base, 'root with space');
    await initRoot(root);
    await writeRegistry(root, {
      repos: {
        app: { local_path: liveSource, git_url: `file://${remote}`, source_preference: 'git-url-first', base_ref: 'main', read_only: false },
        'repo-a': { local_path: path.join(sources, 'repo-a'), source_preference: 'local-first', base_ref: 'main', read_only: false }
      }
    });
    await addBusinessRepo(root, 'webapp', 'app', { type: 'fake', selectors: ['pkg-a'] });
    const fixture = await startClone('end-clone-quoted');
    stash(fixture.clone, 'wip.txt');
    const dry = await endTask(root, fixture.taskRoot, false);
    const [error] = (dry.plan as Record<string, any>).app.errors as Array<{ hint: string }>;
    const [pop, drop, list] = hintedGitCommands(error!.hint);
    expect(pop).toBe(`git -C '${fixture.clone}' stash pop`);
    expect(list).toBe(`git -C '${fixture.clone}' stash list`);
    runAsPrinted(drop!);
    expect((await endTask(root, fixture.taskRoot, false)).hasBlock).toBe(false);
  }, externalTimeout(60_000));

  it('blocks with <git-stash-failed> when Git cannot list the clone\'s stash, instead of failing the dry run', async () => {
    const fixture = await startClone('end-clone-stash-failed');
    stash(fixture.clone, 'wip.txt');
    // A stash commit missing from the object store: git status does not read it, git stash list fails.
    const stashCommit = git(['rev-parse', 'refs/stash'], fixture.clone).stdout.trim();
    const object = path.join(fixture.clone, '.git', 'objects', stashCommit.slice(0, 2), stashCommit.slice(2));
    const aside = path.join(base, 'stash-object');
    await fs.rename(object, aside);
    expect(git(['status', '--porcelain'], fixture.clone, true).status).toBe(0);

    const dry = await endTask(root, fixture.taskRoot, false);
    expect(dry).toMatchObject({ dryRun: true, hasBlock: true });
    const plan = (dry.plan as Record<string, any>).app;
    expect(plan).toEqual({
      ...cleanPlan,
      block: ['<git-stash-failed>', '<unreadable-stash>'],
      errors: [
        { command: 'git stash list --format=%H%x09%gs', status: expect.any(Number), stderr: expect.stringContaining('refs/stash'), stdout: '' },
        expect.objectContaining({ reason: 'unreadable-stash', listed: 0, logged: 1, entries: [expect.objectContaining({ entry: 'stash@{0}', cause: 'commit', commit: stashCommit })] })
      ]
    });
    expect(plan.errors[0].status).not.toBe(0);
    expectSchemaValid('end dry-run with an unreadable clone stash', { ok: true, command: 'end', data: dry });
    const refused = await caught(endTask(root, fixture.taskRoot, true, { reclaim: 'sync' }));
    expect(refused).toMatchObject({ code: 'BLOCKING_STATE', message: 'Task has blocking repository state.' });
    expect(refused.hint).toBe(`Commit, discard, export patches, or repair unreadable repos before end --execute. ${plan.errors[1].hint}`);
    expectErrorSchemaValid('end refused for an unreadable clone stash', refused);

    // Once the object is back, the stash entry itself blocks.
    await fs.rename(aside, object);
    expect(((await endTask(root, fixture.taskRoot, false)).plan as Record<string, any>).app.block).toEqual(['<stash-entries>']);
  }, externalTimeout(60_000));

  it('keeps the clone rules for a checkout type that no loaded plugin provides, when the checkout is a standalone clone', async () => {
    const fixture = await startClone('end-clone-unloaded');
    stash(fixture.clone, 'wip.txt');
    git(['checkout', '-q', '-b', 'side'], fixture.clone);
    commitFile(fixture.clone, 'side.txt', 'side work');
    git(['checkout', '-q', fixture.taskBranch], fixture.clone);
    useDistribution({ plugins: [] });
    const dry = await endTask(root, fixture.taskRoot, false);
    const plan = (dry.plan as Record<string, any>).app;
    expect(plan.block).toEqual(['<stash-entries>']);
    expect(plan.unpushedBranches).toEqual(['side']);
    expect(dry).toMatchObject({ hasBlock: true, requiresArchiveUnpushed: true });
  }, externalTimeout(60_000));
});

describe('end on a provider checkout that is a worktree of the shared mirror (usesMirror: true)', () => {
  // The clone rules read the checkout's git dir. For a worktree of the shared mirror that is the mirror, so they would
  // count other tasks' branches as this task's unpushed work (with a hint to `git branch -D` them, and bundled into this
  // task's archive) and block on other tasks' stash entries (with a hint to drop them). Such a provider keeps the
  // worktree rule, as before the clone rules existed; so does a type no loaded plugin provides whose checkout is a linked
  // worktree.
  it('keeps the worktree rule: another task\'s branches and stash entries in the shared mirror are not this task\'s', async () => {
    // Another task's full checkout of the same registry repo creates the shared mirror and keeps work in it.
    const other = await startTask(root, 'mirror-other', ['app'], {}, { deps: 'off', refreshLocal: false });
    const otherManifest = await readManifest(other.taskRoot as string);
    const otherWorktree = path.join(other.taskRoot as string, otherManifest.repos.app.path);
    const otherCommit = commitFile(otherWorktree, 'other.txt', 'other task work');
    stash(otherWorktree, 'other-wip.txt');
    // A provider whose checkout is a worktree of that mirror, configured the way the core configures its own worktrees.
    useFakeCheckoutProvider({
      usesMirror: true,
      restore: undefined,
      provision({ repo, repoPath }) {
        git(['--git-dir', repo.cache, 'worktree', 'add', '-q', '-b', repo.task_branch, repoPath, repo.base_ref]);
        git(['config', '--worktree', 'core.bare', 'false'], repoPath);
        git(['config', '--worktree', 'remote.origin.url', repo.source.git_url as string], repoPath);
        git(['config', '--worktree', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], repoPath);
        git(['config', '--worktree', 'remote.origin.mirror', 'false'], repoPath);
        git(['config', '--worktree', 'core.fakeSelection', 'pkg-a'], repoPath);
        return { baseSha: git(['rev-parse', 'HEAD'], repoPath).stdout.trim(), fetchStatus: 'fake' };
      }
    });
    const fixture = await startClone('end-mirror-provider');
    expect(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], fixture.clone).stdout.trim()).toBe(otherManifest.repos.app.cache);

    const dry = await endTask(root, fixture.taskRoot, false);
    expect((dry.plan as Record<string, any>).app).toEqual(cleanPlan);
    expect(dry).toMatchObject({ hasBlock: false, requiresArchiveUnpushed: false });

    // Without the plugin the checkout's layout decides: a linked worktree keeps the worktree rule.
    useDistribution({ plugins: [] });
    const unloaded = await endTask(root, fixture.taskRoot, false);
    expect((unloaded.plan as Record<string, any>).app).toEqual(cleanPlan);
    expect(unloaded).toMatchObject({ hasBlock: false, requiresArchiveUnpushed: false });

    // With the provider loaded again, this task's own commit is unpushed work, bundled from HEAD and the task branch only.
    useFakeCheckoutProvider({ usesMirror: true, restore: undefined });
    const own = commitFile(fixture.clone, 'own.txt', 'own work');
    const ended = await endTask(root, fixture.taskRoot, true, { archiveUnpushed: true, reclaim: 'sync' });
    const [entry] = ended.unpushedBundles as Array<{ refs: string[]; commits: string[] }>;
    expect([...entry!.refs].sort()).toEqual(['HEAD', `refs/heads/${fixture.taskBranch}`]);
    expect(entry!.commits).toEqual([own]);
    // The other task's branch and stash entry are untouched.
    expect(git(['rev-parse', otherManifest.repos.app.task_branch], otherWorktree).stdout.trim()).toBe(otherCommit);
    expect(git(['stash', 'list'], otherWorktree).stdout.split('\n').filter(Boolean)).toHaveLength(1);
  }, externalTimeout(60_000));
});
