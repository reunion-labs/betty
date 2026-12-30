// `hooks.d/<integration>.json`: one Hook file per integration beside the user's `hooks.json`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listIntegrationHookFiles } from './hooks-integrations.js';
import { readUserHookConfigs } from './hooks-config.js';
import { readRun, recordPath } from './hooks-store.js';
import { runCli } from './index.js';
import { initRoot } from './init.js';
import { jsonSchemaDirectory, makeSourceRepo, makeTempDir } from './testing/index.js';
import { scanRepos } from './registry.js';

let base: string;
let root: string;
let config: string;
let log: string;

beforeEach(async () => {
  base = await makeTempDir('betty-hooks-d-');
  [root, config, log] = ['root', 'config', 'log'].map((name) => path.join(base, name)) as [string, string, string];
  await fs.mkdir(config);
  vi.stubEnv('BETTY_CONFIG_HOME', config);
  await initRoot(root);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function run(json: boolean, ...args: string[]) {
  const out: string[] = [], err: string[] = [];
  let code = 0;
  await runCli(['node', 'betty', '--no-auto-update', '--root', root, ...(json ? ['--json'] : []), ...args], {
    stdout: (value) => out.push(value), stderr: (value) => err.push(value), setExitCode: (value) => { code = value; }
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
async function cli(...args: string[]): Promise<{ code: number; envelope: any; data: any; error: any }> {
  const { code, out, err } = await run(true, ...args);
  const envelope = JSON.parse(out || err);
  return { code, envelope, data: envelope.data, error: envelope.error };
}
async function ok(...args: string[]): Promise<any> {
  const result = await cli(...args);
  expect(result.code, JSON.stringify(result.error)).toBe(0);
  return result.data;
}
async function valid(name: string, value: unknown): Promise<void> {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  for (const file of await fs.readdir(jsonSchemaDirectory())) {
    if (file.endsWith('.schema.json')) ajv.addSchema(JSON.parse(await fs.readFile(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
  }
  const validate = ajv.getSchema(`${name}.schema.json`)!;
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

const CREATED = 'workspace.create.after', CREATING = 'workspace.create.before';
// Appends its argument to the log, so that the log is the order in which the Hooks ran, and exits as told.
const SCRIPT = `echo "$1" >> '%LOG%'\nexit "\${2:-0}"\n`;
const script = (who: string, id: string, events = [CREATED], exit = '0', extra: Record<string, unknown> = {}) =>
  ({ id, enabled: true, events, script: who === 'user' ? 'run.sh' : `${who}/run.sh`, interpreter: '/bin/sh', args: [`${who}:${id}`, exit], ...extra });
const caller = (who: string, id: string, events: string[]) =>
  ({ id, enabled: true, type: 'prompt', executor: 'caller', prompt_file: who === 'user' ? 'ask.md' : `${who}/ask.md`, events });

const fileOf = (who: string) => (who === 'user' ? path.join(config, 'hooks.json') : path.join(config, 'hooks.d', `${who}.json`));
/** Installs the Hooks of the user (`hooks.json`) or of an integration, in the layout that the documentation recommends. */
async function install(who: string, ...hooks: unknown[]): Promise<string> {
  const own = who === 'user' ? config : path.join(config, 'hooks.d', who);
  await fs.mkdir(own, { recursive: true });
  await fs.writeFile(path.join(own, 'run.sh'), SCRIPT.replace('%LOG%', log));
  await fs.writeFile(path.join(own, 'ask.md'), `Ask for ${who}.\n`);
  await fs.writeFile(fileOf(who), JSON.stringify({ schema_version: 1, hooks }));
  return fileOf(who);
}
async function uninstall(who: string): Promise<void> {
  await fs.rm(fileOf(who));
  await fs.rm(path.join(config, 'hooks.d', who), { recursive: true });
}
const ran = async () => (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
/** `[hookId, file]` of each run of the last event, with the file only where the result has it. */
const sources = (runs: any[]) => runs.map((item) => [item.hookId, item.configPath && path.basename(item.configPath)]);

describe('the user-level Hook files', () => {
  it('are hooks.json alone when there is no hooks.d, and no result names it', async () => {
    const file = await install('user', script('user', 'note'), caller('user', 'tell', [CREATED]));
    const dryRun = await ok('start', 'demo', '--dry-run');
    expect(dryRun.hookOrder.flatMap((step: any) => step.hooks)).toEqual([
      { hookId: 'note', scope: 'global', repo: null, type: 'script', mode: 'sync' }, { hookId: 'tell', scope: 'global', repo: null, type: 'prompt', mode: 'sync' }]);
    const started = await ok('start', 'demo');
    const keys = ['id', 'hookId', 'repo', 'status', 'mode', 'error', 'exitCode', 'stdoutPath', 'stderrPath', 'retryOf'];
    for (const item of started.hooks.at(-1).runs) expect(Object.keys(item)).toEqual(keys);
    expect(Object.keys(started.callerFollowUps[0])).toEqual(['runId', 'event', 'hookId', 'scope', 'repo', 'request']);
    for (const item of (await ok('status', 'demo')).hooks.runs) expect(Object.keys(item)).toEqual([...keys, 'event', 'createdAt']);
    const inspected = await ok('hooks', 'inspect');
    expect(inspected).toMatchObject({ configPath: file, configs: [{ configPath: file }], integrationsDir: path.join(config, 'hooks.d'), skipped: [] });
    await valid('hook-inspect', inspected);
  });

  it('are those of hooks.d alone when there is no hooks.json', async () => {
    const file = await install('acme', script('acme', 'note'));
    const inspected = await ok('hooks', 'inspect');
    expect(inspected).toMatchObject({ configPath: null, hooks: [], configs: [{ configPath: file, hooks: [{ id: 'note' }],
      resources: [{ path: 'acme.json' }, { path: 'acme/run.sh' }] }] });
    expect(inspected).not.toHaveProperty('digest');
    await valid('hook-inspect', inspected);
    await ok('start', 'demo');
    expect(await ran()).toEqual(['acme:note']);
  });

  it('are none without either', async () => {
    const inspected = await ok('hooks', 'inspect');
    expect(inspected).toEqual({ configPath: null, hooks: [], configs: [], integrationsDir: path.join(config, 'hooks.d'), skipped: [] });
    await valid('hook-inspect', inspected);
    expect((await ok('start', 'demo')).hooks.flatMap((event: any) => event.runs)).toEqual([]);
  });

  it('run stage by stage over all of them: hooks.json, then hooks.d by name, then the repositories', async () => {
    const sourceDir = path.join(base, 'sources');
    await fs.mkdir(sourceDir);
    const repo = await makeSourceRepo(sourceDir, 'web');
    await fs.mkdir(path.join(repo, '.betty'));
    await fs.writeFile(path.join(repo, 'run.sh'), SCRIPT.replace('%LOG%', log));
    await fs.writeFile(path.join(repo, '.betty/hooks.json'), JSON.stringify({ schema_version: 1, hooks: [{ ...script('user', 'note'), args: ['repo:note'] }] }));
    const { git } = await import('./shell.js');
    git(['add', '.'], repo); git(['commit', '-m', 'hooks'], repo);
    await scanRepos(root, sourceDir, true);
    // By name and not by file name, in which `a-b.json` comes before `a.json`; installed in another order.
    for (const who of ['zeta', 'a-b', 'a', 'Beta']) {
      await install(who, caller(who, 'ask', [CREATING]), script(who, 'check', [CREATING]), script(who, 'note'), caller(who, 'tell', [CREATED]));
    }
    await install('user', caller('user', 'ask', [CREATING]), script('user', 'check', [CREATING]), script('user', 'note'), caller('user', 'tell', [CREATED]));
    const files = [undefined, 'Beta.json', 'a.json', 'a-b.json', 'zeta.json'];
    const each = (id: string) => files.map((file) => [id, file]);

    const dryRun = await cli('start', 'demo', '--repo', 'web', '--no-refresh-local', '--dry-run');
    await valid('start-result', dryRun.envelope);
    expect(dryRun.data.hookOrder.map((step: any) => [step.stage, step.event, sources(step.hooks)])).toEqual([
      ['confirm', CREATING, each('ask')], ['run', CREATING, each('check')], ['main', null, []],
      ['run', CREATED, each('note')], ['follow-up', CREATED, each('tell')], ['run', 'workspace.operation.failed', []]]);

    const refused = await cli('start', 'demo', '--repo', 'web', '--no-refresh-local');
    expect(refused.code).toBe(6);
    await valid('hook-confirmation-error', refused.envelope);
    expect(refused.error.details.prompts.map((item: any) => [path.basename(item.configPath), item.prompt])).toEqual(
      ['hooks.json', 'Beta.json', 'a.json', 'a-b.json', 'zeta.json'].map((file) => [file, `Ask for ${file === 'hooks.json' ? 'user' : path.basename(file, '.json')}.\n`]));
    expect(await ran()).toEqual([]);

    const started = await cli('start', 'demo', '--repo', 'web', '--no-refresh-local', '--confirm', refused.error.details.token);
    await valid('start-result', started.envelope);
    const order = ['user', 'Beta', 'a', 'a-b', 'zeta'];
    expect(await ran()).toEqual([...order.map((who) => `${who}:check`), ...order.map((who) => `${who}:note`), 'repo:note']);
    expect(sources(started.data.callerFollowUps)).toEqual(each('tell'));
    const plan = await ok('hooks', 'plan', 'demo', '--event', CREATED);
    await valid('hook-plan', plan.plan);
    expect(plan.plan.map((item: any) => [item.stage, item.hook.id, path.basename(item.configPath)])).toEqual([
      ...['hooks.json', 'Beta.json', 'a.json', 'a-b.json', 'zeta.json', 'hooks.json'].map((file) => ['run', 'note', file]),
      ...['hooks.json', 'Beta.json', 'a.json', 'a-b.json', 'zeta.json'].map((file) => ['follow-up', 'tell', file])]);
  });

  it('can use one Hook ID each: every result and record tells the two apart', async () => {
    const files = [await install('acme', script('acme', 'note')), await install('bolt', script('bolt', 'note', [CREATED], '3'))];
    const started = await cli('start', 'demo');
    await valid('start-result', started.envelope);
    const expected = [{ hookId: 'note', configPath: files[0], status: 'succeeded' }, { hookId: 'note', configPath: files[1], status: 'failed', exitCode: 3 }];
    expect(started.data.hooks.at(-1).runs).toMatchObject(expected);
    await valid('hook-summary', started.data.hooks.at(-1));
    const status = await cli('status', 'demo');
    await valid('status-result', status.envelope);
    const byFile = (items: any[]) => [...items].sort((a, b) => a.configPath.localeCompare(b.configPath));
    expect(byFile(status.data.hooks.runs)).toMatchObject(expected);
    const records = byFile((await ok('hooks', 'status', '--task', 'demo')).runs);
    expect(records).toMatchObject(expected);
    expect(records[0].digest).not.toBe(records[1].digest);
    for (const [index, name] of ['acme', 'bolt'].entries()) {
      await valid('hook-run', records[index]);
      expect((await fs.readdir(records[index].snapshotRoot, { recursive: true })).sort()).toEqual([name, `${name}.json`, `${name}/run.sh`]);
    }
  });
});

describe('the files that hooks.d does not read', () => {
  it('are listed by hooks inspect when their name ends with .json, with the reason', async () => {
    await install('acme', script('acme', 'note'));
    const directory = path.join(config, 'hooks.d'), content = await fs.readFile(fileOf('acme'), 'utf8');
    for (const name of ['.hidden.json', 'with space.json', 'LOUD.JSON', '.json', `${'x'.repeat(81)}.json`, 'acme.json.bak', 'acme.json.tmp-1', 'README.md', '.gitkeep']) await fs.writeFile(path.join(directory, name), content);
    // The name decides first: what has another one is not read, whatever it is.
    await fs.mkdir(path.join(directory, 'a folder.json'));
    await fs.symlink(fileOf('acme'), path.join(directory, '.#acme.json'));
    const inspected = await ok('hooks', 'inspect');
    await valid('hook-inspect', inspected);
    expect(inspected.configs).toHaveLength(1);
    expect(inspected.skipped).toEqual(['.#acme.json', '.hidden.json', '.json', 'LOUD.JSON', 'a folder.json', 'with space.json', `${'x'.repeat(81)}.json`]
      .map((name) => ({ path: path.join(directory, name), reason: 'invalid-name' })));
    await ok('start', 'demo');
    expect(await ran()).toEqual(['acme:note']);
  });

  it('do not include a backup whose name still ends with .json: that is another integration, and its Hooks run as well', async () => {
    await install('acme', script('acme', 'note'));
    for (const name of ['acme.json.bak', 'acme.bak.json']) await fs.copyFile(fileOf('acme'), path.join(config, 'hooks.d', name));
    expect(await ok('hooks', 'inspect')).toMatchObject({ configs: [{ configPath: fileOf('acme') }, { configPath: fileOf('acme.bak') }], skipped: [] });
    await ok('start', 'demo');
    expect(await ran()).toEqual(['acme:note', 'acme:note']);
  });

  it('include one that is removed while the directory is read', async () => {
    await install('acme', script('acme', 'note'));
    await install('bolt', script('bolt', 'note'));
    const readdir = fs.readdir;
    vi.spyOn(fs, 'readdir').mockImplementationOnce((async (...args: Parameters<typeof fs.readdir>) => {
      const entries = await readdir(...args);
      await uninstall('acme');
      return entries;
    }) as unknown as typeof fs.readdir);
    expect((await readUserHookConfigs()).configs.map((item) => path.basename(item.configPath))).toEqual(['bolt.json']);
  });
});

describe('a broken file of an integration', () => {
  const broken: Array<[string, string, (file: string) => Promise<unknown>]> = [
    ['is no JSON', 'Invalid lifecycle Hook JSON.', (file) => fs.writeFile(file, '{')],
    ['has an unsupported version', 'Invalid lifecycle Hook configuration.', (file) => fs.writeFile(file, JSON.stringify({ schema_version: 2, hooks: [] }))],
    ['has a key of the other type of Hook', 'Invalid lifecycle Hook configuration.', () => install('acme', script('acme', 'note', [CREATED, CREATING], '0', { prompt_file: 'acme/ask.md' }))],
    ['names a script that is gone', 'ENOENT', () => fs.rm(path.join(config, 'hooks.d/acme/run.sh'))],
    ['lists one ID twice', 'Duplicate Hook ID or event.', () => install('acme', script('acme', 'note'), script('acme', 'note'))],
    ['needs an interpreter that is not installed', 'Hook interpreter is unavailable.', () => install('acme', script('acme', 'note', [CREATED, CREATING], '0', { interpreter: 'no-such-interpreter' }))],
    ['names an unknown runner', 'runner', () => install('acme', { ...caller('acme', 'note', [CREATED, CREATING]), executor: 'runner', runner: 'nobody' })]
  ];

  it.each(broken)('that %s stops the command before anything runs, and the error names the file', async (_label, reason, damage) => {
    await install('user', script('user', 'check', [CREATING]));
    const file = await install('acme', script('acme', 'note', [CREATED, CREATING]));
    await damage(file);
    const refused = await cli('start', 'demo');
    expect(refused.code).toBe(3);
    await valid('command-result', refused.envelope);
    expect(refused.error).toMatchObject({ code: 'CONFIG_ERROR', message: expect.stringMatching(new RegExp(`^${file.replaceAll('.', '\\.')}: .*${reason}`)) });
    expect([refused.error.details.configPath, refused.error.details.hookConfigPath]).toContain(file);
    expect(refused.error.hint).toBeTruthy();
    // As text, where nobody sees the details.
    const text = await run(false, 'start', 'demo');
    expect(text.err).toContain(`CONFIG_ERROR: ${file}: `);
    expect(await ran()).toEqual([]);
    expect(await fs.readdir(path.join(root, 'tasks'))).toEqual([]);
  });

  it('keeps end from removing the task, and no longer does once that file is removed', async () => {
    await install('acme', script('acme', 'close', ['workspace.destroy.before']));
    await install('bolt', script('bolt', 'close', ['workspace.destroy.before']));
    const { taskRoot } = await ok('start', 'demo');
    await fs.writeFile(fileOf('acme'), '{');
    expect((await cli('end', 'demo', '--execute')).error).toMatchObject({ code: 'CONFIG_ERROR', message: expect.stringContaining(fileOf('acme')) });
    expect((await fs.stat(taskRoot)).isDirectory()).toBe(true);
    expect((await cli('hooks', 'inspect')).error).toMatchObject({ code: 'CONFIG_ERROR', details: { configPath: fileOf('acme') } });
    await uninstall('acme');
    await ok('end', 'demo', '--execute');
    expect(await ran()).toEqual(['bolt:close']);
  });

  const irregular: Array<[string, (file: string, moved: string) => Promise<unknown>]> = [
    ['a symlink to it', (file, moved) => fs.symlink(moved, file)],
    ['a symlink to nothing', (file, moved) => fs.symlink(`${moved}-gone`, file)],
    ['a directory', (file) => fs.mkdir(file)],
    ['a named pipe', async (file) => execFileSync('mkfifo', [file])]
  ];

  it.each(irregular)('is also %s in the place of the file: a Hook that would refuse the operation is not passed over', async (_label, place) => {
    const file = await install('acme', script('acme', 'check', [CREATING, 'workspace.destroy.before'], '4'));
    expect((await cli('start', 'demo')).error).toMatchObject({ code: 'BLOCKING_STATE', details: { hooks: { veto: true } } });
    const moved = path.join(base, 'acme.json');
    await fs.rename(file, moved);
    const { task, taskRoot } = await ok('start', 'before');
    await place(file, moved);

    const reason = { code: 'CONFIG_ERROR', message: `${file}: The Hook file of an integration must be a regular file.`,
      hint: expect.stringMatching(/^Replace it with a regular file .*, or remove it if the integration "acme" is not used any more\.$/), details: { configPath: file } };
    for (const command of [['start', 'demo'], ['end', 'before', '--execute'], ['hooks', 'plan', 'before', '--event', CREATED], ['hooks', 'inspect']]) {
      const refused = await cli(...command);
      expect(refused, command.join(' ')).toMatchObject({ code: 3, error: reason });
      await valid('command-result', refused.envelope);
    }
    expect(await fs.readdir(path.join(root, 'tasks'))).toEqual([path.basename(taskRoot)]);

    // What only looks at tasks and at earlier runs still works, so that the user can find out and repair it.
    expect(await ok('ls')).toMatchObject([{ id: task.id }]);
    expect(await ok('status', 'before')).toMatchObject({ task: { id: task.id } });
    expect(await ok('locate', 'before')).toMatchObject({ taskRoot });
    expect(await ok('doctor', 'before')).toMatchObject({ ok: true });
    for (const command of ['status', 'wait']) expect(await ok('hooks', command, '--task', 'before')).toMatchObject({ runs: [] });

    // As the hint says: a regular file is read again, and without one the integration is gone.
    await fs.rm(file, { recursive: true });
    await fs.copyFile(moved, file);
    expect((await cli('start', 'demo')).error).toMatchObject({ code: 'BLOCKING_STATE', details: { hooks: { veto: true } } });
    await fs.rm(file);
    await ok('end', 'before', '--execute');
    expect(await ran()).toEqual(['acme:check', 'acme:check']);
  });

  it('is also hooks.d itself when it is no directory', async () => {
    const directory = path.join(config, 'hooks.d'), elsewhere = path.join(base, 'elsewhere');
    await fs.mkdir(elsewhere);
    for (const place of [() => fs.writeFile(directory, ''), () => fs.symlink(elsewhere, directory)]) {
      await place();
      expect((await cli('start', 'demo')).error).toMatchObject({ code: 'CONFIG_ERROR', message: 'Hook base must be a real directory.', hint: expect.stringContaining(directory), details: { base: directory } });
      await fs.rm(directory);
    }
    // What cannot be looked at is not taken for absent.
    await fs.writeFile(path.join(base, 'file'), '');
    await expect(listIntegrationHookFiles(path.join(base, 'file'))).rejects.toMatchObject({ code: 'ENOTDIR' });
    vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'file'));
    await expect(readUserHookConfigs()).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});

describe('a key that this version does not know in the file of an integration', () => {
  const warning = (file: string, ...unknownKeys: string[]) => ({ code: 'unknown-key', filePath: file, unknownKeys, message: expect.stringContaining('newer version of Betty') });

  it('is ignored, and each command that reads the file names it once, with the path of the file and not of a snapshot', async () => {
    await install('acme', script('acme', 'note', [CREATED], '3'));
    const known = (await ok('hooks', 'inspect')).configs[0].hooks;
    const file = await install('acme', script('acme', 'note', [CREATED], '3', { retries: 2 }));
    // Another one with the same key is not counted with it: the two have to be repaired apart.
    const other = await install('bolt', script('bolt', 'note', [CREATED], '0', { retries: 2 }));
    const warnings = [warning(file, 'hooks.0.retries'), warning(other, 'hooks.0.retries')];

    const inspected = await cli('hooks', 'inspect');
    expect(inspected).toMatchObject({ code: 0, envelope: { warnings } });
    expect(inspected.data.configs[0].hooks).toEqual(known);
    await valid('hook-inspect', inspected.data);
    await valid('command-result', inspected.envelope);
    const text = await run(false, 'hooks', 'inspect');
    expect(JSON.parse(text.out)).toEqual(inspected.data);
    expect(text.err.split('\n').map((line) => line.split(': ').slice(0, 2).join(': '))).toEqual([file, other].map((path) => `warning: unknown keys in ${path}`));

    const started = await cli('start', 'demo');
    expect(started).toMatchObject({ code: 0, envelope: { warnings } });
    await valid('start-result', started.envelope);
    expect(await ran()).toEqual(['acme:note', 'bolt:note']);
    expect((await cli('hooks', 'plan', 'demo', '--event', CREATED)).envelope.warnings).toEqual(warnings);
    const retried = await cli('hooks', 'retry', started.data.hooks.at(-1).runs[0].id, '--key', 'again');
    expect(retried).toMatchObject({ code: 0, data: { status: 'failed', exitCode: 3 } });
    expect(retried.envelope).not.toHaveProperty('warnings');
  });

  it('is no longer ignored in a file of a newer version, whose error says to upgrade', async () => {
    const file = await install('acme', script('acme', 'note'));
    await fs.writeFile(file, JSON.stringify({ schema_version: 2, hooks: [], retries: 2 }));
    const { error, envelope } = await cli('start', 'demo');
    expect(error).toMatchObject({ code: 'CONFIG_ERROR', message: `${file}: Invalid lifecycle Hook configuration.`, hint: expect.stringContaining(`A newer version of Betty wrote ${file}: `), details: { configPath: file, subcode: 'unsupported-file-version', fileVersion: 2, supportedVersion: 1 } });
    expect(envelope).not.toHaveProperty('warnings');
    expect(await fs.readdir(path.join(root, 'tasks'))).toEqual([]);
  });

  it('is refused when only the other type of Hook has it, and the error names file and key', async () => {
    const file = await install('acme', script('acme', 'note', [CREATED], '0', { prompt_file: 'acme/ask.md', retries: 2 }));
    expect((await cli('hooks', 'inspect')).error).toMatchObject({
      message: `${file}: Invalid lifecycle Hook configuration.`, hint: expect.stringContaining('This version knows hooks.0.prompt_file, but in an entry of another kind: '),
      details: { configPath: file, subcode: 'unknown-key', unknownKeys: ['hooks.0.prompt_file', 'hooks.0.retries'] }
    });
  });
});

describe('the Hooks of an integration', () => {
  it('can veto an operation, after which no later Hook of the event runs', async () => {
    await install('user', script('user', 'check', [CREATING]));
    const file = await install('acme', script('acme', 'check', [CREATING], '4'));
    await install('bolt', script('bolt', 'check', [CREATING]));
    const refused = await cli('start', 'demo');
    expect(refused).toMatchObject({ code: 2, error: { code: 'BLOCKING_STATE', details: { mainOperation: 'not-completed', hooks: { veto: true } } } });
    const { runs } = refused.error.details.hooks;
    expect(sources(runs)).toEqual([['check', undefined], ['check', 'acme.json'], ['check', 'bolt.json']]);
    expect(runs.map((item: any) => item.status)).toEqual(['succeeded', 'failed', 'prepared']);
    expect(runs[1]).toMatchObject({ configPath: file, exitCode: 4 });
    expect(refused.error.hint).toContain(`hooks status ${runs[1].id}`);
    expect(await ran()).toEqual(['user:check', 'acme:check']);
    expect(await fs.readdir(path.join(root, 'tasks'))).toEqual([]);
  });

  it('are retried from the snapshot, also after the integration was removed, and pruned with their task', async () => {
    const file = await install('acme', script('acme', 'note', [CREATED], '3'));
    const started = await ok('start', 'demo');
    const failed = started.hooks.at(-1).runs[0].id;
    await uninstall('acme');
    const retried = await ok('hooks', 'retry', failed, '--key', 'again');
    await valid('hook-run', retried);
    expect(retried).toMatchObject({ hookId: 'note', configPath: file, retryOf: failed, attempt: 2, status: 'failed', exitCode: 3 });
    expect(await ran()).toEqual(['acme:note', 'acme:note']);
    // A snapshot that was changed is refused, whichever of its files it is.
    const { snapshotRoot } = await readRun(root, failed);
    for (const name of ['acme.json', 'acme/run.sh']) {
      const target = path.join(snapshotRoot, name), content = await fs.readFile(target, 'utf8');
      await fs.writeFile(target, `${content}\n`);
      expect((await cli('hooks', 'retry', retried.id, '--key', 'more')).error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Hook snapshot integrity check failed.' });
      await fs.writeFile(target, content);
    }
    await fs.rename(path.join(snapshotRoot, 'acme.json'), path.join(snapshotRoot, 'hooks.json'));
    expect((await cli('hooks', 'retry', retried.id, '--key', 'more')).error).toMatchObject({ message: 'Hook snapshot integrity check failed.' });

    await ok('end', 'demo', '--execute');
    expect(await ok('hooks', 'prune', '--older-than', '0', '--execute')).toMatchObject({ totals: { tasks: 1, runs: 2 }, skipped: [] });
    await expect(fs.stat(recordPath(root, failed))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(snapshotRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('leave a run of hooks.json as it is, even where the configuration directory is itself called hooks.d', async () => {
    config = path.join(base, 'hooks.d');
    vi.stubEnv('BETTY_CONFIG_HOME', config);
    await install('user', script('user', 'note', [CREATED], '3'));
    await install('hooks', script('hooks', 'note', [CREATED], '3'));
    const runs = (await ok('start', 'demo')).hooks.at(-1).runs;
    for (const item of runs) expect(await ok('hooks', 'retry', item.id, '--key', 'again')).toMatchObject({ status: 'failed', exitCode: 3 });
    expect(await ran()).toEqual(['user:note', 'hooks:note', 'user:note', 'hooks:note']);
  });

  it('stay the same when another integration is installed or removed', async () => {
    await install('user', script('user', 'note'));
    await install('acme', script('acme', 'note'), script('acme', 'close', ['workspace.destroy.after']));
    const files = async () => Promise.all([fileOf('user'), fileOf('acme'), path.join(config, 'hooks.d/acme/run.sh')].map(async (file) => [await fs.readFile(file, 'utf8'), (await fs.stat(file)).mtimeMs]));
    await ok('start', 'demo');
    const plan = async () => (await ok('hooks', 'plan', 'demo', '--event', CREATED)).plan;
    const before = { files: await files(), plan: await plan() };
    await install('bolt', script('bolt', 'note'));
    const during = await plan();
    expect(during).toHaveLength(3);
    expect(during.filter((item: any) => item.configPath !== fileOf('bolt'))).toEqual(before.plan);
    await ok('start', 'second');
    await uninstall('bolt');
    expect({ files: await files(), plan: await plan() }).toEqual(before);
    await ok('start', 'third');
    expect(await ran()).toEqual(['user:note', 'acme:note', 'user:note', 'acme:note', 'bolt:note', 'user:note', 'acme:note']);
  });
});
