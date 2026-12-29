import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../index.js';
import { hookStore } from '../hooks-store.js';
import { readHookOperation, saveHookOperation } from '../hooks-operation-store.js';
import { initRoot } from '../init.js';
import { writePersonalPrompt } from '../personal-prompt.js';
import { loadPlugins } from '../plugins.js';
import { scanRepos } from '../registry.js';
import { RESERVED_FLAG_CLAIMS } from '../reserved-names.js';
import { git } from '../shell.js';
import { fakeCheckoutProvider, fakePlugin } from '../testing/fakes.js';
import { makeTempDir } from '../testing/index.js';
import { briefResult } from './brief.js';

const schemaDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../docs/json-schemas');
const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false });
for (const file of readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(schemaDir, file), 'utf8')), file);
}

function expectValid(schema: string, value: unknown): void {
  const validate = ajv.getSchema(`${schema}.schema.json`)!;
  expect(validate(value), JSON.stringify(validate.errors, null, 2)).toBe(true);
}

function expectInvalid(schema: string, value: unknown): void {
  expect(ajv.getSchema(`${schema}.schema.json`)!(value)).toBe(false);
}

const pass = (check: string) => ({ check, ok: true, state: 'pass', category: 'task-structure' });
const failing = [
  { repo: 'api', check: 'dirty', actual: [' M README.md'], ok: false, state: 'drift', category: 'repository-state' },
  { check: 'file:AGENTS.md', actual: 'missing', ok: false, state: 'repairable', category: 'generated-file', repairAction: { type: 'write-generated-file', check: 'file:AGENTS.md', file: 'AGENTS.md' } }
];
// 'naïve 😀' is seven code points and eight UTF-16 code units.
const task = { id: 'abcd1234', slug: 'demo', workspace_name: null, created_at: '2026-12-18T00:00:00.000Z', personal_prompt: 'naïve 😀', parent_id: 'ffff0000' };
const briefTask = { id: 'abcd1234', slug: 'demo', workspace_name: null, created_at: '2026-12-18T00:00:00.000Z', personalPromptChars: 7, parent_id: 'ffff0000' };
const report = {
  ok: false, health: 'degraded', operational: true, summary: { pass: 2, drift: 1, repairable: 1, error: 0 }, task,
  checks: [pass('file:context/manifest.yaml'), failing[0], pass('file:context/current-task.md'), failing[1]]
};
const briefReport = { ok: false, health: 'degraded', operational: true, summary: { pass: 2, drift: 1, repairable: 1, error: 0 }, checks: failing };

describe('briefResult', () => {
  it('returns a value that carries no doctor report as it is, the same object', () => {
    const values = [null, 'text', 3, [{ doctor: report }], { taskRoot: '/t', task, nested: { deeper: { ok: true } }, list: [1] }, { doctor: { ok: true, checks: [] } }, { doctor: 'none' }];
    for (const value of values) expect(briefResult(value)).toBe(value);
    expect(briefResult(undefined)).toBeUndefined();
  });

  it('shortens the doctor report of a result: brief first, failing checks, no task copy, the prompt as its length', () => {
    const result = { taskRoot: '/t', task, repos: ['api'], doctor: report, mainOperation: 'succeeded' };
    const brief = briefResult(result) as Record<string, unknown>;
    expect(brief).toEqual({ brief: true, taskRoot: '/t', task: briefTask, repos: ['api'], doctor: briefReport, mainOperation: 'succeeded' });
    expect(Object.keys(brief)).toEqual(['brief', 'taskRoot', 'task', 'repos', 'doctor', 'mainOperation']);
    expect(Object.keys(brief.task as object)).toEqual(Object.keys(briefTask));
    expect(brief.repos).toBe(result.repos);
    expect(result.doctor.checks).toHaveLength(4);
  });

  it('counts a null prompt as 0, keeps a task block without the snapshot, and adds no task block to details that have none', () => {
    const nullPrompt = briefResult({ task: { ...task, personal_prompt: null }, doctor: report }) as Record<string, Record<string, unknown>>;
    expect(nullPrompt.task.personalPromptChars).toBe(0);
    const older = { id: 'abcd1234', slug: 'demo', workspace_name: null, created_at: '2026-12-18T00:00:00.000Z' };
    expect((briefResult({ task: older, doctor: report }) as Record<string, unknown>).task).toBe(older);
    expect(briefResult({ taskRoot: '/t', doctor: report, incompleteRepos: [] })).toEqual({ brief: true, taskRoot: '/t', doctor: briefReport, incompleteRepos: [] });
  });

  it('gives the length of the instructions of the task the same way, and no length when the task has no such field', () => {
    const { personal_prompt: _prompt, ...older } = task;
    const { personalPromptChars: _chars, ...olderBrief } = briefTask;
    const briefOf = (block: object) => (briefResult({ task: block, doctor: report }) as Record<string, object>).task;
    expect(briefOf({ ...task, instructions: 'né web 😀' })).toEqual({ ...briefTask, instructionsChars: 8 });
    expect(briefOf({ ...older, instructions: null })).toEqual({ ...olderBrief, instructionsChars: 0 });
    expect(briefOf(task)).not.toHaveProperty('instructionsChars');
    const doctor = { ...report, task: { ...task, instructions: 'né web 😀' } };
    expect(briefResult(doctor)).toMatchObject({ brief: true, task: { ...briefTask, instructionsChars: 8 } });
    expectValid('doctor-result', doctor);
    expectValid('doctor-result', briefResult(doctor));
    expectInvalid('doctor-result', { ...(briefResult(doctor) as object), task: { ...briefTask, instructions: 'x' } });
    expectInvalid('doctor-result', { ...doctor, task: { ...task, instructionsChars: 8 } });
  });

  it('shortens a doctor report under a doctor key at any depth, such as the saved result in the details of a failed operation', () => {
    const details = { operationId: 'op', mainOperation: 'succeeded', result: { taskRoot: '/t', task, doctor: report }, failureHooks: { event: 'x' } };
    const brief = briefResult(details) as Record<string, unknown>;
    expect(brief).toEqual({ brief: true, operationId: 'op', mainOperation: 'succeeded', result: { taskRoot: '/t', task: briefTask, doctor: briefReport }, failureHooks: { event: 'x' } });
    expect(brief.failureHooks).toBe(details.failureHooks);
  });

  it('gives the result of doctor once: its task block with the prompt length, failing checks, the repair, no before and after', () => {
    expect(briefResult(report)).toEqual({ brief: true, ...briefReport, task: briefTask });
    expect(Object.keys(briefResult(report) as object)).toEqual(['brief', 'ok', 'health', 'operational', 'summary', 'task', 'checks']);
    const repair = { mode: 'dry-run', actions: [{ ...failing[1].repairAction, status: 'planned' }] };
    const dryRun = { ...report, before: report, repair, after: report };
    expect(briefResult(dryRun)).toEqual({ brief: true, ...briefReport, task: briefTask, repair });
    const unreadable = { ...report, task: null };
    expect(briefResult(unreadable)).toEqual({ brief: true, ...briefReport, task: null });
  });

  it('matches the brief shapes of the schemas, which tell them from the full ones', () => {
    const brief = briefResult(report);
    expectValid('doctor-result', report);
    expectValid('doctor-result', brief);
    expectValid('doctor-result', briefResult({ ...report, before: report, repair: { mode: 'dry-run', actions: [] }, after: report }));
    expectInvalid('doctor-result', { ...(brief as object), checks: report.checks });
    expectInvalid('doctor-result', { ...(brief as object), task });
    expectInvalid('doctor-result', { ...(brief as object), before: report, after: report, repair: { mode: 'dry-run', actions: [] } });
    expectInvalid('doctor-result', { ...report, task: briefTask });
    expectInvalid('doctor-result', { ...report, repair: { mode: 'dry-run', actions: [] } });
    // The two schemas compiled on their own, as strictly as the Hook tests compile them.
    for (const file of ['start-result.schema.json', 'add-repo-result.schema.json']) {
      expect(() => new Ajv2020({ strict: true }).compile(JSON.parse(readFileSync(path.join(schemaDir, file), 'utf8')))).not.toThrow();
    }
  });
});

describe('--brief through the CLI', () => {
  const prompt = '- Keep commits small.\n- Run the related tests first 😀.';
  let base = '';
  let root = '';

  beforeEach(async () => {
    base = await makeTempDir('betty-brief-');
    root = path.join(base, 'root');
    vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
    vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
    await initRoot(root);
    for (const name of ['api', 'web', 'worker']) {
      const repo = path.join(base, 'sources', name);
      await fs.mkdir(repo, { recursive: true });
      await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
      git(['init', '-q', '-b', 'main'], repo);
      git(['add', '-A'], repo);
      git(['commit', '-q', '-m', 'init'], repo);
    }
    await scanRepos(root, path.join(base, 'sources'), true);
    await writePersonalPrompt(root, prompt);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string; out: any; err: any }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let code = 0;
    await runCli(['node', 'betty', '--root', root, ...args], {
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
      stdin: Readable.from(['']),
      setExitCode: (value) => {
        code = value;
      }
    });
    const parse = (text: string) => (text.startsWith('{') ? JSON.parse(text) : null);
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n'), out: parse(stdout.join('\n')), err: parse(stderr.join('\n')) };
  }

  const taskRoot = (slug: string) => readdirSync(path.join(root, 'tasks')).map((name) => path.join(root, 'tasks', name)).find((dir) => dir.includes(`task-${slug}-`))!;

  // The full envelope the command logged into its task, the latest one.
  async function logged(slug: string): Promise<Record<string, any>> {
    const runs = path.join(taskRoot(slug), 'context', 'runs');
    const lines = (await fs.readFile(path.join(runs, 'index.jsonl'), 'utf8')).trim().split('\n');
    const { dir } = JSON.parse(lines.at(-1)!) as { dir: string };
    return JSON.parse(await fs.readFile(path.join(runs, dir, 'command-result.json'), 'utf8'));
  }

  function expectFull(data: Record<string, any>): void {
    expect(data.brief).toBeUndefined();
    expect(data.task.personal_prompt).toBe(prompt);
    expect(data.doctor.task).toEqual(data.task);
    expect(data.doctor.checks).toHaveLength(data.doctor.summary.pass);
  }

  function expectBrief(data: Record<string, any>): void {
    expect(Object.keys(data)[0]).toBe('brief');
    expect(data.brief).toBe(true);
    expect(data.task.personal_prompt).toBeUndefined();
    expect(data.task.personalPromptChars).toBe(Array.from(prompt).length);
    expect(data.doctor).toMatchObject({ ok: true, health: 'healthy', checks: [] });
    expect(data.doctor.task).toBeUndefined();
    expect(data.doctor.summary.pass).toBeGreaterThan(0);
  }

  it('start, add-repo, child create, remove-repo and restore-repo print the brief result and log the full one; without --brief nothing changes', async () => {
    const full = await cli('--json', 'start', 'full', '--repo', 'api', '--repo', 'web');
    expect(full.code).toBe(0);
    expectFull(full.out.data);
    expectValid('start-result', full.out);

    const started = await cli('--json', '--brief', 'start', 'short', '--repo', 'api', '--repo', 'web');
    expect(started.code).toBe(0);
    expectBrief(started.out.data);
    expectValid('start-result', started.out);
    expectInvalid('start-result', { ...started.out, data: { ...started.out.data, brief: undefined } });
    const startLog = await logged('short');
    expectFull(startLog.data);
    expect(started.out.data).toEqual(briefResult(startLog.data));

    const added = await cli('--brief', '--json', 'add-repo', 'short', '--repo', 'worker');
    expect(added.code).toBe(0);
    expectBrief(added.out.data);
    expectValid('add-repo-result', added.out);
    expect(added.out.data).toEqual(briefResult((await logged('short')).data));
    const addedFull = await cli('--json', 'add-repo', 'full', '--repo', 'worker');
    expectFull(addedFull.out.data);
    expectValid('add-repo-result', addedFull.out);

    const removed = await cli('--json', '--brief', 'remove-repo', 'short', '--repo', 'worker');
    expect(removed.code).toBe(0);
    expectBrief(removed.out.data);
    expectValid('remove-repo-result', removed.out);
    const restored = await cli('--json', '--brief', 'restore-repo', 'short', '--repo', 'worker');
    expect(restored.code).toBe(0);
    expectBrief(restored.out.data);
    expectValid('restore-repo-result', restored.out);
    const removedFull = await cli('--json', 'remove-repo', 'full', '--repo', 'worker');
    expectFull(removedFull.out.data);
    expectValid('remove-repo-result', removedFull.out);
    const restoredFull = await cli('--json', 'restore-repo', 'full', '--repo', 'worker');
    expectFull(restoredFull.out.data);
    expectValid('restore-repo-result', restoredFull.out);

    const child = await cli('--json', '--brief', 'child', 'create', path.basename(taskRoot('short')), 'short-child', '--repo', 'api');
    expect(child.code).toBe(0);
    expectBrief(child.out.data);
    expectValid('child-create-result', child.out);
    expect(child.out.data).toEqual(briefResult((await logged('short-child')).data));
    const childFull = await cli('--json', 'child', 'create', path.basename(taskRoot('full')), 'full-child', '--repo', 'api');
    expectFull(childFull.out.data);
    expectValid('child-create-result', childFull.out);

    // Without --json the data is printed alone, brief all the same; a result without a doctor report is unchanged.
    const text = await cli('--brief', 'add-repo', 'short', '--repo', 'worker');
    expectBrief(JSON.parse(text.stdout));
    const status = await cli('--json', 'status', 'short');
    expect((await cli('--json', '--brief', 'status', 'short')).stdout).toBe(status.stdout);
    expect((await cli('--brief', '--json', 'ls')).stdout).toBe((await cli('--json', 'ls')).stdout);
  });

  it('doctor gives its assessment once with the failing checks, in the result, in the error details and with --repair', async () => {
    await cli('--json', 'start', 'doc', '--repo', 'api');
    const healthy = await cli('--json', '--brief', 'doctor', 'doc');
    expect(healthy.code).toBe(0);
    expect(healthy.out.data).toEqual({
      brief: true, ok: true, health: 'healthy', operational: true, summary: expect.objectContaining({ pass: expect.any(Number), drift: 0 }),
      task: expect.objectContaining({ slug: 'doc', personalPromptChars: Array.from(prompt).length }), checks: []
    });
    expectValid('doctor-result', healthy.out.data);
    const fullHealthy = await cli('--json', 'doctor', 'doc');
    expect(fullHealthy.out.data.task.personal_prompt).toBe(prompt);
    expect(fullHealthy.out.data.checks).toHaveLength(fullHealthy.out.data.summary.pass);

    const docRoot = taskRoot('doc');
    await fs.rm(path.join(docRoot, 'AGENTS.md'));
    await fs.writeFile(path.join(docRoot, 'repos', 'api', 'README.md'), 'changed\n');
    const failed = await cli('--json', '--brief', 'doctor', 'doc');
    expect(failed.code).toBe(1);
    // one repairable check beside drift: the hint names the repair and says that the workspace is usable
    expect(failed.err.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Task doctor failed.', hint: expect.stringMatching(/^The workspace is usable\. Fix the repairable checks: preview with `betty doctor task-doc-\w+ --repair --dry-run --json`, then run `betty doctor task-doc-\w+ --repair --execute --json`\. The other failing checks are drift /) });
    const details = failed.err.error.details;
    expect(details).toMatchObject({ brief: true, ok: false, health: 'degraded', summary: { drift: 1, repairable: 1 }, task: { personalPromptChars: Array.from(prompt).length } });
    expect(details.checks.map((check: Record<string, unknown>) => check.check)).toEqual(['file:AGENTS.md', 'dirty']);
    expectValid('doctor-result', details);
    const fullFailed = await cli('--json', 'doctor', 'doc');
    expect(fullFailed.err.error.details.checks).toHaveLength(details.summary.pass + 2);
    expect(fullFailed.err.error.details.brief).toBeUndefined();
    // Without --json a failure prints its code, message and hint only, as before.
    const textFailed = await cli('--brief', 'doctor', 'doc');
    expect(textFailed).toMatchObject({ code: 1, stdout: '', stderr: expect.stringMatching(/^VALIDATION_ERROR: Task doctor failed\.\nThe workspace is usable\. Fix the repairable checks: [^\n]*$/) });

    const dryRun = await cli('--json', '--brief', 'doctor', 'doc', '--repair', '--dry-run');
    expect(dryRun.code).toBe(0);
    expect(dryRun.out.data.before).toBeUndefined();
    expect(dryRun.out.data.after).toBeUndefined();
    expect(dryRun.out.data.repair).toEqual({ mode: 'dry-run', actions: [expect.objectContaining({ check: 'file:AGENTS.md', status: 'planned' })] });
    expect(dryRun.out.data.checks).toHaveLength(2);
    expectValid('doctor-result', dryRun.out.data);

    // The repair leaves the dirty file, so execute fails: once, brief, in the details; the log keeps before and after.
    const executed = await cli('--json', '--brief', 'doctor', 'doc', '--repair', '--execute');
    expect(executed.code).toBe(1);
    const repaired = executed.err.error.details;
    expect(repaired).toMatchObject({ brief: true, summary: { drift: 1, repairable: 0 }, repair: { mode: 'execute', actions: [expect.objectContaining({ status: 'applied' })] } });
    expect(repaired.checks.map((check: Record<string, unknown>) => check.check)).toEqual(['dirty']);
    expect(repaired.before).toBeUndefined();
    expect(repaired.after).toBeUndefined();
    expectValid('doctor-result', repaired);
    const log = await logged('doc');
    expect(log.error.details.before.checks.length).toBeGreaterThan(2);
    expect(log.error.details.after).toEqual(expect.objectContaining({ summary: repaired.summary }));
  });

  it('a lifecycle command whose doctor gate fails prints brief details and logs the full ones', async () => {
    await cli('--json', 'start', 'gate', '--repo', 'api');
    git(['remote', 'set-url', 'origin', path.join(base, 'wrong-origin')], path.join(taskRoot('gate'), 'repos', 'api'));
    const failed = await cli('--json', '--brief', 'add-repo', 'gate', '--repo', 'web');
    expect(failed.code).toBe(1);
    expect(failed.err.error.message).toBe('Task doctor failed after add-repo.');
    const details = failed.err.error.details;
    expect(Object.keys(details)[0]).toBe('brief');
    expect(details.doctor.task).toBeUndefined();
    expect(details.doctor.checks).toEqual([expect.objectContaining({ repo: 'api', check: 'origin', state: 'repairable' })]);
    expect(details).toMatchObject({ taskRoot: taskRoot('gate'), incompleteRepos: [], failureHooks: expect.any(Object) });
    expectValid('command-result', failed.err);
    const log = await logged('gate');
    expect(log.error.details.doctor.task.personal_prompt).toBe(prompt);
    expect(failed.err.error.details).toEqual(briefResult(log.error.details));
  });
  it('is accepted after the subcommand too, shortens a resumed start, and a successful --repair --execute gives the repaired assessment once', async () => {
    await cli('--json', 'start', 'pos', '--repo', 'api');
    const after = await cli('doctor', 'pos', '--json', '--brief');
    expect(after.out.data).toMatchObject({ brief: true, ok: true, checks: [] });
    const resumed = await cli('start', 'pos', '--repo', 'api', '--brief', '--json');
    expect(resumed.code).toBe(0);
    expect(resumed.out.data.resumed).toBe(true);
    expectBrief(resumed.out.data);
    expectValid('start-result', resumed.out);
    const resumedFull = await cli('start', 'pos', '--repo', 'api', '--json');
    expect(resumedFull.out.data.resumed).toBe(true);
    expectFull(resumedFull.out.data);

    await fs.rm(path.join(taskRoot('pos'), 'AGENTS.md'));
    const executed = await cli('--json', '--brief', 'doctor', 'pos', '--repair', '--execute');
    expect(executed.code).toBe(0);
    expect(executed.out.data).toMatchObject({
      brief: true, ok: true, health: 'healthy', checks: [],
      repair: { mode: 'execute', actions: [expect.objectContaining({ check: 'file:AGENTS.md', status: 'applied' })] }
    });
    expect(executed.out.data.before).toBeUndefined();
    expect(executed.out.data.after).toBeUndefined();
    expect(executed.out.data.task.personal_prompt).toBeUndefined();
    expect(executed.out.data.task.personalPromptChars).toBe(Array.from(prompt).length);
    expectValid('doctor-result', executed.out.data);
    // The assessment printed once is the one after the repair; the log keeps the whole report.
    const log = await logged('pos');
    expect(log.data.before.summary.repairable).toBe(1);
    expect(log.data.after.summary.repairable).toBe(0);
    expect(executed.out.data).toEqual(briefResult(log.data));
  });

  it('remove-repo and restore-repo whose doctor gate fails print the brief details and log the full ones', async () => {
    await cli('--json', 'start', 'gates', '--repo', 'api', '--repo', 'web');
    git(['remote', 'set-url', 'origin', path.join(base, 'wrong-origin')], path.join(taskRoot('gates'), 'repos', 'api'));
    for (const [command, message] of [['remove-repo', 'Task doctor failed after remove-repo.'], ['restore-repo', 'Task doctor failed after restore-repo.']]) {
      const failed = await cli('--json', '--brief', command, 'gates', '--repo', 'web');
      expect(failed.code).toBe(1);
      expect(failed.err.error.message).toBe(message);
      const details = failed.err.error.details;
      expect(Object.keys(details)[0]).toBe('brief');
      expect(details.doctor.task).toBeUndefined();
      expect(details.doctor.checks).toEqual([expect.objectContaining({ repo: 'api', check: 'origin', state: 'repairable' })]);
      expectValid('command-result', failed.err);
      const log = await logged('gates');
      expect(log.error.details.doctor.checks.length).toBeGreaterThan(1);
      expect(log.error.details.doctor.task.personal_prompt).toBe(prompt);
      expect(details).toEqual(briefResult(log.error.details));
      // Without --brief the details are the full report, as before.
      const full = await cli('--json', command, 'gates', '--repo', 'web');
      expect(full.err.error.details.brief).toBeUndefined();
      expect(full.err.error.details.doctor.task.personal_prompt).toBe(prompt);
    }
  });

  it('hooks operation and hooks abandon print the saved result and failure details of an operation in brief form, the record on disk stays full', async () => {
    await cli('--json', 'start', 'ops', '--repo', 'api');
    const operationsDir = path.join(hookStore(root), 'operations');
    const [file] = readdirSync(operationsDir);
    const id = file.replace(/\.json$/, '');
    const record = await readHookOperation(root, id);
    expect(record.result).toMatchObject({ doctor: { task: { personal_prompt: prompt } } });
    const failureDoctor = (record.result as Record<string, any>).doctor;
    await saveHookOperation(root, { ...record, status: 'failed', phase: 'after', failure: { code: 'BLOCKING_STATE', message: 'after failed', exitCode: 2, details: { doctor: failureDoctor, result: record.result } } });

    const full = await cli('--json', 'hooks', 'operation', id);
    expect(full.out.data.brief).toBeUndefined();
    expect(full.out.data.result.doctor.checks.length).toBeGreaterThan(0);
    const shown = await cli('--json', '--brief', 'hooks', 'operation', id);
    expect(shown.code).toBe(0);
    const data = shown.out.data;
    expect(Object.keys(data)[0]).toBe('brief');
    expect(data.result.doctor).toMatchObject({ ok: true, checks: [] });
    expect(data.result.doctor.task).toBeUndefined();
    expect(data.result.task.personalPromptChars).toBe(Array.from(prompt).length);
    expect(data.result.task.personal_prompt).toBeUndefined();
    expect(data.failure.details.doctor.checks).toEqual([]);
    expect(data.failure.details.doctor.task).toBeUndefined();
    expect(data.failure.details.result.task.personalPromptChars).toBe(Array.from(prompt).length);
    // Only the task block next to a report changes; the manifest copy of the task is printed as it is.
    expect(data.manifest.task.personal_prompt).toBe(prompt);
    expect(data.manifest).toEqual(full.out.data.manifest);
    expectValid('hook-operation', data);
    // Only the printed form is shortened: the record on disk keeps every check and the prompt.
    expect(((await readHookOperation(root, id)).result as Record<string, any>).doctor.task.personal_prompt).toBe(prompt);

    await saveHookOperation(root, { ...(await readHookOperation(root, id)), status: 'running', pid: 2147483647 });
    const preview = await cli('--json', '--brief', 'hooks', 'abandon', id, '--note', 'Inspected; no process remains');
    expect(preview.code).toBe(0);
    expect(preview.out.data).toMatchObject({ brief: true, dryRun: true, operation: { status: 'unknown', result: { task: { personalPromptChars: Array.from(prompt).length }, doctor: { checks: [] } } } });
    expect(preview.out.data.operation.result.doctor.task).toBeUndefined();
  });

  it('is a core flag that a plugin option cannot claim: a provider declaring --brief or --no-brief fails to load', async () => {
    expect(RESERVED_FLAG_CLAIMS.has('--brief')).toBe(true);
    expect(RESERVED_FLAG_CLAIMS.has('key:brief')).toBe(true);
    for (const [flags, claim] of [['--brief', '--brief'], ['--no-brief', 'key:brief']]) {
      const provider = fakeCheckoutProvider({ type: 'x', runtimeKey: 'x', cli: { options: [{ flags, description: 'd' }], fromOptions: () => ({ type: 'x' }) } });
      const registry = await loadPlugins({ root, bundled: [fakePlugin('p', { checkoutProviders: [provider] })] });
      expect(registry.plugins).toEqual([]);
      expect(registry.records).toEqual([expect.objectContaining({ name: 'p', status: 'failed' })]);
      expect(registry.records[0].error).toMatchObject({ message: `Plugin p provides CLI flag ${claim}, which is built in.`, details: { reason: 'duplicate' } });
    }
  });
  it('the result schemas of every lifecycle command tell the brief shape from the full one', async () => {
    const results: Array<[string, any]> = [];
    const first = await cli('--json', 'start', 'shape', '--repo', 'api', '--repo', 'web');
    results.push(['start-result', first.out]);
    results.push(['add-repo-result', (await cli('--json', 'add-repo', 'shape', '--repo', 'worker')).out]);
    results.push(['remove-repo-result', (await cli('--json', 'remove-repo', 'shape', '--repo', 'worker')).out]);
    results.push(['restore-repo-result', (await cli('--json', 'restore-repo', 'shape', '--repo', 'worker')).out]);
    results.push(['child-create-result', (await cli('--json', 'child', 'create', path.basename(taskRoot('shape')), 'shape-child', '--repo', 'api')).out]);
    for (const [schema, full] of results) {
      const brief = { ...full, data: briefResult(full.data) };
      expectValid(schema, full);
      expectValid(schema, brief);
      const withData = (envelope: any, change: Record<string, unknown>) => ({ ...envelope, data: { ...envelope.data, ...change } });
      // A full result must keep its prompt text, its doctor task block and every check, and may not give the length.
      expectInvalid(schema, withData(full, { task: { ...full.data.task, personalPromptChars: 3 } }));
      expectInvalid(schema, withData(full, { doctor: { ...full.data.doctor, task: undefined } }));
      expectInvalid(schema, withData(brief, { brief: undefined }));
      // A brief result may not carry the prompt text, the doctor task block or a passing check.
      expectInvalid(schema, withData(brief, { task: { ...brief.data.task, personal_prompt: 'x' } }));
      expectInvalid(schema, withData(brief, { doctor: { ...brief.data.doctor, task: full.data.task } }));
      expectInvalid(schema, withData(brief, { doctor: { ...brief.data.doctor, checks: full.data.doctor.checks } }));
      expectInvalid(schema, withData(brief, { brief: false }));
    }
  });
});
