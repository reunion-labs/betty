import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChildTask } from './child.js';
import { readManifest } from './manifest.js';
import { slugify } from './paths.js';
import { setPluginRegistry, type PluginRecord } from './plugins.js';
import {
  addBusinessRepo, doctorTask, externalTimeout, git, initRoot, makeSourceRepo, makeTempDir, resetTestDistribution, runCli, startTask,
  useFakeCheckoutProvider, writeRegistry
} from './testing/index.js';

afterEach(() => {
  resetTestDistribution();
  vi.unstubAllEnvs();
});

type Check = Record<string, unknown>;

function check(result: Record<string, unknown>, name: string): Check {
  const found = (result.checks as Check[]).find((candidate) => candidate.check === name);
  expect(found).toBeDefined();
  return found as Check;
}

/** The arguments of the one `chora ...` command a hint prints in backticks. */
function hintedCommand(hint: unknown): string[] {
  const commands = [...String(hint).matchAll(/`chora ([^`]+)`/g)].map((match) => match[1]!.split(/\s+/));
  expect(commands).toHaveLength(1);
  return commands[0]!;
}

async function worktreeTask(slug: string): Promise<{ root: string; taskRoot: string; task: string; repoPath: string }> {
  const base = await makeTempDir('chora-doctor-hints-');
  const root = path.join(base, 'root');
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
  const source = await makeSourceRepo(path.join(base, 'sources'), 'app');
  await writeRegistry(root, { repos: { app: { local_path: source, source_preference: 'local-first', base_ref: 'main', read_only: false } } });
  const started = await startTask(root, slug, ['app'], {}, { deps: 'off', refreshLocal: false });
  const taskRoot = started.taskRoot as string;
  return { root, taskRoot, task: path.basename(taskRoot), repoPath: path.join(taskRoot, 'repos', 'app') };
}

const QUARANTINE_WARNING = ' A resumed start would move this checkout into quarantine/.';

describe('recovery hints of failing doctor checks', () => {
  it('say what each failing check of a worktree task means, and only a check that no repair fixes carries one', async () => {
    const { taskRoot, repoPath } = await worktreeTask('hints');
    const taskBranch = git(['branch', '--show-current'], repoPath).stdout.trim();
    const baseCommit = git(['rev-parse', 'HEAD'], repoPath).stdout.trim();

    const healthy = await doctorTask(taskRoot);
    expect((healthy.checks as Check[]).filter((candidate) => 'hint' in candidate)).toEqual([]);

    await fs.writeFile(path.join(repoPath, 'work.txt'), 'in progress\n');
    await fs.appendFile(path.join(taskRoot, 'AGENTS.md'), '\nlocal edit\n');
    const dirty = await doctorTask(taskRoot);
    expect(check(dirty, 'dirty')).toMatchObject({
      state: 'drift',
      hint: 'Uncommitted changes, the normal state while work is in progress. No repair applies and the workspace stays usable; do not discard work to clear this check.'
    });
    // A check that a repair fixes names the repair in its repairAction and carries no hint.
    expect(check(dirty, 'file:AGENTS.md')).toMatchObject({ state: 'repairable', repairAction: { type: 'write-generated-file' } });
    expect(check(dirty, 'file:AGENTS.md')).not.toHaveProperty('hint');
    await fs.rm(path.join(repoPath, 'work.txt'));
    await doctorTask(taskRoot, { repair: 'execute' });

    git(['switch', '-c', 'elsewhere'], repoPath);
    expect(check(await doctorTask(taskRoot), 'branch')).toMatchObject({
      state: 'drift',
      hint: `The checkout is not on \`${taskBranch}\`, the branch the task expects. If that was not intended, switch back with \`git switch ${taskBranch}\`; no repair changes a branch.${QUARANTINE_WARNING}`
    });
    git(['switch', taskBranch], repoPath);

    const orphan = git(['commit-tree', 'HEAD^{tree}', '-m', 'unrelated'], repoPath).stdout.trim();
    git(['reset', '--hard', orphan], repoPath);
    expect(check(await doctorTask(taskRoot), 'base-ancestor')).toMatchObject({
      state: 'drift',
      hint: `HEAD no longer contains the commit the task started from (\`${baseCommit}\`), as after a reset or a rebase onto another base; no repair changes it.${QUARANTINE_WARNING}`
    });
    git(['reset', '--hard', baseCommit], repoPath);

    const mergeHead = path.resolve(repoPath, git(['rev-parse', '--git-path', 'MERGE_HEAD'], repoPath).stdout.trim());
    await fs.writeFile(mergeHead, `${baseCommit}\n`);
    expect(check(await doctorTask(taskRoot), 'no-mid-git-state')).toMatchObject({
      state: 'error',
      hint: `A merge, rebase, cherry-pick, revert or bisect is in progress in this checkout: finish or abort it there (for example \`git rebase --continue\` or \`git merge --abort\`); no repair touches it.${QUARANTINE_WARNING}`
    });
    await fs.rm(mergeHead);

    const currentTask = path.join(taskRoot, 'context', 'current-task.md');
    const kept = await fs.readFile(currentTask, 'utf8');
    await fs.rm(currentTask);
    expect(check(await doctorTask(taskRoot), 'file:context/current-task.md')).toMatchObject({
      state: 'error',
      hint: "`context/current-task.md` is missing. No repair writes it, because the file belongs to the task's users once it exists: recreate it with the task's current state."
    });
    await fs.writeFile(currentTask, kept);

    const recovered = await doctorTask(taskRoot);
    expect(recovered).toMatchObject({ ok: true });
  }, externalTimeout(60_000));

  it('name the add-repo that recreates a missing checkout and the resume that replaces a broken one, and both commands work', async () => {
    const { root, taskRoot, task, repoPath } = await worktreeTask('recover');

    await fs.rm(repoPath, { recursive: true, force: true });
    const missing = check(await doctorTask(taskRoot), 'repo-path');
    expect(missing).toMatchObject({
      state: 'error',
      hint: `The checkout is missing. Check it out again with \`chora add-repo ${task} --repo app --json\`, which recreates the missing checkout of a repo the manifest lists and leaves the other repos alone.`
    });
    const added = await runCli(hintedCommand(missing.hint), { root });
    expect(added.exitCode).toBe(0);
    expect(JSON.parse(added.stdout).data.addedRepos).toEqual(['app']);
    expect(await doctorTask(taskRoot)).toMatchObject({ ok: true });

    await fs.writeFile(path.join(repoPath, '.git'), 'gitdir: /nonexistent/worktree\n');
    const broken = check(await doctorTask(taskRoot), 'git-dir');
    expect(broken).toMatchObject({
      state: 'error',
      hint: 'The checkout is not a readable Git checkout of this task. Resume the task with `chora start recover --repo app --json`: the resume moves this checkout into quarantine/, where its files stay for you to inspect, and checks the repo out again; end refuses the task until quarantine/ is empty.'
    });
    // The name the printed start command passes gives the task's own slug back through slugify.
    expect(slugify(hintedCommand(broken.hint)[1]!)).toBe('recover');
    const resumed = await runCli(hintedCommand(broken.hint), { root });
    expect(resumed.exitCode).toBe(0);
    expect(JSON.parse(resumed.stdout).data).toMatchObject({ resumed: true });
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toHaveLength(1);
    expect(await doctorTask(taskRoot)).toMatchObject({ ok: true });
  }, externalTimeout(60_000));

  it('print the start command for a task whose slug ends in `-`, which start resumes by that slug', async () => {
    const name = 'Fix the login timeout when the session cookie expires during a long upload of a file';
    const { root, taskRoot, repoPath } = await worktreeTask(name);
    const slug = (await readManifest(taskRoot)).task.slug;
    expect(slug.endsWith('-')).toBe(true);
    expect(slugify(slug)).not.toBe(slug);
    await fs.writeFile(path.join(repoPath, '.git'), 'gitdir: /nonexistent/worktree\n');
    const broken = check(await doctorTask(taskRoot), 'git-dir');
    expect(broken.hint).toBe(
      `The checkout is not a readable Git checkout of this task. Resume the task with \`chora start ${slug} --repo app --json\`: the resume moves this checkout into quarantine/, where its files stay for you to inspect, and checks the repo out again; end refuses the task until quarantine/ is empty.`
    );
    const tasks = await fs.readdir(path.dirname(taskRoot));
    const resumed = await runCli(hintedCommand(broken.hint), { root });
    expect(resumed.exitCode).toBe(0);
    expect(JSON.parse(resumed.stdout).data).toMatchObject({ resumed: true, taskRoot });
    expect(await fs.readdir(path.dirname(taskRoot))).toEqual(tasks);
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toHaveLength(1);
  }, externalTimeout(60_000));

  it('name one add-repo for every missing checkout of the task, so that a single command recovers them all', async () => {
    const base = await makeTempDir('chora-doctor-hints-missing-');
    const root = path.join(base, 'root');
    vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
    await initRoot(root);
    const app = await makeSourceRepo(path.join(base, 'sources'), 'app');
    const lib = await makeSourceRepo(path.join(base, 'sources'), 'lib');
    const web = await makeSourceRepo(path.join(base, 'sources'), 'web');
    await writeRegistry(root, {
      repos: {
        app: { local_path: app, source_preference: 'local-first', base_ref: 'main', read_only: false },
        lib: { local_path: lib, source_preference: 'local-first', base_ref: 'main', read_only: false },
        web: { local_path: web, source_preference: 'local-first', base_ref: 'main', read_only: false }
      }
    });
    const started = await startTask(root, 'missing-two', ['app', 'lib', 'web'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const task = path.basename(taskRoot);
    await fs.rm(path.join(taskRoot, 'repos', 'app'), { recursive: true, force: true });
    await fs.rm(path.join(taskRoot, 'repos', 'lib'), { recursive: true, force: true });

    const all = `Check them all out again with one \`chora add-repo ${task} --repo app --repo lib --repo web --json\`, which recreates the missing checkouts of repos the manifest lists and leaves the other repos alone.`;
    await fs.rm(path.join(taskRoot, 'repos', 'web'), { recursive: true, force: true });
    const three = (await doctorTask(taskRoot)).checks as Check[];
    expect(three.filter((candidate) => candidate.check === 'repo-path').map((candidate) => candidate.hint)).toEqual(
      Array(3).fill(`The checkouts of app, lib and web are missing. ${all}`)
    );

    const lastAdded = await runCli(['add-repo', task, '--repo', 'web', '--json'], { root });
    expect(lastAdded.exitCode).toBe(1);
    const result = await doctorTask(taskRoot);
    const missing = (result.checks as Check[]).filter((candidate) => candidate.check === 'repo-path' && !candidate.ok);
    const both = `The checkouts of app and lib are missing. Check them all out again with one \`chora add-repo ${task} --repo app --repo lib --json\`, which recreates the missing checkouts of repos the manifest lists and leaves the other repos alone.`;
    expect(missing.map((candidate) => [candidate.repo, candidate.hint])).toEqual([['app', both], ['lib', both]]);
    const added = await runCli(hintedCommand(both), { root });
    expect(added.exitCode).toBe(0);
    expect(JSON.parse(added.stdout).data.addedRepos).toEqual(['app', 'lib']);
    expect(await doctorTask(taskRoot)).toMatchObject({ ok: true });
  }, externalTimeout(60_000));

  it('tell a child task to end and recreate itself, since it is never resumed and refuses add-repo', async () => {
    const { root, taskRoot: parentRoot } = await worktreeTask('parent');
    const child = await createChildTask(root, parentRoot, 'kid', { repos: ['app'] });
    const childRoot = child.taskRoot as string;
    await fs.rm(path.join(childRoot, 'repos', 'app'), { recursive: true, force: true });
    const missing = check(await doctorTask(childRoot), 'repo-path');
    expect(missing).toMatchObject({
      state: 'error',
      hint: `A child task cannot recreate a checkout, because it is never resumed and refuses add-repo: end it (\`chora end ${path.basename(childRoot)} --dry-run --json\` shows what it keeps) and create it again from the parent with child create.`
    });
  }, externalTimeout(60_000));

  it('leave a source checkout to its owner: no command recreates it, and a wrong origin is set there by hand', async () => {
    const base = await makeTempDir('chora-doctor-hints-source-');
    const root = path.join(base, 'root');
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
    const source = await makeSourceRepo(path.join(base, 'sources'), 'app');
    const remote = path.join(base, 'sources', 'app.git');
    git(['clone', '--quiet', '--bare', source, remote]);
    git(['remote', 'add', 'origin', remote], source);
    await writeRegistry(root, { repos: { app: { local_path: source, git_url: remote, source_preference: 'local-first', base_ref: 'main', read_only: false } } });
    const started = await startTask(root, 'source-hints', ['app'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;

    git(['remote', 'set-url', 'origin', path.join(base, 'elsewhere.git')], source);
    const origin = check(await doctorTask(taskRoot), 'origin');
    expect(origin).toMatchObject({
      state: 'drift',
      hint: `The origin of this source checkout is not the registered remote. No repair changes the remotes of a source checkout; if the registry is right, run \`git remote set-url origin ${remote}\` there.`
    });
    expect(origin).not.toHaveProperty('repairAction');
    // When that origin is the only failing check, the doctor's own hint counts it among the drift that leaves the
    // workspace usable.
    const originOnly = await runCli(['--json', 'doctor', path.basename(taskRoot)], { root });
    expect(originOnly.exitCode).toBe(1);
    expect(JSON.parse(originOnly.stderr).error).toMatchObject({
      details: { operational: true, summary: { drift: 1, repairable: 0, error: 0 } },
      hint: 'The workspace is usable: every failing check is drift (such as uncommitted changes, another branch, a base commit that HEAD no longer contains, or a source checkout whose origin is not the registered remote), which no repair changes and work can continue with. Do not discard work to clear it.'
    });

    await fs.rename(source, `${source}-moved`);
    expect(check(await doctorTask(taskRoot), 'repo-path')).toMatchObject({
      state: 'error',
      hint: 'This repo is the registered source checkout itself (dangerously-cursor-source), which the CLI never moves or recreates: repair or restore it at its path yourself, then run doctor again.'
    });
  }, externalTimeout(60_000));

  it('select a provider repo through its business, leave a provider check to the provider, and point at plugins list', async () => {
    let selected = true;
    useFakeCheckoutProvider({
      doctorChecks: ({ repoName }) => [{ check: { repo: repoName, check: 'fake-selection' }, ok: selected, failureState: 'error', category: 'fake-materialization' }]
    });
    const base = await makeTempDir('chora-doctor-hints-provider-');
    const root = path.join(base, 'root');
    vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
    await initRoot(root);
    const source = await makeSourceRepo(path.join(base, 'sources'), 'app');
    const remote = path.join(base, 'sources', 'app.git');
    git(['clone', '--quiet', '--bare', source, remote]);
    await writeRegistry(root, { repos: { app: { local_path: source, git_url: remote, source_preference: 'git-url-first', base_ref: 'main', read_only: false } } });
    await addBusinessRepo(root, 'webapp', 'app', { type: 'fake', selectors: ['pkg-a'] });
    const started = await startTask(root, 'provider-hints', [], {}, { deps: 'off', refreshLocal: false, businessRepoPairs: ['webapp/app'] });
    const taskRoot = started.taskRoot as string;
    const task = path.basename(taskRoot);

    selected = false;
    // A provider's own check carries what the provider put into it; the core adds no hint.
    expect(check(await doctorTask(taskRoot), 'fake-selection')).not.toHaveProperty('hint');
    selected = true;

    await fs.rm(path.join(taskRoot, 'repos', 'app'), { recursive: true, force: true });
    const missing = check(await doctorTask(taskRoot), 'repo-path');
    expect(missing.hint).toContain(`\`chora add-repo ${task} --business-repo webapp/app --json\``);
    const added = await runCli(hintedCommand(missing.hint), { root });
    expect(added.exitCode).toBe(0);
    expect(await doctorTask(taskRoot)).toMatchObject({ ok: true });

    // Without the plugin, its checkout type has no provider.
    resetTestDistribution();
    expect(check(await doctorTask(taskRoot), 'checkout-provider')).toMatchObject({
      state: 'error',
      hint: 'No loaded plugin provides the checkout type `fake`, so its checks cannot run. `chora plugins list --json` shows which plugins loaded and why one failed.'
    });

    const failed: PluginRecord = {
      name: 'broken', version: null, apiVersion: null, source: 'config', module: '/plugins/broken.js', status: 'failed',
      provides: { profile: false, checkoutProviders: [], terminalLaunchers: [] },
      error: { code: 'CONFIG_ERROR', message: 'Cannot find module /plugins/broken.js', details: { plugin: null, module: '/plugins/broken.js', reason: 'not-found' } }
    };
    setPluginRegistry({ records: [failed], plugins: [] });
    expect(check(await doctorTask(taskRoot), 'plugin:broken')).toMatchObject({
      state: 'error',
      actual: 'Cannot find module /plugins/broken.js',
      hint: 'This plugin did not load; `actual` gives the error, and `chora plugins list --json` shows the plugin\'s module.'
    });
  }, externalTimeout(60_000));

  it('name every repo of the task in the resume, quarantine only the broken checkout, and leave the work in the others', async () => {
    const base = await makeTempDir('chora-doctor-hints-two-');
    const root = path.join(base, 'root');
    vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
    await initRoot(root);
    const app = await makeSourceRepo(path.join(base, 'sources'), 'app');
    const lib = await makeSourceRepo(path.join(base, 'sources'), 'lib');
    await writeRegistry(root, {
      repos: {
        app: { local_path: app, source_preference: 'local-first', base_ref: 'main', read_only: false },
        lib: { local_path: lib, source_preference: 'local-first', base_ref: 'main', read_only: false }
      }
    });
    const started = await startTask(root, 'two-repos', ['app', 'lib'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    await fs.writeFile(path.join(taskRoot, 'repos', 'lib', 'work.txt'), 'in progress\n');
    await fs.writeFile(path.join(taskRoot, 'repos', 'app', '.git'), 'gitdir: /nonexistent/worktree\n');

    const broken = check(await doctorTask(taskRoot), 'git-dir');
    expect(broken.repo).toBe('app');
    expect(hintedCommand(broken.hint)).toEqual(['start', 'two-repos', '--repo', 'app', '--repo', 'lib', '--json']);
    const resumed = await runCli(hintedCommand(broken.hint), { root });
    expect(resumed.exitCode).toBe(0);
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toEqual([expect.stringMatching(/^app-/)]);
    expect(await fs.readFile(path.join(taskRoot, 'repos', 'lib', 'work.txt'), 'utf8')).toBe('in progress\n');
    // Only the drift of the untouched repo is left, and it is the usable kind.
    const after = await doctorTask(taskRoot);
    expect(after).toMatchObject({ operational: true, summary: { error: 0, repairable: 0, drift: 1 } });
  }, externalTimeout(60_000));

  it('say that no resume recovers a checkout that uses another mirror than the manifest records, and name the resume that quarantines it', async () => {
    const { taskRoot } = await worktreeTask('mirror');
    const manifestPath = path.join(taskRoot, 'context', 'manifest.yaml');
    const manifest = await fs.readFile(manifestPath, 'utf8');
    await fs.writeFile(manifestPath, manifest.replace(/(cache: .*?)app\.git/, '$1elsewhere.git'));
    const mismatch = check(await doctorTask(taskRoot), 'worktree-common-dir');
    expect(mismatch).toMatchObject({ state: 'error' });
    expect(mismatch.hint).toBe(
      'The checkout does not use the mirror the manifest records as its Git common-dir. Resume the task with `chora start mirror --repo app --json`: the resume moves this checkout into quarantine/, where its files stay for you to inspect, and checks the repo out again; end refuses the task until quarantine/ is empty.'
    );
  }, externalTimeout(60_000));

  it('give a child task the end-and-recreate advice for a broken checkout too, and no quarantine warning for drift, since a child is never resumed', async () => {
    const { root, taskRoot: parentRoot } = await worktreeTask('parent-b');
    const child = await createChildTask(root, parentRoot, 'kid-b', { repos: ['app'] });
    const childRoot = child.taskRoot as string;
    const childRepo = path.join(childRoot, 'repos', 'app');
    const childTask = path.basename(childRoot);
    const endAdvice = `A child task cannot recreate a checkout, because it is never resumed and refuses add-repo: end it (\`chora end ${childTask} --dry-run --json\` shows what it keeps) and create it again from the parent with child create.`;

    const taskBranch = git(['branch', '--show-current'], childRepo).stdout.trim();
    git(['switch', '-c', 'elsewhere'], childRepo);
    const branch = check(await doctorTask(childRoot), 'branch');
    expect(branch.hint).toBe(`The checkout is not on \`${taskBranch}\`, the branch the task expects. If that was not intended, switch back with \`git switch ${taskBranch}\`; no repair changes a branch.`);
    git(['switch', taskBranch], childRepo);

    await fs.writeFile(path.join(childRepo, '.git'), 'gitdir: /nonexistent/worktree\n');
    expect(check(await doctorTask(childRoot), 'git-dir').hint).toBe(`The checkout is not a readable Git checkout of this task. ${endAdvice}`);
    // The one command the advice names parses and shows the plan.
    const plan = await runCli(hintedCommand(endAdvice), { root });
    expect(plan.exitCode).toBe(0);
  }, externalTimeout(60_000));

  it('leave a damaged source checkout to its owner without a resume, and give its branch drift no quarantine warning', async () => {
    const base = await makeTempDir('chora-doctor-hints-source-b-');
    const root = path.join(base, 'root');
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
    const source = await makeSourceRepo(path.join(base, 'sources'), 'app');
    await writeRegistry(root, { repos: { app: { local_path: source, source_preference: 'local-first', base_ref: 'main', read_only: false } } });
    const started = await startTask(root, 'source-b', ['app'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const sourceAdvice = 'This repo is the registered source checkout itself (dangerously-cursor-source), which the CLI never moves or recreates: repair or restore it at its path yourself, then run doctor again.';

    const taskBranch = git(['branch', '--show-current'], source).stdout.trim();
    git(['switch', '-c', 'elsewhere'], source);
    expect(check(await doctorTask(taskRoot), 'branch').hint).toBe(
      `The checkout is not on \`${taskBranch}\`, the branch the task expects. If that was not intended, switch back with \`git switch ${taskBranch}\`; no repair changes a branch.`
    );
    git(['switch', taskBranch], source);

    await fs.rename(path.join(source, '.git'), path.join(base, 'saved-git-dir'));
    const broken = check(await doctorTask(taskRoot), 'git-dir');
    expect(broken).toMatchObject({ state: 'error', repo: 'app' });
    expect(broken.hint).toBe(`The checkout is not a readable Git checkout of this task. ${sourceAdvice}`);
    expect(String(broken.hint)).not.toContain('chora start');
  }, externalTimeout(60_000));

  it('name no branch to switch back to when start left a dirty source checkout on a detached HEAD, and say how to detach again', async () => {
    const base = await makeTempDir('chora-doctor-hints-detached-');
    const root = path.join(base, 'root');
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
    const source = await makeSourceRepo(path.join(base, 'sources'), 'app');
    git(['switch', '--detach'], source);
    await fs.writeFile(path.join(source, 'work.txt'), 'in progress\n');
    await writeRegistry(root, { repos: { app: { local_path: source, source_preference: 'local-first', base_ref: 'main', read_only: false } } });
    const started = await startTask(root, 'detached', ['app'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    expect(check(await doctorTask(taskRoot), 'branch')).toMatchObject({ ok: true, expected: '', sourceBranchStatus: 'skipped' });

    git(['switch', 'main'], source);
    const branch = check(await doctorTask(taskRoot), 'branch');
    expect(branch).toMatchObject({ state: 'drift', expected: '', actual: 'main' });
    expect(branch.hint).toBe(
      'This source checkout was on a detached HEAD with uncommitted changes when the task started, so start left it there and the task expects no branch; no repair changes a branch. If switching to a branch was not intended, detach again with `git switch --detach`.'
    );
    git(['switch', '--detach'], source);
    expect(check(await doctorTask(taskRoot), 'branch')).toMatchObject({ ok: true });
  }, externalTimeout(60_000));
});

describe('the entries of the dirty check', () => {
  it('keep both status columns, so a modified but unstaged first entry reads " M" and a staged one "M "', async () => {
    const { taskRoot, repoPath } = await worktreeTask('dirty-columns');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# edited\n');
    expect(check(await doctorTask(taskRoot), 'dirty').actual).toEqual([' M README.md']);

    git(['add', 'README.md'], repoPath);
    await fs.writeFile(path.join(repoPath, 'work.txt'), 'new\n');
    expect(check(await doctorTask(taskRoot), 'dirty').actual).toEqual(['M  README.md', '?? work.txt']);
  });
});
