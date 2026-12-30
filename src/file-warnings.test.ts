// What a command says about the keys that it ignored in the files it read: once for each file, in the envelope of a result
// and of an error, in the command log, and without --json in a line on stderr.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { fileWarnings, fileWarningText, MAX_KEYS, MAX_WARNINGS, noteUnknownKeys, unknownKeysFoundIn, withFileWarnings } from './file-warnings.js';
import { createProgram, runCli } from './index.js';
import { manifestRelativePath } from './manifest.js';
import { pluginsConfigPath } from './plugins.js';
import { externalTimeout } from './testing/external-timeout.js';
import { jsonSchemaDirectory, makeSourceRepo, makeTempDir, rootPaths } from './testing/index.js';
import { launchConfigPath } from './user-config.js';

const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
const schemas = readdirSync(jsonSchemaDirectory()).filter((name) => name.endsWith('.schema.json'));
for (const file of schemas) ajv.addSchema(JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
function expectValid(schema: string, value: unknown): void {
  const validate = ajv.getSchema(schema)!;
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

let base = '';
let root = '';

beforeEach(async () => {
  base = await makeTempDir('betty-file-warnings-');
  root = path.join(base, 'root');
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await run('init');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface Output { code: number; stdout: string[]; stderr: string[] }
async function run(...args: string[]): Promise<Output> {
  const output: Output = { code: 0, stdout: [], stderr: [] };
  await runCli(['node', 'betty', '--root', root, ...args], { stdout: (text) => output.stdout.push(text), stderr: (text) => output.stderr.push(text), setExitCode: (value) => { output.code = value; } });
  return output;
}
/** The only thing that a command prints with --json, on the one stream or the other. */
async function json(...args: string[]): Promise<any> {
  const { code, stdout, stderr } = await run(...args, '--json');
  const envelope = JSON.parse([...stdout, ...stderr].join('\n'));
  expect([stdout.length, stderr.length]).toEqual(envelope.ok ? [1, 0] : [0, 1]);
  expect(code === 0).toBe(envelope.ok);
  return envelope;
}
/** Adds keys to a YAML file. */
async function add(file: string, keys: Record<string, unknown>, at: string[] = []): Promise<void> {
  const document = YAML.parseDocument(await fs.readFile(file, 'utf8').catch(() => 'schema_version: 1\n'));
  for (const [key, value] of Object.entries(keys)) document.setIn([...at, key], value);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, document.toString());
}
const config = () => rootPaths(root).config;
const manifest = (taskRoot: string) => path.join(taskRoot, manifestRelativePath);
const start = async (slug: string, ...args: string[]): Promise<string> => (await json('start', slug, ...args)).data.taskRoot;

const MESSAGE = 'This version does not know these keys and ignores them. Each is either misspelled or was written by a newer version of Betty: correct a misspelled key; a newer one can stay, and works after an upgrade with `betty update apply --json`.';
const warning = (filePath: string, unknownKeys: string[], more: Record<string, unknown> = {}) => ({ code: 'unknown-key', filePath, unknownKeys, ...more, message: MESSAGE });

describe('the warnings of a command', () => {
  it('are next to its result, and not there when there is nothing to say', async () => {
    const before = await json('config', 'show');
    expect(Object.keys(before)).toEqual(['ok', 'command', 'data']);
    await add(config(), { color: 'red' }, ['workspace']);
    await add(config(), { extra: { a: 1 } });
    const after = await json('config', 'show');
    expect(after).toEqual({ ...before, warnings: [warning(config(), ['workspace.color', 'extra'])] });
    expect(Object.keys(after)).toEqual(['ok', 'command', 'data', 'warnings']);
    expectValid('config-result.schema.json', after);
    expectValid('command-result.schema.json', after);
    expect((await json('config', 'show', '--brief')).warnings).toEqual(after.warnings);
  });

  it('are next to its error, in the one text on stderr', async () => {
    const before = await json('repo', 'show', 'nothing');
    await add(rootPaths(root).registry, { extra: 1 });
    const after = await json('repo', 'show', 'nothing');
    expect(after).toEqual({ ...before, warnings: [warning(rootPaths(root).registry, ['extra'])] });
    expect(Object.keys(after)).toEqual(['ok', 'command', 'error', 'warnings']);
    expectValid('command-result.schema.json', after);
  });

  it('are a line on stderr without --json, behind the rest, and stdout is as it was', async () => {
    const [shown, failed] = [await run('config', 'show'), await run('repo', 'show', 'nothing')];
    for (const file of [config(), rootPaths(root).registry]) await add(file, { extra: 1, more: 2 });
    const line = (file: string) => `warning: unknown keys in ${file}: extra, more. ${MESSAGE}`;
    expect(await run('config', 'show')).toEqual({ ...shown, stderr: [line(config())] });
    expect(await run('repo', 'show', 'nothing')).toEqual({ ...failed, stderr: [...failed.stderr, line(rootPaths(root).registry)] });
  });

  it('are there for a usage error and for a plugin that keeps every command from running', async () => {
    await add(pluginsConfigPath(root), { extra: 1 });
    const warnings = [warning(pluginsConfigPath(root), ['extra'])];
    expect(await json('ls', '--nope')).toMatchObject({ error: { details: { subcode: 'unknown-option' } }, warnings });
    expect((await run('ls', '--nope')).stderr.at(-1)).toMatch(/^warning: unknown keys in .*plugins\.yaml: extra\. /);
    await add(pluginsConfigPath(root), { plugins: [{ module: path.join(base, 'gone.js'), order: 1 }] });
    const both = [warning(pluginsConfigPath(root), ['plugins.0.order', 'extra'])];
    expect(await json('ls')).toMatchObject({ ok: false, command: 'ls', error: { details: { reason: 'not-found' } }, warnings: both });
    expect((await run('ls')).stderr.at(-1)).toMatch(/^warning: unknown keys in .*plugins\.yaml: plugins\.0\.order, extra\. /);
  });

  it('are there for update rollback as well', async () => {
    const before = await json('update', 'rollback', '--dry-run');
    await add(pluginsConfigPath(root), { extra: 1 });
    const after = await json('update', 'rollback', '--dry-run');
    expect(after).toEqual({ ...before, warnings: [warning(pluginsConfigPath(root), ['extra'])] });
    expectValid('update-result.schema.json', after);
    expect(await json('update', 'rollback', '--nope')).toMatchObject({ ok: false, command: 'update rollback', warnings: after.warnings });
  });

  it('are found by a program that runs without runCli as well', async () => {
    await add(config(), { extra: 1 });
    const stdout: string[] = [];
    await createProgram({ stdout: (text) => stdout.push(text) }).parseAsync(['node', 'betty', '--root', root, 'config', 'show', '--json']);
    expect(JSON.parse(stdout[0]!).warnings).toEqual([warning(config(), ['extra'])]);
  });

  it('name a file once, however often and under whatever path it is read, and are in the command log', async () => {
    await makeSourceRepo(path.join(base, 'sources'), 'one');
    await run('repo', 'scan', path.join(base, 'sources'), '--write');
    await add(rootPaths(root).registry, { mirror: 'x' }, ['repos', 'one']);
    await add(config(), { extra: 1 });
    const started = await json('start', 'demo', '--repo', 'one');
    const warnings = [warning(rootPaths(root).registry, ['repos.one.mirror']), warning(config(), ['extra'])];
    expect(started.warnings).toEqual(warnings);
    expectValid('start-result.schema.json', started);
    const runs = path.join(started.data.taskRoot, 'context/runs');
    const [log] = readdirSync(runs).filter((name) => name.includes('start'));
    const logged = JSON.parse(readFileSync(path.join(runs, log!, 'command-result.json'), 'utf8'));
    expect(logged.warnings).toEqual(warnings);
    expectValid('command-result.schema.json', logged);

    await add(manifest(started.data.taskRoot), { extra: 1 });
    const link = path.join(base, 'link');
    await fs.symlink(root, link);
    const found = await unknownKeysFoundIn(async () => {
      for (const at of [root, link]) noteUnknownKeys(manifest(path.join(at, path.relative(root, started.data.taskRoot))), [{ path: [], key: 'extra' }]);
    });
    expect(found).toHaveLength(1);
    // The log that somebody asks for has them too, also for an error.
    await run('--log-dir', path.join(base, 'log'), 'repo', 'show', 'nothing');
    expect(JSON.parse(readFileSync(path.join(base, 'log/command-result.json'), 'utf8'))).toMatchObject({ ok: false, warnings: [warning(rootPaths(root).registry, ['repos.one.mirror'])] });
  }, externalTimeout(60_000));

  it('name the keys of a repo that remove-repo takes out of the manifest, whether or not others stay in it', async () => {
    for (const name of ['one', 'two']) await makeSourceRepo(path.join(base, 'sources'), name);
    await run('repo', 'scan', path.join(base, 'sources'), '--write');
    for (const [slug, others] of [['alone', []], ['demo', ['extra', 'task.color']]] as const) {
      const taskRoot = await start(slug, '--repo', 'one', '--repo', 'two');
      const file = manifest(taskRoot);
      await add(file, { note: 'x' }, ['repos', 'one']);
      if (others.length > 0) {
        await add(file, { color: 1 }, ['task']);
        await add(file, { extra: 1 });
      }
      const removed = await json('remove-repo', path.basename(taskRoot), '--repo', 'one');
      expect(removed).toMatchObject({ ok: true, warnings: [warning(file, expect.any(Array) as never)] });
      expect([...removed.warnings[0].unknownKeys].sort()).toEqual([...others, 'repos.one.note'].sort());
      expect((await json('status', path.basename(taskRoot))).warnings?.[0].unknownKeys.sort()).toEqual(others.length > 0 ? [...others].sort() : undefined);
    }
  }, externalTimeout(60_000));

  it('have all the keys that a file had while the command ran, each once, also those that a part of it looked for', async () => {
    const at = (key: string) => ({ path: ['task'], key });
    const warnings = await withFileWarnings(async () => {
      noteUnknownKeys('/f/manifest.yaml', [at('a'), at('b')]);
      expect(await unknownKeysFoundIn(async () => noteUnknownKeys('/f/manifest.yaml', [at('b'), at('c')]))).toEqual([{ filePath: '/f/manifest.yaml', unknownKeys: ['task.b', 'task.c'] }]);
      return fileWarnings();
    });
    expect(warnings).toEqual([warning('/f/manifest.yaml', ['task.a', 'task.b', 'task.c'])]);
  });

  it('name launch.yaml and hooks.json, and not the copy of hooks.json that a Hook runs from', async () => {
    await add(launchConfigPath(), { theme: 'dark' });
    expect((await json('open', 'demo', '--target', 'nowhere', '--app', 'none')).warnings).toEqual([warning(launchConfigPath(), ['theme'])]);
    const hooks = path.join(base, 'config/hooks.json');
    await fs.writeFile(path.join(base, 'config/run.sh'), 'exit 0\n');
    await fs.writeFile(hooks, JSON.stringify({ schema_version: 1, hooks: [{ id: 'one', events: ['workspace.create.after'], script: 'run.sh', interpreter: '/bin/sh', enabled: true, retries: 2 }] }));
    const started = await json('start', 'demo');
    expect(started.data.hooks.at(-1).runs).toMatchObject([{ hookId: 'one', status: 'succeeded' }]);
    expect(started.warnings).toEqual([warning(hooks, ['hooks.0.retries'])]);
  }, externalTimeout(60_000));
});

describe('a command that reads many files', () => {
  it('has one entry for the tasks with the same unknown keys', async () => {
    const roots: string[] = [];
    for (const name of ['a', 'b', 'c', 'd']) roots.push(await start(name));
    for (const taskRoot of roots.slice(0, 3)) await add(manifest(taskRoot), { color: 1 }, ['task']);
    await add(manifest(roots[3]!), { color: 1 });
    const { data, warnings } = await json('ls');
    expect(data).toHaveLength(4);
    expect(data.some((entry: { error?: unknown }) => entry.error)).toBe(false);
    expect(warnings).toEqual(expect.arrayContaining([warning(expect.any(String) as never, ['task.color'], { otherFiles: 2 }), warning(manifest(roots[3]!), ['color'])]));
    expect(warnings).toHaveLength(2);
    expectValid('list-result.schema.json', { ok: true, command: 'ls', data, warnings });
    const { stderr } = await run('ls');
    expect(stderr).toHaveLength(2);
    expect(stderr.join('\n')).toMatch(/^warning: unknown keys in \S+manifest\.yaml and 2 other files: task\.color\. /m);
    // A task that is ruled out by its task block is not read as a whole, and is no reason to say anything.
    expect(await json('status', path.basename(roots[3]!))).toMatchObject({ warnings: [warning(manifest(roots[3]!), ['color'])] });
  }, externalTimeout(60_000));

  it('has a limit for the entries and for the keys in one', async () => {
    const warnings = async (files: number, keys = 1) => withFileWarnings(async () => {
      for (let file = 0; file < files; file += 1) noteUnknownKeys(`/f${file}/manifest.yaml`, Array.from({ length: keys }, (_, key) => ({ path: ['task', file], key: `k${key}` })));
      return fileWarnings();
    });
    expect(await warnings(MAX_WARNINGS)).toHaveLength(MAX_WARNINGS);
    const more = await warnings(MAX_WARNINGS + 1);
    expect(more).toHaveLength(MAX_WARNINGS + 1);
    expect(more.at(-1)).toEqual({ code: 'unknown-key', filePath: null, unknownKeys: [], otherFiles: 1, message: '1 more file has keys that this version does not know.' });
    expect((await warnings(MAX_WARNINGS + 7)).at(-1)).toMatchObject({ otherFiles: 7, message: '7 more files have keys that this version does not know.' });
    expect(await warnings(1, MAX_KEYS)).toEqual([warning('/f0/manifest.yaml', Array.from({ length: MAX_KEYS }, (_, key) => `task.0.k${key}`))]);
    expect((await warnings(1, MAX_KEYS + 3))[0]).toMatchObject({ unknownKeys: { length: MAX_KEYS }, otherKeys: 3 });
    expectValid('command-result.schema.json', { ok: true, command: 'ls', data: [], warnings: more });
  });

  it('prints the limits without --json', async () => {
    const taskRoots: string[] = [];
    for (let index = 0; index <= MAX_WARNINGS; index += 1) taskRoots.push(await start(`t${index}`));
    for (const [index, taskRoot] of taskRoots.entries()) await add(manifest(taskRoot), Object.fromEntries(Array.from({ length: index === 0 ? MAX_KEYS + 2 : 1 }, (_, key) => [`k${index}_${key}`, 1])));
    const { stderr } = await run('ls');
    expect(stderr).toHaveLength(MAX_WARNINGS + 1);
    expect(stderr.at(-1)).toBe('warning: 1 more file has keys that this version does not know.');
    if (stderr.some((line) => line.includes('k0_0'))) expect(stderr.join('\n')).toContain('k0_19 and 2 more. ');
    expect(fileWarningText({ code: 'unknown-key', filePath: '/f', unknownKeys: ['a'], otherFiles: 1, message: 'Why.' })).toBe('warning: unknown keys in /f and 1 other file: a. Why.');
  }, externalTimeout(60_000));

  it('notes nothing outside of a command', () => {
    noteUnknownKeys('/f/manifest.yaml', [{ path: [], key: 'extra' }]);
    expect(fileWarnings()).toEqual([]);
  });
});

describe('doctor', () => {
  it('names the unknown keys of a manifest in its check, and the task is as well as before', async () => {
    const taskRoot = await start('demo');
    const before = await json('doctor', path.basename(taskRoot));
    expect(before.data.checks[0]).not.toHaveProperty('unknownKeys');
    await add(manifest(taskRoot), { color: 1 }, ['task']);
    const after = await json('doctor', path.basename(taskRoot));
    const [check, ...others] = before.data.checks;
    expect(after).toEqual({ ...before, data: { ...before.data, checks: [{ ...check, unknownKeys: ['task.color'] }, ...others] }, warnings: [warning(manifest(taskRoot), ['task.color'])] });
    expect(after.data).toMatchObject({ ok: true, health: 'healthy' });
    expectValid('doctor-result.schema.json', after.data);
    const brief = await json('doctor', path.basename(taskRoot), '--brief');
    expect(brief).toMatchObject({ data: { brief: true, ok: true, checks: [] }, warnings: after.warnings });
  });

  it('without a task names those of the files of the root, and nothing when there are none', async () => {
    const before = await json('doctor');
    expect(before.data).not.toHaveProperty('unknownKeys');
    const paths = rootPaths(root);
    const files = [paths.registry, paths.businesses, paths.config, paths.poolConfig, pluginsConfigPath(root)];
    for (const file of files) await add(file, { extra: 1, ...(file === paths.businesses ? { businesses: {} } : file === paths.poolConfig ? { repos: {} } : {}) });
    const after = await json('doctor');
    expect(after.data.unknownKeys).toEqual({ count: 5, items: files.map((filePath) => ({ filePath, unknownKeys: ['extra'] })), hint: expect.stringContaining('misspelled') });
    expect({ ...after.data, unknownKeys: undefined }).toEqual({ ...before.data, unknownKeys: undefined });
    expect(after.warnings).toHaveLength(5);
    expectValid('root-doctor-result.schema.json', after.data);
    // One that cannot be used at all is no finding, as before, and keeps no other from being named.
    await fs.writeFile(paths.registry, 'repos: 1\nextra: 1\n');
    expect((await json('doctor')).data.unknownKeys.items.map((item: { filePath: string }) => item.filePath)).toEqual(files.slice(1));
  });
});

describe('the schemas', () => {
  it('have the same warnings in every envelope, and in nothing else', () => {
    const read = (name: string) => JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), name), 'utf8'));
    const { warnings } = read('command-result.schema.json').properties;
    const envelopes = schemas.filter((name) => { const { properties = {} } = read(name); return 'ok' in properties && 'command' in properties && name !== 'run-index-entry.schema.json'; });
    expect(envelopes).toHaveLength(30);
    for (const name of envelopes) expect(read(name).properties.warnings, name).toEqual(warnings);
    expect(warnings.maxItems).toBe(MAX_WARNINGS + 1);
    expect(warnings.items.properties.unknownKeys.maxItems).toBe(MAX_KEYS);
    expect(existsSync(path.join(jsonSchemaDirectory(), 'run-index-entry.schema.json'))).toBe(true);
  });
});
