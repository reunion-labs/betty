// Start, add-repo, resume, doctor and repair with a checkout provider loaded, driven by the
// fake provider of `@reunion-labs/betty/testing` (plain Git, no real plugin).
import { chmodSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activeMirrorReferences, addBusinessRepo, addReposToTask, doctorTask, endTask, fakeCheckoutProvider, git, listTasks, makeSourceRepo, makeTestRoot,
  mirrorPath, readManifest, removeTemporaries, resetTestDistribution, runCli, startTask, statusTask, useFakeCheckoutProvider, writeRegistry
} from './testing/index.js';
import { validationError } from './errors.js';

let root: string;
let sources: string;
let liveRemote: string;

beforeEach(async () => {
  useFakeCheckoutProvider();
  ({ root, sources } = await makeTestRoot());
  const liveSource = await makeSourceRepo(sources, 'live-source');
  liveRemote = path.join(sources, 'gateway_app.git');
  git(['clone', '--bare', liveSource, liveRemote]);
  const serviceSource = await makeSourceRepo(sources, 'service_api');
  const extraSource = await makeSourceRepo(sources, 'extra_repo');
  await writeRegistry(root, {
    repos: {
      gateway_app: { git_url: liveRemote, local_path: liveSource, source_preference: 'git-url-first', base_ref: 'main', read_only: false },
      service_api: { local_path: serviceSource, source_preference: 'local-first', base_ref: 'main', read_only: false },
      extra_repo: { local_path: extraSource, source_preference: 'local-first', base_ref: 'main', read_only: false }
    }
  });
  await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'fake', selectors: ['pkg-a'] });
  await addBusinessRepo(root, 'webapp', 'service_api', { type: 'full' });
  await addBusinessRepo(root, 'growth', 'gateway_app', { type: 'fake', selectors: ['pkg-b', 'pkg-a'] });
});

afterEach(async () => {
  resetTestDistribution();
  await removeTemporaries();
});

const options = { deps: 'off' as const, refreshLocal: false };

describe('a task with a provider-backed repo', () => {
  it('starts with merged provider selections and full extra repos, and shows the provider in every surface', async () => {
    const started = await startTask(root, 'business-fake', ['extra_repo'], {}, { ...options, businessRepoPairs: ['webapp/gateway_app', 'webapp/service_api', 'growth/gateway_app'] });
    const taskRoot = started.taskRoot as string;
    expect(started).toMatchObject({
      resumed: false, businesses: ['webapp', 'growth'], repos: ['gateway_app', 'service_api', 'extra_repo'], localRefresh: { enabled: false, repos: [] }
    });
    const manifest = await readManifest(taskRoot);
    const live = manifest.repos.gateway_app;
    expect(live.source).toMatchObject({ canonical: liveRemote, type: 'git_url', git_url: liveRemote });
    expect(live.runtime).toEqual({
      businesses: ['webapp', 'growth'], checkout: { type: 'fake' }, materialization: { type: 'fake' }, fake: { selectors: ['pkg-a', 'pkg-b'] }
    });
    expect(live.fetch.last_status).toBe('fake');
    expect(live.base_ref_resolved_sha).toMatch(/^[0-9a-f]{40}$/);
    const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('  - Checkout: fake\n  - Materialization: fake\n  - Businesses: webapp, growth');
    expect(agents).toContain('  - Fake Selectors: pkg-a, pkg-b');
    expect(agents).toContain('Fake checkout repos are restricted by selectors.');
    expect((await activeMirrorReferences(root))[mirrorPath(root, 'gateway_app')] ?? []).not.toContain(taskRoot);

    const status = (await statusTask(taskRoot)).repos as Record<string, Record<string, unknown>>;
    expect(status.gateway_app).toMatchObject({ materialization: 'fake', checkout: { type: 'fake', selectors: ['pkg-a', 'pkg-b'] }, fake: { type: 'fake', selectors: ['pkg-a', 'pkg-b'] } });
    expect(status.service_api.fake).toBeNull();
    const doctor = await doctorTask(taskRoot);
    expect(doctor.ok).toBe(true);
    expect(doctor.checks as unknown[]).toEqual(expect.arrayContaining([expect.objectContaining({ repo: 'gateway_app', check: 'fake-selection', ok: true })]));
    expect(await listTasks(root)).toHaveLength(1);
  });

  it('resumes the same selection, refuses a changed one and quarantines an unhealthy checkout', async () => {
    const pairs = { businessRepoPairs: ['webapp/gateway_app'] };
    const started = await startTask(root, 'resume-fake', [], {}, { ...options, ...pairs });
    const taskRoot = started.taskRoot as string;
    await expect(startTask(root, 'resume-fake', [], {}, { ...options, ...pairs, repoBackend: 'worktree' })).resolves.toMatchObject({ resumed: true });

    git(['config', '--unset-all', 'core.fakeSelection'], path.join(taskRoot, 'repos', 'gateway_app'), true);
    await expect(startTask(root, 'resume-fake', [], {}, { ...options, ...pairs })).resolves.toMatchObject({ resumed: true });
    expect((await fs.readdir(path.join(taskRoot, 'quarantine'))).length).toBeGreaterThan(0);

    await addBusinessRepo(root, 'webapp', 'gateway_app', { type: 'fake', selectors: ['pkg-c'] });
    await expect(startTask(root, 'resume-fake', [], {}, { ...options, ...pairs })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Existing task uses different checkout settings.'
    });
  });

  it('removes what a failed provision created, so a resume does not quarantine it and end plans the repo as never created', async () => {
    let failing = true;
    const provider = fakeCheckoutProvider();
    // Clones, then fails at a later step, as a provider does with a selector that does not exist.
    useFakeCheckoutProvider({
      provision(context) {
        if (!failing) return provider.provision(context);
        git(['clone', '--branch', context.repo.base_ref, context.repo.source.git_url as string, context.repoPath]);
        throw validationError('Unknown fake selector.', 'Fix the selector.');
      }
    });
    const pairs = { ...options, businessRepoPairs: ['webapp/gateway_app'] };
    const failed = await startTask(root, 'partial-fake', [], {}, pairs).catch((error: unknown) => error) as { details: { taskRoot: string } };
    expect(failed).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Unknown fake selector.' });
    const taskRoot = failed.details.taskRoot;
    const repoPath = path.join(taskRoot, 'repos', 'gateway_app');
    await expect(fs.stat(repoPath)).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(startTask(root, 'partial-fake', [], {}, pairs)).rejects.toMatchObject({ message: 'Unknown fake selector.' });
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toEqual([]);
    const plan = await endTask(root, taskRoot, false);
    expect(plan).toMatchObject({ dryRun: true, hasBlock: false, plan: { gateway_app: { neverCreated: true } } });

    failing = false;
    await expect(startTask(root, 'partial-fake', [], {}, pairs)).resolves.toMatchObject({ resumed: true, doctor: { operational: true } });
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toEqual([]);
    expect(git(['branch', '--show-current'], repoPath).stdout.trim()).toBe((await readManifest(taskRoot)).repos.gateway_app.task_branch);
  });

  // A provider repo comes from a business, so add-repo writes its manifest entry with the business membership and the
  // provider's checkout before the provision that fails here.
  async function failedProviderAddRepo(slug: string): Promise<{ taskRoot: string; repoPath: string; control: { failing: boolean } }> {
    const control = { failing: true };
    const provider = fakeCheckoutProvider();
    useFakeCheckoutProvider({
      provision(context) {
        if (!control.failing) return provider.provision(context);
        git(['clone', '--branch', context.repo.base_ref, context.repo.source.git_url as string, context.repoPath]);
        throw validationError('Unknown fake selector.', 'Fix the selector.');
      }
    });
    const taskRoot = (await startTask(root, slug, ['extra_repo'], {}, options)).taskRoot as string;
    await expect(addReposToTask(root, taskRoot, [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Unknown fake selector.'
    });
    return { taskRoot, repoPath: path.join(taskRoot, 'repos', 'gateway_app'), control };
  }

  it('removes the checkout of a provider repo whose add-repo provision failed, names it in a later add-repo doctor failure, and finishes it with the business selection', async () => {
    const { taskRoot, repoPath, control } = await failedProviderAddRepo('add-provider-fails');
    await expect(fs.stat(repoPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readManifest(taskRoot)).repos.gateway_app).toMatchObject({ base_ref_resolved_sha: null, runtime: { businesses: ['webapp'] } });

    const task = path.basename(taskRoot);
    const failed = await addReposToTask(root, taskRoot, ['service_api'], {}, options).catch((error: unknown) => error) as { hint: string };
    expect(failed).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Task doctor failed after add-repo.', details: { taskRoot, incompleteRepos: ['gateway_app'] } });
    expect(failed.hint).toContain(`\`betty remove-repo ${task} --repo gateway_app --json\``);
    expect(failed.hint).not.toContain('--repair');

    control.failing = false;
    await expect(addReposToTask(root, taskRoot, [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] })).resolves.toMatchObject({
      addedRepos: ['gateway_app'], alreadyPresentRepos: [], doctor: { operational: true }
    });
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toEqual([]);
    expect(git(['branch', '--show-current'], repoPath).stdout.trim()).toBe((await readManifest(taskRoot)).repos.gateway_app.task_branch);
  });

  // An existing repo must match the request's checkout and business membership (assertExistingRepoSelectionCompatible),
  // so the hint selects a repo that came from a business, as every provider repo does, with `--business-repo`.
  it('finishes a provider repo left by a failed add-repo with the add-repo command of the doctor failure hint', async () => {
    const { taskRoot, repoPath, control } = await failedProviderAddRepo('add-provider-hint');
    const failed = await addReposToTask(root, taskRoot, ['service_api'], {}, options).catch((error: unknown) => error) as { hint: string };
    const hinted = /Finish them with `betty (add-repo [^`]+)`/.exec(failed.hint)?.[1];
    expect(hinted).toBeDefined();

    control.failing = false;
    const finished = await runCli((hinted as string).split(' '), { root });
    expect(finished.exitCode === 0 ? null : JSON.parse(finished.stderr).error).toBeNull();
    expect(JSON.parse(finished.stdout).data).toMatchObject({ addedRepos: ['gateway_app'] });
    expect(git(['branch', '--show-current'], repoPath).stdout.trim()).toBe((await readManifest(taskRoot)).repos.gateway_app.task_branch);
  });

  it('selects each repo in the hint the way the task holds it, a full repo of a business and a provider repo of two included, and names remove-repo only when it takes them all', async () => {
    let failing = true;
    const provider = fakeCheckoutProvider();
    // Without a restore block remove-repo refuses the provider's repos.
    useFakeCheckoutProvider({
      restore: undefined,
      provision(context) {
        if (!failing) return provider.provision(context);
        git(['clone', '--branch', context.repo.base_ref, context.repo.source.git_url as string, context.repoPath]);
        throw validationError('Unknown fake selector.', 'Fix the selector.');
      }
    });
    const taskRoot = (await startTask(root, 'hint-businesses', ['extra_repo'], {}, options)).taskRoot as string;
    const task = path.basename(taskRoot);
    // gateway_app joins through webapp and growth and fails; service_api, a full checkout of webapp, is never reached.
    await expect(addReposToTask(root, taskRoot, [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app', 'growth/gateway_app', 'webapp/service_api'] }))
      .rejects.toMatchObject({ message: 'Unknown fake selector.' });

    const failed = await addReposToTask(root, taskRoot, ['extra_repo'], {}, options).catch((error: unknown) => error) as { hint: string };
    const finish = `add-repo ${task} --business-repo webapp/gateway_app --business-repo growth/gateway_app --business-repo webapp/service_api --json`;
    expect(failed).toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Task doctor failed after add-repo.', details: { incompleteRepos: ['gateway_app', 'service_api'] },
      hint: `These repos have no finished checkout: gateway_app, service_api. Finish them with \`betty ${finish}\`. Run \`betty doctor ${task} --json\` for details before using this workspace.`
    });

    failing = false;
    const finished = await runCli(finish.split(' '), { root });
    expect(finished.exitCode === 0 ? null : JSON.parse(finished.stderr).error).toBeNull();
    expect(JSON.parse(finished.stdout).data).toMatchObject({ addedRepos: ['gateway_app', 'service_api'], alreadyPresentRepos: [], doctor: { operational: true } });
    const manifest = await readManifest(taskRoot);
    expect(manifest.repos.gateway_app.runtime).toMatchObject({ businesses: ['webapp', 'growth'], fake: { selectors: ['pkg-a', 'pkg-b'] } });
    expect(manifest.repos.service_api.runtime).toMatchObject({ businesses: ['webapp'], checkout: { type: 'full' } });
    expect(git(['branch', '--show-current'], path.join(taskRoot, 'repos', 'service_api')).stdout.trim()).toBe(manifest.repos.service_api.task_branch);
  });

  it('reports the provider\'s error when the checkout a failed provision created cannot be removed, and the next resume quarantines what is left', async () => {
    // The clone's parent is left without write permission, so neither removal attempt can unlink the clone.
    let reposDir = '';
    useFakeCheckoutProvider({
      provision(context) {
        git(['clone', '--branch', context.repo.base_ref, context.repo.source.git_url as string, context.repoPath]);
        reposDir = path.dirname(context.repoPath);
        chmodSync(reposDir, 0o555);
        throw validationError('Unknown fake selector.', 'Fix the selector.');
      }
    });
    try {
      await expect(startTask(root, 'cleanup-fails', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR', message: 'Unknown fake selector.', hint: expect.stringMatching(/^Fix the selector\./)
      });
    } finally {
      chmodSync(reposDir, 0o755);
    }
    // What the removal could not take stays, and a resume moves it into quarantine/ as before.
    await expect(fs.stat(path.join(reposDir, 'gateway_app'))).resolves.toBeDefined();
    useFakeCheckoutProvider();
    const taskRoot = path.dirname(reposDir);
    await expect(startTask(root, 'cleanup-fails', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] })).resolves.toMatchObject({
      resumed: true, doctor: { operational: true }
    });
    expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toHaveLength(1);
    expect(git(['branch', '--show-current'], path.join(reposDir, 'gateway_app')).stdout.trim()).toBe((await readManifest(taskRoot)).repos.gateway_app.task_branch);
  });

  it('refuses a registry that lost its git_url at start, and a source that changed on resume', async () => {
    const registry = { source_preference: 'local-first' as const, base_ref: 'main', read_only: false };
    await writeRegistry(root, { repos: { gateway_app: { ...registry, local_path: path.join(sources, 'live-source') } } });
    await expect(startTask(root, 'no-url', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Fake checkout requires a repo git_url.'
    });

    await writeRegistry(root, { repos: { gateway_app: { git_url: liveRemote, source_preference: 'git-url-first', base_ref: 'main', read_only: false } } });
    await startTask(root, 'source-drift', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] });
    await writeRegistry(root, { repos: { gateway_app: { git_url: `${liveRemote}.moved`, source_preference: 'git-url-first', base_ref: 'main', read_only: false } } });
    await expect(startTask(root, 'source-drift', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Repository source has changed since this task was created.'
    });
  });

  it('refuses an existing repo whose checkout type, backend, business membership or base ref differs, on resume and on add-repo', async () => {
    const provider = await startTask(root, 'conflicts', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] });
    // Only a worktree records the main/master fallback it took, so a provider repo's base ref is compared as written.
    await expect(startTask(root, 'conflicts', [], { baseRefs: { gateway_app: 'master' } }, { ...options, businessRepoPairs: ['webapp/gateway_app'] })).rejects.toMatchObject({
      message: 'Existing task uses different base refs.'
    });
    // The same repo selected as a full checkout where the task holds it with the provider.
    await expect(startTask(root, 'conflicts', ['gateway_app'], {}, options)).rejects.toMatchObject({ message: 'Existing task uses different checkout settings.' });
    await expect(addReposToTask(root, provider.taskRoot as string, ['gateway_app'], {}, { deps: 'off' })).rejects.toMatchObject({ message: 'Task already has repo with different checkout settings.' });

    const full = (await startTask(root, 'conflicts-full', ['service_api'], {}, options)).taskRoot as string;
    await expect(addReposToTask(root, full, ['service_api'], {}, { deps: 'off', repoBackend: 'dangerously-cursor-source' })).rejects.toMatchObject({
      message: 'Task already has repo with different repo backend settings.'
    });
    await expect(addReposToTask(root, full, [], {}, { deps: 'off', businessRepoPairs: ['webapp/service_api'] })).rejects.toMatchObject({
      message: 'Task already has repo with different business membership.'
    });
    await expect(addReposToTask(root, full, ['service_api'], { baseRefs: { service_api: 'release' } }, { deps: 'off' })).rejects.toMatchObject({
      message: 'Task already has repo with different base ref.'
    });
  });

  it('refreshes only the full repos from their local sources when a start also holds a provider repo', async () => {
    const started = await startTask(root, 'refresh-mixed', ['extra_repo'], {}, { deps: 'off', businessRepoPairs: ['webapp/gateway_app'] });
    expect(started.localRefresh).toMatchObject({ enabled: true, repos: [expect.objectContaining({ repo: 'extra_repo' })] });
    expect((started.localRefresh as { repos: unknown[] }).repos).toHaveLength(1);
  });

  it('adds provider repos to an existing task, refreshing only the full ones, and keeps them beside a source-backed repo', async () => {
    const started = await startTask(root, 'add-fake', ['service_api'], {}, options);
    const taskRoot = started.taskRoot as string;
    const added = await addReposToTask(root, taskRoot, [], {}, { deps: 'off', businessRepoPairs: ['webapp/gateway_app'] });
    expect(added).toMatchObject({ addedRepos: ['gateway_app'], alreadyPresentRepos: [], localRefresh: { enabled: true, repos: [] }, doctor: { ok: true } });
    expect((await readManifest(taskRoot)).repos.gateway_app.runtime).toMatchObject({ checkout: { type: 'fake' }, fake: { selectors: ['pkg-a'] } });

    const mixed = await addReposToTask(root, taskRoot, ['extra_repo'], {}, { deps: 'off', repoBackend: 'dangerously-cursor-source', businessRepoPairs: ['webapp/gateway_app'] });
    expect(mixed).toMatchObject({ addedRepos: ['extra_repo'], alreadyPresentRepos: ['gateway_app'], doctor: { ok: true } });
    expect((await readManifest(taskRoot)).repos.gateway_app.runtime.materialization).toEqual({ type: 'fake' });

    await expect(addReposToTask(root, taskRoot, [], {}, { deps: 'off', businessRepoPairs: ['growth/gateway_app'] })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'Task already has repo with different checkout settings.'
    });
  });

  it('asks the provider to check its repos before anything is persisted, on start and on add-repo, but not on a dry run', async () => {
    const calls: unknown[] = [];
    useFakeCheckoutProvider({
      preflight(input) {
        calls.push(input);
        if (calls.length > 2) throw validationError('The fake tool is missing.', 'Install it.');
      }
    });
    const first = await startTask(root, 'preflight', ['service_api'], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] });
    expect(calls).toEqual([{ command: 'start', repos: ['gateway_app'] }]);
    // Adding only a full repo still checks the provider's existing repos.
    await addReposToTask(root, first.taskRoot as string, ['extra_repo'], {}, { deps: 'off' });
    expect(calls).toEqual([{ command: 'start', repos: ['gateway_app'] }, { command: 'add-repo', repos: ['gateway_app'] }]);

    const tasksBefore = await fs.readdir(path.join(root, 'tasks'));
    await expect(startTask(root, 'dry', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'], dryRun: true })).resolves.toMatchObject({ dryRun: true });
    expect(calls).toHaveLength(2);
    await expect(startTask(root, 'refused', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR', message: 'The fake tool is missing.'
    });
    expect(await fs.readdir(path.join(root, 'tasks'))).toEqual(tasksBefore);
  });

  it('reports the provider checks in doctor and repairs a wrong or missing origin of a non-worktree repo', async () => {
    const started = await startTask(root, 'repair-fake', [], {}, { ...options, businessRepoPairs: ['webapp/gateway_app'] });
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'gateway_app');

    git(['config', '--unset-all', 'core.fakeSelection'], repoPath, true);
    const unhealthy = await doctorTask(taskRoot);
    expect(unhealthy.ok).toBe(false);
    expect(unhealthy.checks as unknown[]).toEqual(expect.arrayContaining([expect.objectContaining({ repo: 'gateway_app', check: 'fake-selection', ok: false, state: 'error', category: 'fake-materialization' })]));
    git(['config', 'core.fakeSelection', 'pkg-a'], repoPath);

    git(['remote', 'set-url', 'origin', path.join(sources, 'wrong.git')], repoPath);
    const repaired = await doctorTask(taskRoot, { repair: 'execute' });
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(liveRemote);
    expect((repaired.repair as { actions: unknown[] }).actions).toEqual(expect.arrayContaining([expect.objectContaining({ repo: 'gateway_app', check: 'origin', status: 'applied' })]));

    git(['remote', 'remove', 'origin'], repoPath);
    await doctorTask(taskRoot, { repair: 'execute' });
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(liveRemote);
    expect((await doctorTask(taskRoot)).ok).toBe(true);
  });
});
