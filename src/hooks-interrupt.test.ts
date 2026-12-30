// What SIGINT, SIGTERM and SIGHUP do to a command, with real CLI processes: while a synchronous Hook runs, the Hook is
// stopped, everything is recorded and released, and the command still ends by the signal; anywhere else nothing is new.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listHookLocks } from './hooks-lock.js';
import { latestHookOperation, type HookOperation } from './hooks-operation-store.js';
import { endInterrupted, interruptedBy, watchInterrupts } from './hooks-interrupt.js';
import { HOOK_STOP_GRACE_MS, processAlive, remainingHookProcesses, runHookProcess } from './hooks-process.js';
import { listHookRuns, readRun, type HookRun } from './hooks-store.js';
import { runCli } from './index.js';
import { initRoot } from './init.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeTempDir } from './testing/index.js';

// These tests start many processes. How long that takes says nothing about them, so the limits are only there for a hang.
vi.setConfig({ testTimeout: externalTimeout(120_000) });

const tsx = createRequire(import.meta.url).resolve('tsx');
const entry = fileURLToPath(new URL('./index.ts', import.meta.url));
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
type Signal = typeof SIGNALS[number];

// `hold` starts a process of its own, writes down both PIDs and goes on until its release file is there. Where it writes
// comes from the context, so one config serves several roots. How the two take SIGTERM is its first argument, and the
// name of the release file its second.
const HOLD = `import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const [behaviour, gate = 'release'] = process.argv.slice(2);
const { event, runId, workspace } = JSON.parse(fs.readFileSync(process.env.BETTY_HOOK_CONTEXT, 'utf8'));
const state = path.resolve(workspace.taskRoot, '../..') + '-state';
const released = () => fs.existsSync(path.join(state, gate));
if (released()) process.exit(0);
const ignore = "process.on('SIGTERM', () => {});";
if (behaviour === 'ignore') process.on('SIGTERM', () => {});
if (behaviour === 'exit-0') process.on('SIGTERM', () => process.exit(0));
const child = spawn(process.execPath, ['-e', (behaviour === 'ignore' || behaviour === 'leave' ? ignore : '') + "setInterval(() => {}, 1000); process.stdout.write('up');"], { stdio: ['ignore', 'pipe', 'inherit'] });
child.stdout.once('data', () => {
  const file = path.join(state, 'held.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify({ event, runId, pid: process.pid, child: child.pid }));
  fs.renameSync(file + '.tmp', file);
});
setInterval(() => { if (released()) { child.kill('SIGKILL'); process.exit(0); } }, 10);
`;
const PASS = "process.exit(0);\n";
const FAIL = "process.exit(3);\n";
// Goes on until the release file of asynchronous Hooks is there.
const LATER = `import fs from 'node:fs';
import path from 'node:path';
const { workspace } = JSON.parse(fs.readFileSync(process.env.BETTY_HOOK_CONTEXT, 'utf8'));
while (!fs.existsSync(path.resolve(workspace.taskRoot, '../..') + '-state/release-async')) await new Promise((resolve) => setTimeout(resolve, 20));
`;
const SCRIPTS = { 'hold.mjs': HOLD, 'pass.mjs': PASS, 'fail.mjs': FAIL, 'later.mjs': LATER };

let base: string;
let config: string;
let roots: string[];
let commands: ChildProcess[];

beforeEach(async () => {
  base = await makeTempDir('betty-interrupt-');
  config = path.join(base, 'config');
  await fs.mkdir(config);
  vi.stubEnv('BETTY_CONFIG_HOME', config);
  roots = [];
  commands = [];
});

afterEach(async () => {
  // Nothing may outlive a test, also when it failed half-way: first the commands, then what their Hooks left. The records
  // say whether a process is still the Hook, so nothing else that has got its PID is hit.
  await Promise.all(commands.filter((child) => child.exitCode === null && child.signalCode === null)
    .map((child) => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); })));
  for (const root of roots) {
    for (const run of await listHookRuns(root).catch(() => [])) {
      if (['running', 'unknown'].includes(run.status) && remainingHookProcesses(run)) process.kill(-run.hookPid!, 'SIGKILL');
    }
  }
  vi.unstubAllEnvs();
});

const hook = (id: string, script: keyof typeof SCRIPTS, events: string[], extra: Record<string, unknown> = {}) =>
  ({ id, enabled: true, events, script, interpreter: process.execPath, ...extra });

async function hooksIn(directory: string, file: string, hooks: unknown[]): Promise<void> {
  for (const [name, text] of Object.entries(SCRIPTS)) await fs.writeFile(path.join(directory, name), text);
  await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
  await fs.writeFile(path.join(directory, file), JSON.stringify({ schema_version: 1, hooks }));
}
const globalHooks = (...hooks: unknown[]) => hooksIn(config, 'hooks.json', hooks);

async function newRoot(name: string): Promise<string> {
  const root = path.join(base, name);
  await initRoot(root);
  await fs.mkdir(`${root}-state`);
  roots.push(root);
  return root;
}
const release = (root: string, file = 'release') => fs.writeFile(path.join(`${root}-state`, file), '');

// Waits for something that must happen, with a limit: never for a time that is only likely to be enough.
async function until<T>(what: string, look: () => Promise<T | undefined | false>): Promise<T> {
  for (const deadline = performance.now() + externalTimeout(60_000); ;) {
    const seen = await look();
    if (seen) return seen;
    if (performance.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const gone = (pid: number) => until(`process ${pid} ends`, async () => !processAlive(pid));

interface Held { event: string; runId: string; pid: number; child: number }
interface Ended { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
interface Command {
  pid: number;
  /** False when the command has ended; unlike process.kill, it cannot throw then or reach another process. */
  kill: (signal: Signal) => boolean;
  ended: Promise<Ended>;
  hold: (options?: { worker: boolean }) => Promise<Held>;
}

function start(root: string, args: string[], env: Record<string, string> = {}): Command {
  const child = spawn(process.execPath, ['--import', tsx, entry, '--no-auto-update', '--root', root, '--json', ...args],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  commands.push(child);
  let stdout = '', stderr = '';
  child.stdout.on('data', (data) => { stdout += data; });
  child.stderr.on('data', (data) => { stderr += data; });
  const ended = new Promise<Ended>((resolve) => { child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr })); });
  // The Hook of a worker can outlive the command that started it.
  const hold = async ({ worker } = { worker: false }) => {
    let over: Ended | undefined;
    void ended.then((end) => { over = end; });
    return heldIn(root, () => { if (over && !worker) throw new Error(`The command ended before its Hook ran: ${over.stdout}${over.stderr}`); });
  };
  return { pid: child.pid!, kill: (signal) => child.kill(signal), ended, hold };
}

async function heldIn(root: string, check = () => {}): Promise<Held> {
  const file = path.join(`${root}-state`, 'held.json');
  const seen = await until('the Hook runs', async () => {
    check();
    return fs.readFile(file, 'utf8').then((text) => JSON.parse(text) as Held, () => undefined);
  });
  await fs.rm(file);
  return seen;
}

async function cli(root: string, ...args: string[]): Promise<{ code: number; data: any; error: any }> {
  const out: string[] = [], err: string[] = [];
  let code = 0;
  await runCli(['node', 'betty', '--no-auto-update', '--root', root, '--json', ...args], {
    stdout: (value) => out.push(value), stderr: (value) => err.push(value), setExitCode: (value) => { code = value; }
  });
  const envelope = JSON.parse(out.length ? out.join('\n') : err.join('\n'));
  return { code, data: envelope.data, error: envelope.error };
}
async function ok(root: string, ...args: string[]): Promise<any> {
  const result = await cli(root, ...args);
  expect(result.code, JSON.stringify(result.error)).toBe(0);
  return result.data;
}

const runOf = async (root: string, hookId: string): Promise<HookRun> => (await listHookRuns(root)).filter((run) => run.hookId === hookId).at(-1)!;
const operationOf = async (root: string): Promise<HookOperation> => (await latestHookOperation(root, 'demo'))!;

async function expectStopped(root: string, hold: Held, signal: Signal): Promise<void> {
  await gone(hold.pid);
  await gone(hold.child);
  expect(await readRun(root, hold.runId)).toMatchObject({ status: 'failed', error: `Interrupted: the command that ran this Hook received ${signal}.`, endedAt: expect.any(String), hookPid: hold.pid });
  expect(await listHookLocks(root)).toEqual([]);
}

// Where a synchronous Hook runs in a command. `before` prepares the root, and `rerun` is the same command again.
const [CREATE_BEFORE, CREATE_AFTER, ADDED, DESTROY_BEFORE, DESTROY_AFTER, FAILED] =
  ['workspace.create.before', 'workspace.create.after', 'workspace.repos.added', 'workspace.destroy.before', 'workspace.destroy.after', 'workspace.operation.failed'];
const START = ['start', 'demo', '--no-repos'];
const END = ['end', 'demo', '--execute', '--reclaim-sync'];

async function everySignal(check: (root: string, signal: Signal) => Promise<void>): Promise<void> {
  await Promise.all(SIGNALS.map(async (signal) => check(await newRoot(signal), signal)));
}

describe('a signal during a synchronous Hook', () => {
  it('stops the before Hook of start, which creates nothing even with on_failure warn, and the same start then succeeds', async () => {
    await globalHooks(hook('hold', 'hold.mjs', [CREATE_BEFORE], { on_failure: 'warn' }), hook('next', 'pass.mjs', [CREATE_BEFORE]), hook('notify', 'pass.mjs', [FAILED]));
    await everySignal(async (root, signal) => {
      const command = start(root, START), hold = await command.hold();
      expect(command.kill(signal)).toBe(true);
      const end = await command.ended;
      expect(end).toMatchObject({ code: null, signal, stdout: '' });
      expect(JSON.parse(end.stderr)).toMatchObject({ ok: false, command: 'start', error: { code: 'BLOCKING_STATE', message: `The command received ${signal} during its before Hooks, so the workspace operation was not started.`,
        details: { signal, mainOperation: 'not-completed', failureHooks: { notificationError: `No failure Hook was started: the command received ${signal}.` },
          hooks: { runs: [{ hookId: 'hold', status: 'failed' }, { hookId: 'next', status: 'failed', exitCode: null, error: `Not started: the command received ${signal}.` }] } } } });
      await expectStopped(root, hold, signal);
      expect(await operationOf(root)).toMatchObject({ status: 'failed', phase: 'failure' });
      expect(await fs.readdir(path.join(root, 'tasks'))).toEqual([]);
      expect(await runOf(root, 'notify')).toBeUndefined();
      await release(root);
      expect(await ok(root, ...START)).toMatchObject({ mainOperation: 'succeeded', resumed: false });
      expect((await runOf(root, 'next')).status).toBe('succeeded');
    });
  });

  it('stops the after Hook of start, which still reports the task it created, and leaves the Hooks it handed to a worker alone', async () => {
    await globalHooks(hook('worker', 'later.mjs', [CREATE_AFTER], { mode: 'async' }), hook('hold', 'hold.mjs', [CREATE_AFTER]),
      hook('next', 'pass.mjs', [CREATE_AFTER]), hook('late-worker', 'pass.mjs', [CREATE_AFTER], { mode: 'async' }));
    await everySignal(async (root, signal) => {
      const command = start(root, START), hold = await command.hold();
      expect(command.kill(signal)).toBe(true);
      const end = await command.ended;
      expect(end).toMatchObject({ code: null, signal, stderr: '' });
      const { ok: succeeded, data } = JSON.parse(end.stdout);
      expect(succeeded).toBe(true);
      expect(data).toMatchObject({ mainOperation: 'succeeded', hooksWaitCommand: expect.stringContaining('hooks wait --task') });
      expect(data.hooks.at(-1).runs).toMatchObject([{ hookId: 'worker' }, { hookId: 'hold', status: 'failed' }, { hookId: 'next', status: 'failed', error: `Not started: the command received ${signal}.` },
        { hookId: 'late-worker', status: 'failed', error: `Not started: the command received ${signal}.` }]);
      await expectStopped(root, hold, signal);
      expect(await operationOf(root)).toMatchObject({ status: 'succeeded', phase: 'after' });
      expect(['queued', 'running']).toContain((await runOf(root, 'worker')).status);
      await release(root, 'release-async');
      expect((await ok(root, 'hooks', 'wait', '--task', 'demo')).runs.find((run: HookRun) => run.hookId === 'worker')).toMatchObject({ status: 'succeeded' });
      expect(await ok(root, ...START)).toMatchObject({ mainOperation: 'succeeded', resumed: true });
    });
  });

  it('stops the after Hook of add-repo and holds up neither the same add-repo nor end, although a later Hook uses the checkout', async () => {
    await globalHooks();
    const source = path.join(base, 'sources', 'web');
    await fs.mkdir(source, { recursive: true });
    await hooksIn(source, '.betty/hooks.json', [hook('hold', 'hold.mjs', [ADDED], { cwd: 'repo' }), hook('next', 'pass.mjs', [ADDED], { cwd: 'repo' })]);
    for (const args of [['init', '-b', 'main'], ['config', 'user.email', 'hooks@example.local'], ['config', 'user.name', 'Hook test'], ['add', '.'], ['commit', '-m', 'fixture']]) git(args, source);
    await everySignal(async (root, signal) => {
      await scanRepos(root, path.join(base, 'sources'), true);
      await ok(root, ...START);
      const add = ['add-repo', 'demo', '--repo', 'web', '--no-refresh-local'];
      const command = start(root, add), hold = await command.hold();
      expect(command.kill(signal)).toBe(true);
      const end = await command.ended;
      expect(end).toMatchObject({ code: null, signal, stderr: '' });
      expect(JSON.parse(end.stdout)).toMatchObject({ ok: true, data: { mainOperation: 'succeeded', addedRepos: ['web'], hooks: [{ runs: [{ hookId: 'hold', status: 'failed' }, { hookId: 'next', status: 'failed' }] }] } });
      await expectStopped(root, hold, signal);
      expect(await operationOf(root)).toMatchObject({ kind: 'add-repo', status: 'succeeded' });
      expect(await ok(root, ...add)).toMatchObject({ mainOperation: 'succeeded', alreadyPresentRepos: ['web'] });
      expect(await ok(root, ...END)).toMatchObject({ mainOperation: 'succeeded' });
    });
  });

  it('stops the before Hook of end, which leaves the task as it is, and the same end then succeeds', async () => {
    await globalHooks(hook('hold', 'hold.mjs', [DESTROY_BEFORE], { on_failure: 'warn' }), hook('after', 'pass.mjs', [DESTROY_AFTER]), hook('notify', 'pass.mjs', [FAILED]));
    await everySignal(async (root, signal) => {
      const { taskRoot } = await ok(root, ...START);
      const command = start(root, END), hold = await command.hold();
      expect(command.kill(signal)).toBe(true);
      const end = await command.ended;
      expect(end).toMatchObject({ code: null, signal, stdout: '' });
      expect(JSON.parse(end.stderr)).toMatchObject({ ok: false, command: 'end', error: { details: { signal, mainOperation: 'not-completed' } } });
      await expectStopped(root, hold, signal);
      expect(await operationOf(root)).toMatchObject({ kind: 'destroy', status: 'failed' });
      expect((await fs.stat(taskRoot)).isDirectory()).toBe(true);
      // Frozen before the first Hook ran, and never started; their operation has ended, so they hold nothing up.
      for (const id of ['after', 'notify']) expect((await runOf(root, id)).status).toBe('prepared');
      await release(root);
      expect(await ok(root, ...END)).toMatchObject({ mainOperation: 'succeeded' });
      await expect(fs.stat(taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await runOf(root, 'after')).status).toBe('succeeded');
    });
  });

  it('stops the after Hook of end, which still reports the task as ended', async () => {
    await globalHooks(hook('hold', 'hold.mjs', [DESTROY_AFTER]));
    await everySignal(async (root, signal) => {
      const { taskRoot } = await ok(root, ...START);
      const command = start(root, END), hold = await command.hold();
      expect(command.kill(signal)).toBe(true);
      const end = await command.ended;
      expect(end).toMatchObject({ code: null, signal, stderr: '' });
      expect(JSON.parse(end.stdout)).toMatchObject({ ok: true, data: { mainOperation: 'succeeded', removedTaskRoot: taskRoot, hooks: [{ event: DESTROY_BEFORE, runs: [] }, { event: DESTROY_AFTER, runs: [{ hookId: 'hold', status: 'failed' }] }] } });
      await expectStopped(root, hold, signal);
      expect(await operationOf(root)).toMatchObject({ kind: 'destroy', status: 'succeeded' });
      // The task is gone, so there is nothing to end again; its slug is free.
      await release(root);
      expect(await ok(root, ...START)).toMatchObject({ resumed: false });
    });
  });

  it('stops a failure Hook and keeps the error that it was to report', async () => {
    await globalHooks(hook('gate', 'fail.mjs', [CREATE_BEFORE]), hook('hold', 'hold.mjs', [FAILED]));
    const root = await newRoot('root');
    const command = start(root, START), hold = await command.hold();
    expect(command.kill('SIGTERM')).toBe(true);
    const end = await command.ended;
    expect(end).toMatchObject({ code: null, signal: 'SIGTERM', stdout: '' });
    expect(JSON.parse(end.stderr)).toMatchObject({ error: { message: 'Synchronous before Hook blocked the workspace operation.', details: { failureHooks: { runs: [{ hookId: 'hold', status: 'failed' }] } } } });
    await expectStopped(root, hold, 'SIGTERM');
    expect(await operationOf(root)).toMatchObject({ status: 'failed' });
  });

  it('stops the Hook of a retry, which returns the run', async () => {
    await globalHooks(hook('hold', 'hold.mjs', [CREATE_AFTER]));
    const root = await newRoot('root');
    const first = start(root, START), held = await first.hold();
    expect(first.kill('SIGINT')).toBe(true);
    await first.ended;
    const command = start(root, ['hooks', 'retry', held.runId, '--key', 'again']), hold = await command.hold();
    expect(command.kill('SIGHUP')).toBe(true);
    const end = await command.ended;
    expect(end).toMatchObject({ code: null, signal: 'SIGHUP', stderr: '' });
    expect(JSON.parse(end.stdout)).toMatchObject({ ok: true, data: { id: hold.runId, retryOf: held.runId, status: 'failed' } });
    await expectStopped(root, hold, 'SIGHUP');
  });
});

// What some tests say only holds when nothing was held up for long: that a Hook ended by itself within the grace, say, and
// not because the grace was over. `attempt` measures that and returns false when it was not so. Such an attempt proves
// nothing, whatever came out, and is made again in a new root. A command that is itself too slow fails every one.
async function inTime(name: string, attempt: (root: string) => Promise<boolean>): Promise<void> {
  for (let number = 1; number <= 5; number++) if (await attempt(await newRoot(`${name}-${number}`))) return;
  throw new Error(`Not in time in any attempt: ${name}`);
}

describe('how a Hook takes the signal', () => {
  // `ignore`: the Hook and its child ignore SIGTERM. `leave`: the Hook ends and leaves its child, which ignores it.
  it.each(['ignore', 'leave'])('kills what is left of the process group after the grace: %s', async (behaviour) => {
    await globalHooks(hook('hold', 'hold.mjs', [CREATE_BEFORE], { args: [behaviour] }));
    const root = await newRoot('root');
    const command = start(root, START), hold = await command.hold();
    const sent = performance.now();
    expect(command.kill('SIGTERM')).toBe(true);
    expect((await command.ended).signal).toBe('SIGTERM');
    expect(performance.now() - sent).toBeGreaterThanOrEqual(HOOK_STOP_GRACE_MS);
    await expectStopped(root, hold, 'SIGTERM');
    expect(await operationOf(root)).toMatchObject({ status: 'failed' });
  });

  it('records a Hook that answers SIGTERM with exit code 0 as failed', async () => {
    await globalHooks(hook('hold', 'hold.mjs', [CREATE_BEFORE], { args: ['exit-0'] }));
    await inTime('root', async (root) => {
      const command = start(root, START), hold = await command.hold();
      const sent = performance.now();
      expect(command.kill('SIGTERM')).toBe(true);
      expect((await command.ended).signal).toBe('SIGTERM');
      // After the grace it may have been killed before it could answer.
      if (performance.now() - sent >= HOOK_STOP_GRACE_MS) return false;
      await expectStopped(root, hold, 'SIGTERM');
      expect((await readRun(root, hold.runId)).exitCode).toBe(0);
      return true;
    });
  });

  it('does not start the operation when the Hook ends by itself at the same moment', async () => {
    // The Hook looks for its release every 10 ms, so the signal comes before, during or after its end. However late it is,
    // it finds the command among its before Hooks, because the second one does not end by itself.
    await globalHooks(hook('hold', 'hold.mjs', [CREATE_BEFORE]), hook('stay', 'hold.mjs', [CREATE_BEFORE], { args: ['', 'release-stay'] }));
    await Promise.all([0, 5, 10, 15].map(async (delay) => {
      const root = await newRoot(`after-${delay}`);
      const command = start(root, START), hold = await command.hold();
      await release(root);
      await new Promise((resolve) => setTimeout(resolve, delay));
      expect(command.kill('SIGINT')).toBe(true);
      const end = await command.ended;
      expect(end).toMatchObject({ code: null, signal: 'SIGINT', stdout: '' });
      expect(JSON.parse(end.stderr)).toMatchObject({ error: { details: { signal: 'SIGINT', mainOperation: 'not-completed' } } });
      await gone(hold.pid);
      await gone(hold.child);
      expect(await listHookLocks(root)).toEqual([]);
      expect((await operationOf(root)).status).toBe('failed');
      expect(await fs.readdir(path.join(root, 'tasks'))).toEqual([]);
      const first = await readRun(root, hold.runId), second = await runOf(root, 'stay');
      expect(second.status).toBe('failed');
      if (first.status === 'succeeded') expect(second.error).toMatch(/^(Not started|Interrupted): the command .*received SIGINT\.$/);
      else expect([first.status, first.error, second.error]).toEqual(['failed', 'Interrupted: the command that ran this Hook received SIGINT.', 'Not started: the command received SIGINT.']);
      if (second.hookPid) await gone(second.hookPid);
      await release(root, 'release-stay');
      expect(await ok(root, ...START)).toMatchObject({ mainOperation: 'succeeded' });
    }));
  });

  it('takes a repeat that follows at once for the same interruption', async () => {
    // As timeout does, which signals the command and then its whole process group. The Hook ignores SIGTERM, so the
    // command is there for the whole grace, and the repeat cannot come too late to reach it.
    await globalHooks(hook('hold', 'hold.mjs', [CREATE_BEFORE], { args: ['ignore'] }));
    await Promise.all([0, 5, 20].map((delay) => inTime(`repeat-${delay}`, async (root) => {
      const command = start(root, START), hold = await command.hold();
      const sent = performance.now();
      expect(command.kill('SIGTERM')).toBe(true);
      // Not a timer, which comes late when there is much to do.
      while (performance.now() - sent < delay);
      expect(command.kill('SIGTERM')).toBe(true);
      const apart = performance.now() - sent, end = await command.ended;
      // The time for repeats is 100 ms, and begins when the command sees the first signal: not before it was sent.
      if (apart >= 90) return false;
      expect(end).toMatchObject({ code: null, signal: 'SIGTERM', stdout: '' });
      expect(JSON.parse(end.stderr)).toMatchObject({ error: { details: { signal: 'SIGTERM' } } });
      await expectStopped(root, hold, 'SIGTERM');
      return true;
    })));
  });

  it('ends at once with a second signal, and the run then says that the Hook still runs', async () => {
    await globalHooks(hook('hold', 'hold.mjs', [CREATE_BEFORE], { args: ['ignore'] }));
    await inTime('root', async (root) => {
      const command = start(root, START), hold = await command.hold();
      const sent = performance.now();
      let over = false;
      void command.ended.then(() => { over = true; });
      // Again and again, as an impatient person does, until one comes after the time for repeats.
      await until('the command ends', async () => { command.kill('SIGINT'); await new Promise((resolve) => setTimeout(resolve, 20)); return over; });
      // After the grace it may have ended in the ordinary way, before a second signal came.
      if (performance.now() - sent >= HOOK_STOP_GRACE_MS) return false;
      expect(await command.ended).toMatchObject({ code: null, signal: 'SIGINT', stdout: '', stderr: '' });
      const run = await ok(root, 'hooks', 'status', hold.runId);
      expect(run).toMatchObject({ status: 'unknown', hookPid: hold.pid });
      expect(run.error).toMatch(/^Supervisor disappeared .* is required\. /);
      expect(run.error).toContain(String(hold.pid));
      // Nothing stopped it: that is for whoever reads this to decide.
      expect(processAlive(hold.pid)).toBe(true);
      process.kill(-hold.pid, 'SIGKILL');
      await gone(hold.pid);
      await gone(hold.child);
      expect((await readRun(root, hold.runId)).error).toMatch(/is required\.$/);
      expect((await operationOf(root)).status).toBe('unknown');
      return true;
    });
  });
});

describe('a signal while no synchronous Hook runs', () => {
  it('ends a command at once in a Git command after its before Hooks, as it did before', async () => {
    await globalHooks(hook('gate', 'pass.mjs', [CREATE_BEFORE]));
    const source = path.join(base, 'sources', 'web'), bin = path.join(base, 'bin');
    await fs.mkdir(source, { recursive: true });
    await fs.mkdir(bin);
    for (const args of [['init', '-b', 'main'], ['config', 'user.email', 'hooks@example.local'], ['config', 'user.name', 'Hook test'], ['commit', '--allow-empty', '-m', 'fixture']]) git(args, source);
    await everySignal(async (root, signal) => {
      await scanRepos(root, path.join(base, 'sources'), true);
      // A git that stands still once the task directory is being made: the CLI waits for it synchronously.
      const wrapper = path.join(bin, signal), marker = path.join(`${root}-state`, 'git.pid');
      await fs.mkdir(wrapper);
      await fs.writeFile(path.join(wrapper, 'git'), `#!/bin/sh\nif [ -n "$(ls -A '${path.join(root, 'tasks')}')" ]; then echo $$ > '${marker}.tmp'; mv '${marker}.tmp' '${marker}'; exec sleep 300; fi\nexec '${(await fs.realpath(git(['--exec-path'], source).stdout.trim()))}/git' "$@"\n`, { mode: 0o755 });
      const command = start(root, ['start', 'demo', '--repo', 'web', '--no-refresh-local'], { PATH: `${wrapper}:${process.env.PATH}` });
      const pid = Number(await until('git stands still', () => fs.readFile(marker, 'utf8').catch(() => undefined)));
      try {
        expect(command.kill(signal)).toBe(true);
        await gone(command.pid);
        expect(processAlive(pid)).toBe(true);
      } finally { process.kill(pid, 'SIGKILL'); }
      expect(await command.ended).toMatchObject({ code: null, signal, stdout: '', stderr: '' });
      expect((await runOf(root, 'gate')).status).toBe('succeeded');
      expect(await operationOf(root)).toMatchObject({ status: 'unknown', phase: 'mutation' });
    });
  });

  it('does not watch for one in a retry that it hands to a worker', async () => {
    await globalHooks(hook('worker', 'fail.mjs', [CREATE_AFTER], { mode: 'async' }));
    const root = await newRoot('root');
    await ok(root, ...START);
    const { id } = await runOf(root, 'worker');
    expect(await ok(root, 'hooks', 'wait', id)).toMatchObject({ status: 'failed', exitCode: 3 });
    const on = vi.spyOn(process, 'on');
    const retried = await ok(root, 'hooks', 'retry', id, '--key', 'again');
    expect(on.mock.calls.filter(([name]) => (SIGNALS as readonly unknown[]).includes(name))).toEqual([]);
    on.mockRestore();
    // The new attempt has the processes of its own worker, not those of the first one.
    expect(retried).toMatchObject({ status: 'queued', pid: null });
    for (const field of ['processIdentity', 'hookPid', 'hookProcessIdentity']) expect(retried).not.toHaveProperty(field);
    expect(await ok(root, 'hooks', 'wait', retried.id)).toMatchObject({ status: 'failed', exitCode: 3, retryOf: id });
  });

  it('ends hooks wait at once and leaves the Hook to its worker', async () => {
    await globalHooks(hook('worker', 'later.mjs', [CREATE_AFTER], { mode: 'async' }));
    const root = await newRoot('root');
    await ok(root, ...START);
    const { id } = await runOf(root, 'worker');
    await until('the worker runs', async () => (await readRun(root, id)).hookPid);
    // Its reads leave no trace, so this has it say when it reads the run for the second time: then it waits.
    const spy = path.join(base, 'spy.mjs'), waiting = path.join(`${root}-state`, 'waiting');
    await fs.writeFile(spy, `import fs from 'node:fs/promises';
const read = fs.readFile;
let reads = 0;
fs.readFile = async (file, ...rest) => {
  if (String(file).endsWith('${id}.json') && ++reads === 2) await fs.writeFile(${JSON.stringify(waiting)}, '');
  return read(file, ...rest);
};
`);
    const command = start(root, ['hooks', 'wait', id], { NODE_OPTIONS: `--import=${pathToFileURL(spy).href}` });
    await until('the command waits', () => fs.stat(waiting).catch(() => undefined));
    expect(command.kill('SIGTERM')).toBe(true);
    expect(await command.ended).toMatchObject({ code: null, signal: 'SIGTERM', stdout: '', stderr: '' });
    expect((await readRun(root, id)).status).toBe('running');
    await release(root, 'release-async');
    expect((await ok(root, 'hooks', 'wait', id)).status).toBe('succeeded');
  });
});

it('stops the Hook of a worker that receives the signal itself', async () => {
  await globalHooks(hook('hold', 'hold.mjs', [CREATE_AFTER], { mode: 'async' }));
  await everySignal(async (root, signal) => {
    const command = start(root, START), hold = await command.hold({ worker: true });
    expect(await command.ended).toMatchObject({ code: 0, signal: null });
    const { pid } = await readRun(root, hold.runId);
    process.kill(pid!, signal);
    await gone(pid!);
    await expectStopped(root, hold, signal);
  });
});

// The same in this process, where a signal can be placed exactly. Only the signal that a command sends itself at the end
// is held back.
describe('taking a signal', () => {
  let ownSignals: Array<string | number | undefined>;
  let listeners: number[];
  const counts = () => SIGNALS.map((signal) => process.listenerCount(signal));

  beforeEach(() => {
    ownSignals = [];
    listeners = counts();
    const kill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid !== process.pid || signal === 0) return kill(pid, signal);
      ownSignals.push(signal);
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    // Whatever a test did, no signal is watched for after it.
    expect(counts()).toEqual(listeners);
  });

  const processOptions = () => ({ cwd: base, contextPath: path.join(base, 'context.json'), stdoutPath: path.join(base, 'stdout'), stderrPath: path.join(base, 'stderr'), timeoutMs: externalTimeout(20_000) });

  it('ends start with its error and then with the signal, and takes no notice of a repeat', async () => {
    await globalHooks(hook('hold', 'hold.mjs', [CREATE_BEFORE], { on_failure: 'warn' }), hook('next', 'pass.mjs', [CREATE_BEFORE]));
    const root = await newRoot('root');
    const command = cli(root, ...START), hold = await heldIn(root);
    expect(counts()).toEqual(listeners.map((count) => count + 1));
    process.emit('SIGINT', 'SIGINT');
    process.emit('SIGTERM', 'SIGTERM');
    const { code, error } = await command;
    expect(code).toBe(2);
    expect(error.details).toMatchObject({ signal: 'SIGINT', mainOperation: 'not-completed', failureHooks: { notificationError: expect.stringContaining('SIGINT') } });
    expect(ownSignals).toEqual(['SIGINT']);
    await expectStopped(root, hold, 'SIGINT');
    // The next command in this process starts afresh.
    await release(root);
    await ok(root, ...START);
    expect(ownSignals).toEqual(['SIGINT']);
  });

  it('kills what ignores SIGTERM, and gives a signal its default effect again once repeats are over', async () => {
    const endWatch = watchInterrupts();
    const script = path.join(base, 'ignore.mjs'), up = path.join(base, 'up');
    await fs.writeFile(script, "import fs from 'node:fs';\nprocess.on('SIGTERM', () => {});\nfs.writeFileSync(process.argv[2], '');\nsetInterval(() => {}, 1000);\n");
    const result = runHookProcess(process.execPath, [script, up], processOptions());
    await until('the Hook runs', () => fs.stat(up).catch(() => undefined));
    process.emit('SIGHUP', 'SIGHUP');
    await until('signals have their default effect', async () => counts().every((count, index) => count === listeners[index]));
    expect(await result).toEqual({ exitCode: 1, timedOut: false, interruptedBy: 'SIGHUP', error: 'Interrupted: the command that ran this Hook received SIGHUP.' });
    // A Hook that would start now does not.
    await expect(runHookProcess(process.execPath, ['-e', ''], processOptions())).rejects.toThrow('Not started: the command received SIGHUP.');
    await endWatch();
    await endInterrupted();
    expect(ownSignals).toEqual(['SIGHUP']);
  });

  it('leaves a run that its timeout ended timed out', async () => {
    const endWatch = watchInterrupts();
    // The signal comes right after the timeout has killed the Hook, before its end is seen.
    const kill = process.kill.bind(process);
    vi.mocked(process.kill).mockImplementationOnce((pid, signal) => { process.emit('SIGTERM', 'SIGTERM'); return kill(pid, signal); });
    expect(await runHookProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { ...processOptions(), timeoutMs: 100 }))
      .toEqual({ exitCode: 124, timedOut: true, error: 'SIGKILL' });
    await endWatch();
    await endInterrupted();
    expect(ownSignals).toEqual(['SIGTERM']);
  });

  it('does not lose a signal that arrives as the watch ends', async () => {
    const endWatch = watchInterrupts();
    const ending = endWatch();
    process.emit('SIGTERM', 'SIGTERM');
    await ending;
    expect(interruptedBy()).toBe('SIGTERM');
    await endInterrupted();
    expect(ownSignals).toEqual(['SIGTERM']);
    expect(interruptedBy()).toBeUndefined();
  });

  it('ends with the signal even when nobody reads the output any more, and does nothing without one', async () => {
    await endInterrupted();
    expect(ownSignals).toEqual([]);
    const endWatch = watchInterrupts();
    process.emit('SIGHUP', 'SIGHUP');
    await endWatch();
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((_: string, written: () => void) => {
      process.stdout.emit('error', new Error('write EIO'));
      written();
      return false;
    }) as never);
    await endInterrupted();
    expect(write).toHaveBeenCalledTimes(1);
    expect(ownSignals).toEqual(['SIGHUP']);
  });
});
