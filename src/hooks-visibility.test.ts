// What an agent sees of the Hooks of a task without reading run records: the runs in lifecycle results and `status`, the
// command that waits for them, `hooks wait --task`, and the filters of `hooks status`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOOK_STATUSES, hookStore, listHookRuns, newHookId, readRun, saveRun, waitForHook, waitForTaskHooks, type HookRun, type HookStatus } from './hooks-store.js';
import { DEFAULT_IDENTITY } from './identity.js';
import { runCli } from './index.js';
import { dispatchHookEvent, prepareHookEvent, successfulHookResult } from './hooks.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { externalTimeout } from './testing/external-timeout.js';
import { jsonSchemaDirectory, makeTempDir, resetTestDistribution, useDistribution } from './testing/index.js';

const tsx = createRequire(import.meta.url).resolve('tsx');
const entry = fileURLToPath(new URL('./index.ts', import.meta.url));

let base: string;
let root: string;
let config: string;
let sources: string;
let gate: string;

beforeEach(async () => {
  base = await makeTempDir('betty-hooks-visible-');
  [root, config, sources, gate] = ['root', 'config', 'sources', 'gate'].map((name) => path.join(base, name)) as [string, string, string, string];
  await fs.mkdir(config);
  await fs.mkdir(sources);
  vi.stubEnv('BETTY_CONFIG_HOME', config);
  await initRoot(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface Output { code: number; stdout: string; data: any; error: any; envelope: any }

const cli = (...args: string[]): Promise<Output> => cliIn(root, ...args);

async function cliIn(agentRoot: string, ...args: string[]): Promise<Output> {
  const out: string[] = [];
  const err: string[] = [];
  let code = 0;
  await runCli(['node', 'betty', '--no-auto-update', '--root', agentRoot, '--json', ...args], {
    stdout: (value) => out.push(value), stderr: (value) => err.push(value), setExitCode: (value) => { code = value; }
  });
  const envelope = JSON.parse(out.length ? out.join('\n') : err.join('\n'));
  return { code, stdout: out.join('\n'), data: envelope.data, error: envelope.error, envelope };
}

async function ok(...args: string[]): Promise<any> {
  const result = await cli(...args);
  expect(result.code, JSON.stringify(result.error)).toBe(0);
  return result.data;
}

async function valid(name: string, envelope: unknown): Promise<void> {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  for (const file of await fs.readdir(jsonSchemaDirectory())) {
    if (file.endsWith('.schema.json')) ajv.addSchema(JSON.parse(await fs.readFile(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
  }
  const validate = ajv.getSchema(`${name}.schema.json`)!;
  expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
}

// Scripts of the Hooks below: `pass`, `fail`, and `wait`, which goes on until the gate file exists.
const SCRIPTS = {
  'pass.mjs': 'process.exit(0);\n',
  'fail.mjs': 'process.exit(3);\n',
  'wait.mjs': "import fs from 'node:fs';\nwhile (!fs.existsSync(process.argv[2])) await new Promise((resolve) => setTimeout(resolve, 20));\n"
};
const hook = (id: string, script: keyof typeof SCRIPTS, events: string[], extra: Record<string, unknown> = {}) =>
  ({ id, enabled: true, events, script, interpreter: process.execPath, args: [gate], ...extra });

async function hooksIn(directory: string, file: string, hooks: unknown[]): Promise<void> {
  for (const [name, text] of Object.entries(SCRIPTS)) await fs.writeFile(path.join(directory, name), text);
  await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
  await fs.writeFile(path.join(directory, file), JSON.stringify({ schema_version: 1, hooks }));
}
const globalHooks = (...hooks: unknown[]) => hooksIn(config, 'hooks.json', hooks);

async function repo(name: string, ...hooks: unknown[]): Promise<void> {
  const source = path.join(sources, name);
  await fs.mkdir(source);
  await hooksIn(source, '.betty/hooks.json', hooks);
  for (const args of [['init', '-b', 'main'], ['config', 'user.email', 'hooks@example.local'], ['config', 'user.name', 'Hook test'], ['add', '.'], ['commit', '-m', 'fixture']]) git(args, source);
  await scanRepos(root, sources, true);
}

const CREATED = ['workspace.create.after'];

// Records of runs that no process works on, copied from a real one. `minute` orders them.
async function records(sample: HookRun, statuses: HookStatus[]): Promise<HookRun[]> {
  const runs = statuses.map((status, minute): HookRun => ({
    ...sample, id: newHookId(), hookId: `record-${minute}`, status, pid: process.pid, heartbeatAt: new Date().toISOString(),
    createdAt: new Date(Date.UTC(2030, 0, 1, 0, minute)).toISOString()
  }));
  for (const run of runs) await saveRun(root, run);
  return runs;
}

async function taskWithRun(slug = 'demo'): Promise<{ id: string; name: string; run: HookRun }> {
  await globalHooks(hook('first', 'pass.mjs', CREATED));
  const started = await ok('start', slug);
  return { id: started.task.id, name: path.basename(started.taskRoot), run: (await listHookRuns(root, started.task.id))[0]! };
}

describe('the Hook runs in status', () => {
  it('are empty for a task without Hooks, whose start names no command to wait', async () => {
    const started = await ok('start', 'quiet');
    expect(started).not.toHaveProperty('hooksWaitCommand');
    const status = await cli('status', 'quiet');
    expect(status.data.hooks).toEqual({ counts: {}, runs: [], truncated: false, readiness: 'unverified' });
    expect(Object.keys(status.data)).toEqual(['task', 'repos', 'hooks']);
    await valid('status-result', status.envelope);
    expect(await ok('hooks', 'wait', '--task', 'quiet')).toEqual({ runs: [], readiness: 'unverified' });
  });

  it('show success and failure without a change of the exit code or of the doctor verdict', async () => {
    await globalHooks(hook('good', 'pass.mjs', CREATED));
    await ok('start', 'fine');
    expect((await ok('status', 'fine')).hooks).toMatchObject({ counts: { succeeded: 1 }, runs: [{ hookId: 'good', status: 'succeeded' }] });

    await globalHooks(hook('good', 'pass.mjs', CREATED), hook('install', 'fail.mjs', CREATED));
    const started = await ok('start', 'broken');
    const status = await cli('status', 'broken');
    expect(status.code).toBe(0);
    await valid('status-result', status.envelope);
    expect(status.data.hooks).toMatchObject({ counts: { succeeded: 1, failed: 1 }, truncated: false, readiness: 'unverified' });
    // Each entry is the one of the start result, with the event and the time.
    const [summary] = started.hooks.slice(-1);
    const listed = [...status.data.hooks.runs].sort((a, b) => a.hookId.localeCompare(b.hookId));
    expect(listed).toEqual([...summary.runs].sort((a: any, b: any) => a.hookId.localeCompare(b.hookId))
      .map((run: any) => ({ ...run, event: 'workspace.create.after', createdAt: expect.any(String) })));
    expect(listed[1]).toMatchObject({ hookId: 'install', repo: null, status: 'failed', mode: 'sync', error: 'Hook exited with code 3.', exitCode: 3 });
    expect(await ok('doctor', 'broken')).toMatchObject({ ok: true, health: 'healthy', operational: true });
  });

  it('are the newest 20, newest first, with the count of all of them', async () => {
    const { name, run } = await taskWithRun();
    const runs = await records(run, Array.from({ length: 19 }, () => 'succeeded'));
    expect((await ok('status', name)).hooks).toMatchObject({ counts: { succeeded: 20 }, truncated: false });
    const failed = { ...run, id: newHookId(), hookId: 'latest', status: 'failed' as const, createdAt: new Date(Date.UTC(2031, 0, 1)).toISOString() };
    await saveRun(root, failed);
    const status = await cli('status', name);
    await valid('status-result', status.envelope);
    expect(status.data.hooks.counts).toEqual({ succeeded: 20, failed: 1 });
    expect(status.data.hooks.truncated).toBe(true);
    // The oldest one, of the start, is left out.
    expect(status.data.hooks.runs.map((item: { id: string }) => item.id)).toEqual([failed.id, ...runs.map((item) => item.id).reverse()]);
  });

  it('say that they could not be read, and do not fail status, when a run record is damaged', async () => {
    const { name, run } = await taskWithRun();
    const damaged = newHookId();
    const file = path.join(hookStore(root), 'runs', `${damaged}.json`);
    await fs.writeFile(file, '{damaged');
    const damage = () => { try { return JSON.parse('{damaged') as string; } catch (error) { return (error as Error).message; } };
    const status = await cli('status', name);
    expect(status.code).toBe(0);
    expect(status.data.task.slug).toBe('demo');
    expect(status.data.hooks).toEqual({ counts: {}, runs: [], truncated: false, readiness: 'unverified', error: `The Hook runs could not be read: ${damage()} (${file})` });
    await valid('status-result', status.envelope);
    // The lists fail with the code, exit code and message they always had, and name the file; so does a wait for the task.
    for (const args of [['status', '--task', name], ['status'], ['status', damaged], ['wait', damaged], ['wait', '--task', name]]) {
      const failed = await cli('hooks', ...args);
      expect(failed.code, args.join(' ')).toBe(5);
      expect(failed.error, args.join(' ')).toEqual({ code: 'UNEXPECTED_ERROR', message: damage(), details: { filePath: file } });
    }
    // Another run is waited for by its ID all the same.
    expect((await ok('hooks', 'wait', run.id)).status).toBe('succeeded');

    // A record that is valid JSON and no run keeps its own code.
    await fs.writeFile(file, 'null');
    const empty = await cli('hooks', 'status', '--task', name);
    expect(empty.code).toBe(1);
    expect(empty.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Hook run does not exist.', details: { runId: damaged, filePath: file } });
    // An unknown run ID names no file: there is none.
    const unknown = newHookId();
    expect((await cli('hooks', 'status', unknown)).error).toEqual({ code: 'VALIDATION_ERROR', message: 'Hook run does not exist.', details: { runId: unknown } });
  });

  it('say so as well when the records cannot be listed at all', async () => {
    const { name } = await taskWithRun();
    const runs = path.join(hookStore(root), 'runs');
    await fs.rename(runs, `${runs}-moved`);
    await fs.writeFile(runs, 'a file');
    const status = await cli('status', name);
    expect(status.code).toBe(0);
    expect(status.data.hooks.error).toMatch(/^The Hook runs could not be read: ENOTDIR.*runs/);
  });

  it('name the run that a retry repeats, and keep the failed one', async () => {
    await globalHooks(hook('install', 'wait.mjs', CREATED, { timeout_ms: 300 }));
    const started = await ok('start', 'demo');
    const [failed] = started.hooks.at(-1).runs;
    expect(failed).toMatchObject({ status: 'timed-out', retryOf: null });
    await fs.writeFile(gate, 'open');
    const retried = await ok('hooks', 'retry', failed.id, '--key', 'again');
    const status = await cli('status', 'demo');
    await valid('status-result', status.envelope);
    expect(status.data.hooks.counts).toEqual({ succeeded: 1, 'timed-out': 1 });
    expect(status.data.hooks.runs.map((run: any) => [run.id, run.status, run.retryOf])).toEqual([[retried.id, 'succeeded', failed.id], [failed.id, 'timed-out', null]]);
  });
});

describe('the runs in lifecycle results', () => {
  it('name their repository, and the command that waits for those that go on', async () => {
    const all = ['workspace.create.after', 'workspace.repos.added', 'workspace.destroy.before', 'workspace.destroy.after'];
    const slow = hook('install', 'wait.mjs', ['workspace.create.after', 'workspace.repos.added'], { mode: 'async' });
    await globalHooks(hook('global', 'pass.mjs', all));
    await repo('web', slow, hook('notify', 'pass.mjs', ['workspace.destroy.after'], { mode: 'async' }));
    await repo('api', slow);
    const repos = (result: any) => result.hooks.at(-1).runs.map((run: any) => [run.hookId, run.repo]);

    const started = await cli('start', 'demo', '--repo', 'web', '--no-refresh-local');
    const name = path.basename(started.data.taskRoot);
    expect(repos(started.data)).toEqual([['global', null], ['install', 'web']]);
    expect(started.data.hooksWaitCommand).toBe(`betty hooks wait --task ${name} --json`);
    await valid('start-result', started.envelope);

    const added = await cli('add-repo', name, '--repo', 'api', '--no-refresh-local');
    expect(repos(added.data)).toEqual([['global', null], ['install', 'api']]);
    expect(added.data.hooksWaitCommand).toBe(`betty hooks wait --task ${name} --json`);
    await valid('add-repo-result', added.envelope);

    const child = await cli('child', 'create', name, 'kid', '--repo', 'web');
    const kid = path.basename(child.data.taskRoot);
    expect(repos(child.data)).toEqual([['global', null], ['install', 'web']]);
    expect(child.data.hooksWaitCommand).toBe(`betty hooks wait --task ${kid} --json`);
    await valid('child-create-result', child.envelope);

    // The command runs as it is printed (the root is given here as it was before), and then nothing is left to wait for.
    await fs.writeFile(gate, 'open');
    for (const result of [started, child]) {
      const [program, ...args] = result.data.hooksWaitCommand.split(' ');
      expect(program).toBe('betty');
      const waited = await ok(...args);
      expect(waited.runs.every((run: HookRun) => run.status === 'succeeded')).toBe(true);
    }
    // A resumed start fires no Hook, and none of an earlier command goes on.
    expect(await ok('start', 'demo', '--repo', 'web', '--repo', 'api', '--no-refresh-local')).not.toHaveProperty('hooksWaitCommand');

    await ok('end', kid, '--execute', '--archive-untracked', '--reclaim-sync');
    const ended = await cli('end', name, '--execute', '--archive-untracked', '--reclaim-sync');
    expect(ended.data.hooks.map((summary: any) => summary.runs.map((run: any) => [run.hookId, run.repo]))).toEqual([
      [['global', null]], [['global', null], ['notify', 'web']]
    ]);
    // `hooks wait --task` takes an active task, and this one is gone.
    expect(ended.data).not.toHaveProperty('hooksWaitCommand');
    await valid('end-result', ended.envelope);
    const notify = ended.data.hooks[1].runs[1].id;
    expect((await waitForHook(root, notify, externalTimeout(10))).status).toBe('succeeded');
  }, externalTimeout(60_000));

  it('name the command to wait in a start that resumes the task while a Hook of the first one goes on', async () => {
    await globalHooks(hook('install', 'wait.mjs', CREATED, { mode: 'async' }));
    const first = await ok('start', 'demo');
    const command = `betty hooks wait --task ${path.basename(first.taskRoot)} --json`;
    const resumed = await cli('start', 'demo');
    expect(resumed.data).toMatchObject({ resumed: true, hooks: [], hooksWaitCommand: command });
    await valid('start-result', resumed.envelope);
    // Neither a plan nor another task has it.
    expect(await ok('start', 'demo', '--dry-run')).not.toHaveProperty('hooksWaitCommand');
    await globalHooks();
    await ok('start', 'other');
    expect(await ok('start', 'other')).not.toHaveProperty('hooksWaitCommand');

    // Records that cannot be read: nothing is known about the Hooks, and the task is resumed all the same.
    const damaged = path.join(hookStore(root), 'runs', `${newHookId()}.json`);
    await fs.writeFile(damaged, '{damaged');
    const unread = await cli('start', 'demo');
    expect(unread.code).toBe(0);
    expect(unread.data).toMatchObject({ resumed: true, mainOperation: 'succeeded' });
    expect(unread.data).not.toHaveProperty('hooksWaitCommand');
    await fs.rm(damaged);

    await fs.writeFile(gate, 'open');
    expect((await ok(...command.split(' ').slice(1))).runs.map((run: HookRun) => run.status)).toEqual(['succeeded']);
    expect(await ok('start', 'demo')).not.toHaveProperty('hooksWaitCommand');
  });

  it('name no command to wait in a resumed start for a run that does not end by itself', async () => {
    const { run } = await taskWithRun();
    await records(run, ['prepared', 'unknown', 'failed']);
    expect(await ok('start', 'demo')).not.toHaveProperty('hooksWaitCommand');
  });

  it('name no command to wait when every Hook has ended', async () => {
    await globalHooks(hook('sync', 'fail.mjs', CREATED));
    expect(await ok('start', 'demo')).not.toHaveProperty('hooksWaitCommand');
  });

  it('name the program of the distribution', async () => {
    await globalHooks(hook('slow', 'wait.mjs', CREATED, { mode: 'async' }));
    // A root of the previous name keeps its files; the command is that of the running program.
    useDistribution({ identity: { ...DEFAULT_IDENTITY, name: 'other', legacyNames: ['betty'] } });
    try {
      const started = await ok('start', 'demo');
      expect(started.hooksWaitCommand).toBe(`other hooks wait --task ${path.basename(started.taskRoot)} --json`);
    } finally {
      resetTestDistribution();
      await fs.writeFile(gate, 'open');
    }
  });
});

describe('hooks wait --task', () => {
  it('returns when the last run has ended, with what hooks status --task lists, also when one failed', async () => {
    await globalHooks(hook('broken', 'fail.mjs', CREATED), hook('slow', 'wait.mjs', CREATED, { mode: 'async' }));
    const started = await ok('start', 'demo');
    const waiting = cli('hooks', 'wait', '--task', 'demo', '--timeout', '30');
    let returned = false;
    void waiting.then(() => { returned = true; });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(returned).toBe(false);
    await fs.writeFile(gate, 'open');
    const waited = await waiting;
    expect(waited.code).toBe(0);
    expect(waited.data.runs.map((run: HookRun) => [run.hookId, run.status]).sort()).toEqual([['broken', 'failed'], ['slow', 'succeeded']]);
    expect(waited.data).toEqual(await ok('hooks', 'status', '--task', path.basename(started.taskRoot)));
    expect((await ok('status', 'demo')).hooks.counts).toEqual({ failed: 1, succeeded: 1 });
  });

  it('times out with the runs that are left, and cancels none of them', async () => {
    await globalHooks(hook('quick', 'pass.mjs', CREATED), hook('slow', 'wait.mjs', CREATED, { mode: 'async' }));
    const started = await ok('start', 'demo');
    const slow = started.hooks.at(-1).runs.find((run: { hookId: string }) => run.hookId === 'slow');
    for (const timeout of ['0', '0.3']) {
      const result = await cli('hooks', 'wait', '--task', 'demo', '--timeout', timeout);
      expect(result.code).toBe(2);
      expect(result.error).toMatchObject({ code: 'BLOCKING_STATE', message: 'Timed out waiting for the Hooks of the task; none of them has been cancelled.', hint: expect.stringContaining('Run the command again') });
      expect(result.error.details).toEqual({ taskId: started.task.id, runIds: [slow.id], subcode: 'hook-running', retryable: true });
    }
    expect(['queued', 'running']).toContain((await readRun(root, slow.id)).status);
    await fs.writeFile(gate, 'open');
    expect((await ok('hooks', 'wait', '--task', 'demo')).runs).toHaveLength(2);
    expect((await readRun(root, slow.id)).status).toBe('succeeded');
  });

  it('does not wait for a run that does not end by itself', async () => {
    const { id, name, run } = await taskWithRun();
    await records(run, ['prepared', 'unknown', 'abandoned']);
    // Queued long ago by a process that is gone: observed as unknown.
    await saveRun(root, { ...run, id: newHookId(), status: 'queued', pid: 2147483647, createdAt: new Date(Date.UTC(2030, 1, 1)).toISOString() });
    const waited = await ok('hooks', 'wait', '--task', name, '--timeout', '0');
    expect(waited.runs.map((item: HookRun) => item.status)).toEqual(['succeeded', 'prepared', 'unknown', 'abandoned', 'unknown']);
    expect(await waitForTaskHooks(root, id, 0)).toHaveLength(5);
  });

  it('also waits for a run that starts while it waits', async () => {
    const { id, run } = await taskWithRun();
    const [first, second] = await records(run, ['running', 'running']) as [HookRun, HookRun];
    await fs.rm(path.join(hookStore(root), 'runs', `${second.id}.json`));
    const waiting = waitForTaskHooks(root, id, 30);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await saveRun(root, second);
    await saveRun(root, { ...first, status: 'failed' });
    let returned = false;
    void waiting.then(() => { returned = true; });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(returned).toBe(false);
    await saveRun(root, { ...second, status: 'succeeded' });
    expect((await waiting).map((item) => item.status)).toEqual(['succeeded', 'failed', 'succeeded']);
  });

  it('takes either a run ID or a task, and an active one', async () => {
    const { name, run } = await taskWithRun();
    for (const args of [[], [run.id, '--task', name]]) {
      const result = await cli('hooks', 'wait', ...args);
      expect(result.code).toBe(1);
      expect(result.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Choose a run ID or --task.' });
    }
    expect((await ok('hooks', 'wait', run.id)).id).toBe(run.id);
    expect((await cli('hooks', 'wait', '--task', 'nope')).error).toMatchObject({ code: 'CONFIG_ERROR', details: { subcode: 'task-not-found' } });
    expect((await cli('hooks', 'wait', '--task', name, '--timeout', '-1')).error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Invalid --timeout value.' });
  });
});

describe('the borders of hooks wait --task', () => {
  it('returns between two Hooks of a command that is still starting them, with the later ones prepared', async () => {
    const { name, id } = await taskWithRun();
    const taskRoot = path.join(root, 'tasks', name);
    // What a `start` in another session has done before it starts its first Hook.
    const event = await prepareHookEvent(root, taskRoot, await readManifest(taskRoot), 'workspace.create.after', { operation: 'create' });
    const early = await ok('hooks', 'wait', '--task', name, '--timeout', '0');
    expect(early.runs.map((run: HookRun) => run.status)).toEqual(['succeeded', 'prepared']);
    await dispatchHookEvent(root, event, successfulHookResult);
    expect((await waitForTaskHooks(root, id, 30)).map((run) => run.status)).toEqual(['succeeded', 'succeeded']);
  });

  it('times out in a Hook of the task itself, which it waits for as well', async () => {
    const result = path.join(base, 'result.json');
    const script = path.join(config, 'self.mjs');
    await globalHooks({ ...hook('self', 'pass.mjs', CREATED), script: 'self.mjs', args: [tsx, entry, root, result] });
    await fs.writeFile(script, `import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const [tsx, entry, root, result] = process.argv.slice(2);
const { taskRoot } = JSON.parse(fs.readFileSync(process.env.BETTY_HOOK_CONTEXT, 'utf8')).workspace;
const waited = spawnSync(process.execPath, ['--import', tsx, entry, '--no-auto-update', '--root', root, '--json', 'hooks', 'wait', '--task', taskRoot, '--timeout', '1'], { encoding: 'utf8' });
fs.writeFileSync(result, JSON.stringify({ code: waited.status, error: JSON.parse(waited.stderr).error }));
`);
    const started = await ok('start', 'demo');
    const own = started.hooks.at(-1).runs[0];
    expect(own).toMatchObject({ hookId: 'self', status: 'succeeded' });
    expect(JSON.parse(await fs.readFile(result, 'utf8'))).toMatchObject({ code: 2, error: { code: 'BLOCKING_STATE', details: { subcode: 'hook-running', runIds: [own.id] } } });
  }, externalTimeout(60_000));
});

describe('a task of another agent root', () => {
  let other: string;
  let taskRoot: string;
  let id: string;

  // The task is in `other`, where its install still runs; the commands are given `root`.
  beforeEach(async () => {
    other = path.join(base, 'other');
    await initRoot(other);
    await globalHooks(hook('install', 'wait.mjs', CREATED, { mode: 'async' }));
    const started = await cliIn(other, 'start', 'demo');
    ({ taskRoot, task: { id } } = started.data);
  });

  afterEach(async () => {
    await fs.writeFile(gate, 'open');
    await waitForTaskHooks(other, id, 30);
  });

  const HINT = 'The Hook runs of a task are recorded in its own agent root. Run the command again with ';

  it('is refused by hooks wait and hooks status --task, which name the root to pass', async () => {
    for (const command of [['wait', '--timeout', '0'], ['status'], ['status', '--limit', '1']]) {
      const refused = await cli('hooks', ...command, '--task', taskRoot);
      expect(refused.code, command.join(' ')).toBe(1);
      expect(refused.error).toEqual({ code: 'VALIDATION_ERROR', message: 'The task is not in this agent root.', hint: `${HINT}\`--root ${other}\`.`, details: { taskRoot, root, taskAgentRoot: other } });
    }
    // A root without any task is no other case.
    expect((await cliIn(path.join(base, 'empty'), 'hooks', 'wait', '--task', taskRoot)).error).toMatchObject({ code: 'VALIDATION_ERROR', details: { taskAgentRoot: other } });
    // As the hint says.
    expect((await cliIn(other, 'hooks', 'wait', '--task', taskRoot, '--timeout', '0')).error.details.subcode).toBe('hook-running');
    expect((await cliIn(other, 'hooks', 'status', '--task', taskRoot)).data.runs).toHaveLength(1);
  });

  it('does not fail status, whose hooks say that the runs are not known', async () => {
    const status = await cli('status', taskRoot);
    expect(status.code).toBe(0);
    expect(status.data.task.id).toBe(id);
    expect(status.data.hooks).toEqual({ counts: {}, runs: [], truncated: false, readiness: 'unverified', error: `The task is not in this agent root. ${HINT}\`--root ${other}\`.` });
    await valid('status-result', status.envelope);
    const own = await cliIn(other, 'status', taskRoot);
    expect(own.data.hooks).not.toHaveProperty('error');
    expect(own.data.hooks.runs).toHaveLength(1);
  });

  it('is recognised as `.` in its directory, and accepted there with its own root', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(taskRoot);
    for (const command of [['hooks', 'wait', '--timeout', '0', '--task', '.'], ['hooks', 'status', '--task', '.']]) {
      expect((await cli(...command)).error).toMatchObject({ code: 'VALIDATION_ERROR', details: { taskRoot, taskAgentRoot: other } });
    }
    expect((await cli('status', '.')).data.hooks.error).toContain(`\`--root ${other}\`.`);
    expect((await cliIn(other, 'hooks', 'wait', '--timeout', '0', '--task', '.')).error.details.subcode).toBe('hook-running');
    expect((await cliIn(other, 'hooks', 'status', '--task', '.')).data.runs).toHaveLength(1);
    expect((await cliIn(other, 'status', '.')).data.hooks.runs).toHaveLength(1);
  });

  it('is no task of another root when a symbolic link leads to the root, its tasks or the task', async () => {
    const links = path.join(base, 'links');
    await fs.mkdir(links);
    await fs.symlink(other, path.join(links, 'root'));
    await fs.symlink(taskRoot, path.join(links, 'task'));
    const alias = path.join(links, 'root');
    const name = path.basename(taskRoot);
    for (const [agentRoot, task] of [[alias, taskRoot], [other, path.join(alias, 'tasks', name)], [alias, path.join(alias, 'tasks', name)], [alias, name], [other, path.join(links, 'task')], [alias, path.join(links, 'task')]] as const) {
      expect((await cliIn(agentRoot, 'hooks', 'status', '--task', task)).data?.runs, `${agentRoot} ${task}`).toHaveLength(1);
      expect((await cliIn(agentRoot, 'hooks', 'wait', '--task', task, '--timeout', '0')).error.details.subcode).toBe('hook-running');
      expect((await cliIn(agentRoot, 'status', task)).data.hooks).not.toHaveProperty('error');
    }
    // From the wrong root, the link to the task still leads to the right one.
    expect((await cli('hooks', 'status', '--task', path.join(links, 'task'))).error.details).toEqual({ taskRoot: path.join(links, 'task'), root, taskAgentRoot: await fs.realpath(other) });
    // tasks/ of a root may be a link itself.
    await fs.rename(path.join(other, 'tasks'), path.join(base, 'elsewhere'));
    await fs.symlink(path.join(base, 'elsewhere'), path.join(other, 'tasks'));
    expect((await cliIn(other, 'hooks', 'status', '--task', path.join(base, 'elsewhere', name))).data.runs).toHaveLength(1);
  });

  it('is told apart from a copy of a task directory in the same root, whose id is not unique', async () => {
    await fs.cp(taskRoot, `${taskRoot}-copy`, { recursive: true });
    expect((await cliIn(other, 'hooks', 'status', '--task', `${taskRoot}-copy`)).data.runs).toHaveLength(1);
    expect((await cliIn(other, 'status', taskRoot)).data.hooks.runs).toHaveLength(1);
  });

  it('asks for the root in general when the directory is in none', async () => {
    const stray = path.join(base, 'stray', 'demo');
    await fs.cp(taskRoot, stray, { recursive: true });
    const refused = await cli('hooks', 'wait', '--task', stray);
    expect(refused.error).toMatchObject({ code: 'VALIDATION_ERROR', hint: `${HINT}\`--root <agent-root>\`, the root whose tasks/ directory holds the task.`, details: { taskAgentRoot: null } });
    // A directory called tasks/ alone makes no root.
    await fs.cp(taskRoot, path.join(base, 'stray', 'tasks', 'demo'), { recursive: true });
    expect((await cli('hooks', 'status', '--task', path.join(base, 'stray', 'tasks', 'demo'))).error.details.taskAgentRoot).toBeNull();
  });
});

// The path of a task that `resolveTask` takes though the task is not simply a directory in tasks/ of the root.
describe('the Hook runs of a task', () => {
  // `status`, `hooks status --task` and `hooks wait --task` agree on whose task it is.
  async function runsAt(agentRoot: string, task: string): Promise<{ runs: number } | { message: string; hint: string; details: any }> {
    const listed = await cliIn(agentRoot, 'hooks', 'status', '--task', task);
    const waited = await cliIn(agentRoot, 'hooks', 'wait', '--task', task, '--timeout', '1');
    const { hooks } = (await cliIn(agentRoot, 'status', task)).data;
    if (listed.code === 0) {
      expect([waited.data.runs.length, hooks.runs.length, hooks.error]).toEqual([listed.data.runs.length, listed.data.runs.length, undefined]);
      return { runs: listed.data.runs.length };
    }
    const { code, message, hint, details } = listed.error;
    expect([listed.code, code, waited.code, waited.error]).toEqual([1, 'VALIDATION_ERROR', 1, listed.error]);
    expect(hooks).toMatchObject({ counts: {}, runs: [], error: `${message} ${hint}` });
    return { message, hint, details };
  }

  // Runs the command that a hint has in backticks, in the root the caller gave.
  async function follow(agentRoot: string, hint: string): Promise<Output> {
    const [, command] = /`betty ([^`]+) --json`/.exec(hint)!;
    return cliIn(agentRoot, ...command!.split(' '));
  }

  async function otherRoot(name: string): Promise<string> {
    const other = path.join(base, name);
    await initRoot(other);
    return other;
  }

  it('are listed by its id once it has ended, as the hint for its archive directory says', async () => {
    const { id, name } = await taskWithRun();
    await ok('end', name, '--execute', '--archive-untracked', '--reclaim-sync');
    const { archiveRoot } = (await cli('hooks', 'status', '--task', name)).error.details.archived[0];
    const here = await runsAt(root, archiveRoot);
    expect(here).toEqual({
      message: 'The task has ended.', hint: `The Hook runs of an ended task are listed by its id: \`betty hooks status --task-id ${id} --json\`.`,
      details: { taskRoot: archiveRoot, root, taskAgentRoot: root }
    });
    expect((await follow(root, (here as { hint: string }).hint)).data.runs).toHaveLength(1);

    // From another root, the hint names the root that has the archive as well.
    const other = await otherRoot('other');
    const there = await runsAt(other, archiveRoot);
    expect(there).toEqual({
      message: 'The task is not in this agent root.', hint: `The Hook runs of an ended task are listed by its id: \`betty hooks status --task-id ${id} --root ${root} --json\`.`,
      details: { taskRoot: archiveRoot, root: other, taskAgentRoot: root }
    });
    expect((await follow(other, (there as { hint: string }).hint)).data.runs).toHaveLength(1);

    // archive/ on another disk, reached through a link in the root or directly.
    const moved = path.join(base, 'disk');
    await fs.rename(path.join(root, 'archive'), moved);
    await fs.symlink(moved, path.join(root, 'archive'));
    for (const task of [archiveRoot, path.join(moved, id)]) expect(await runsAt(root, task), task).toMatchObject({ message: 'The task has ended.', details: { taskAgentRoot: root } });
  });

  // Nobody but a person makes such links. The runs are in the root where the task really is.
  it('are those of the root that really has it, when somebody put a link to it into tasks/ of another', async () => {
    const { name } = await taskWithRun();
    const taskRoot = path.join(root, 'tasks', name);
    const [linking, third] = [await otherRoot('linking'), await otherRoot('third')];
    const link = path.join(linking, 'tasks', 'task-linked');
    await fs.symlink(taskRoot, link);
    for (const agentRoot of [linking, third]) {
      expect(await runsAt(agentRoot, link), agentRoot).toMatchObject({ message: 'The task is not in this agent root.', hint: expect.stringContaining(`\`--root ${root}\` and the real path of the task, \`${taskRoot}\`.`), details: { taskAgentRoot: root } });
    }
    expect(await runsAt(root, link)).toEqual({ runs: 1 });
  });

  it('are found by following the hint when such a link is given by its name, which the other root does not have', async () => {
    const [odd, linking] = [await otherRoot("it's odd."), await otherRoot('linking')];
    await globalHooks(hook('install', 'pass.mjs', CREATED));
    const { taskRoot } = (await cliIn(odd, 'start', 'demo')).data;
    await fs.symlink(taskRoot, path.join(linking, 'tasks', 'task-linked'));
    const refused = await runsAt(linking, 'task-linked');
    expect(refused).toMatchObject({ message: 'The task is not in this agent root.', details: { taskRoot: path.join(linking, 'tasks', 'task-linked'), root: linking, taskAgentRoot: odd } });
    expect((await cliIn(odd, 'hooks', 'status', '--task', 'task-linked')).error.details.subcode).toBe('task-not-found');

    // The two pieces in backticks, read as a shell reads them.
    const pieces = [...(refused as { hint: string }).hint.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
    const words = spawnSync('sh', ['-c', `printf '%s\\n' ${pieces.join(' ')}`], { encoding: 'utf8' }).stdout.trimEnd().split('\n');
    expect(words).toEqual(['--root', odd, taskRoot]);
    const [option, agentRoot, task] = words as [string, string, string];
    for (const command of [['hooks', 'status', '--task'], ['hooks', 'wait', '--task']]) {
      expect((await cliIn(linking, ...command, task, option, agentRoot)).data.runs, command.join(' ')).toHaveLength(1);
    }
    expect((await cliIn(linking, 'status', task, option, agentRoot)).data.hooks).toMatchObject({ counts: { succeeded: 1 } });
  });

  it('are found through a link outside every root, also when a copy of the task has the same id', async () => {
    const { name } = await taskWithRun();
    const taskRoot = path.join(root, 'tasks', name);
    await fs.cp(taskRoot, `${taskRoot}-copy`, { recursive: true });
    const link = path.join(base, 'link');
    await fs.symlink(taskRoot, link);
    expect(await runsAt(root, link)).toEqual({ runs: 1 });
  });

  it('stay those of the root when its directory was moved elsewhere and tasks/ has a link to it', async () => {
    const { name } = await taskWithRun();
    const [taskRoot, moved] = [path.join(root, 'tasks', name), path.join(base, 'moved')];
    await fs.rename(taskRoot, moved);
    await fs.symlink(moved, taskRoot);
    expect(await runsAt(root, taskRoot)).toEqual({ runs: 1 });
    // From another root, the link says which one it is; the moved directory itself does not.
    const other = await otherRoot('other');
    expect(await runsAt(other, taskRoot)).toMatchObject({ hint: expect.stringContaining(`\`--root ${root}\`.`), details: { taskAgentRoot: root } });
    expect(await runsAt(other, moved)).toMatchObject({ details: { taskAgentRoot: null } });
  });

  it('are asked for with a root that can be copied from the hint, whatever its path has in it', async () => {
    const odd = await otherRoot("it's odd.");
    await globalHooks(hook('install', 'pass.mjs', CREATED));
    const { taskRoot } = (await cliIn(odd, 'start', 'demo')).data;
    expect(await runsAt(root, taskRoot)).toMatchObject({ hint: expect.stringContaining(`\`--root '${odd.replace("'", "'\\''")}'\`.`), details: { taskAgentRoot: odd } });
  });
});

describe('hooks status --status and --limit', () => {
  const ids = (data: { runs: HookRun[] }) => data.runs.map((run) => run.hookId);

  it('select from every form of the list, in its order, and leave the output without them as it was', async () => {
    const { id, name, run } = await taskWithRun();
    await records(run, ['failed', 'succeeded', 'timed-out', 'failed']);
    for (const list of [['--task', name], ['--task-id', id], []]) {
      const plain = await cli('hooks', 'status', ...list);
      expect(plain.stdout).toBe(JSON.stringify({ ok: true, command: 'hooks status', data: { runs: await listHookRuns(root, id), readiness: 'unverified' } }, null, 2));
      expect(ids(await ok('hooks', 'status', ...list, '--status', 'failed'))).toEqual(['record-0', 'record-3']);
      const several = await ok('hooks', 'status', ...list, '--status', 'failed', '--status', 'timed-out');
      expect(ids(several)).toEqual(['record-0', 'record-2', 'record-3']);
      expect(several).not.toHaveProperty('total');
      const limited = await ok('hooks', 'status', ...list, '--limit', '2');
      expect([ids(limited), limited.total, limited.readiness]).toEqual([['record-2', 'record-3'], 5, 'unverified']);
      const both = await ok('hooks', 'status', ...list, '--status', 'failed', '--limit', '1');
      expect([ids(both), both.total]).toEqual([['record-3'], 2]);
      const roomy = await ok('hooks', 'status', ...list, '--limit', '50');
      expect([roomy.runs.length, roomy.total]).toEqual([5, 5]);
      expect(await ok('hooks', 'status', ...list, '--status', 'running', '--limit', '3')).toEqual({ runs: [], total: 0, readiness: 'unverified' });
    }
  });

  it('work for an ended task by its manifest id, and keep the warning for a slug', async () => {
    const { id, name, run } = await taskWithRun();
    await records(run, ['failed']);
    expect(await ok('hooks', 'status', '--task-id', 'demo', '--limit', '1')).toMatchObject({ runs: [], total: 0, resolvedTaskId: id, warning: expect.stringContaining(id) });
    // A filter that leaves nothing is no reason to warn.
    expect(await ok('hooks', 'status', '--task-id', id, '--status', 'queued')).toEqual({ runs: [], readiness: 'unverified' });
    await ok('end', name, '--execute', '--archive-untracked', '--reclaim-sync');
    expect((await cli('hooks', 'status', '--task', name)).error.details.subcode).toBe('task-archived');
    const failed = await ok('hooks', 'status', '--task-id', id, '--status', 'failed', '--limit', '5');
    expect([ids(failed), failed.total]).toEqual([['record-0'], 1]);
  });

  it('refuse a run ID, an unknown status and a limit that is no positive whole number', async () => {
    const { run } = await taskWithRun();
    for (const args of [['--status', 'failed'], ['--limit', '1']]) {
      const result = await cli('hooks', 'status', run.id, ...args);
      expect(result.code).toBe(1);
      expect(result.error).toMatchObject({ code: 'VALIDATION_ERROR', message: '--status and --limit select from a list of runs and cannot be used with a run ID.' });
    }
    const unknown = await cli('hooks', 'status', '--status', 'failed', '--status', 'broken');
    expect(unknown.code).toBe(1);
    expect(unknown.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Unknown Hook run status.', details: { unknown: ['broken'], statuses: [...HOOK_STATUSES] } });
    for (const value of ['0', '-1', '1.5', 'all', '']) {
      const result = await cli('hooks', 'status', '--limit', value);
      expect(result.code).toBe(1);
      expect(result.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Invalid --limit value.', details: { value } });
    }
  });
});

it('documents the new results with examples that match the schemas and the run statuses', async () => {
  const examples = JSON.parse(await fs.readFile(path.join(jsonSchemaDirectory(), 'hooks-results.example.json'), 'utf8'));
  await valid('status-result', examples.status);
  expect(examples.status.data.hooks.runs).not.toEqual([]);
  expect(examples.waitTask).toMatchObject({ ok: true, command: 'hooks wait', data: { readiness: 'unverified' } });
  await valid('hook-summary', examples.lifecycle.hooks[0]);
  expect(examples.listLimit.data.total).toBeGreaterThan(examples.listLimit.data.runs.length);
  await valid('hook-run', examples.listLimit.data.runs[0]);
  expect(examples.waitTaskTimeout.error.details).toMatchObject({ subcode: 'hook-running', retryable: true });
  await valid('command-result', examples.waitTaskTimeout);
  for (const file of ['status-result.schema.json', 'hook-summary.schema.json', 'hook-run.schema.json']) {
    const text = await fs.readFile(path.join(jsonSchemaDirectory(), file), 'utf8');
    for (const status of HOOK_STATUSES) expect(text, `${file}: ${status}`).toContain(`"${status}"`);
  }
});
