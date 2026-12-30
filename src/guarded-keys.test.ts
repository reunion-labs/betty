// Keys that turn something off, let a Hook refuse an operation, or limit what a program does. When one of them is
// misspelled, the command stops before anything happens: each case looks at what must not have happened, not only at the
// error, and shows with the right key that it is what the file asks for.
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { z } from 'zod';
import { guardKeys, misspelledKey } from './guarded-keys.js';
import { runCli } from './index.js';
import { pluginsConfigPath } from './plugins.js';
import { git } from './shell.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeSourceRepo, makeTempDir, rootPaths } from './testing/index.js';
import { launchConfigPath } from './user-config.js';

let base = '';
let root = '';
let config = '';
let ran = '';

beforeEach(async () => {
  base = await makeTempDir('betty-guarded-keys-');
  [root, config, ran] = ['root', 'config', 'ran'].map((name) => path.join(base, name)) as [string, string, string];
  await fs.mkdir(config);
  vi.stubEnv('BETTY_CONFIG_HOME', config);
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await ok('init');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function cli(...args: string[]): Promise<any> {
  const output: string[] = [];
  await runCli(['node', 'betty', '--no-auto-update', '--root', root, ...args, '--json'], { stdout: (text) => output.push(text), stderr: (text) => output.push(text), setExitCode: () => undefined });
  return JSON.parse(output.join(''));
}
async function ok(...args: string[]): Promise<any> {
  const envelope = await cli(...args);
  expect(envelope.error).toBeUndefined();
  return envelope;
}

/** What the program under test left when it ran, and nothing is left for the next time. */
async function whatRan(): Promise<string | null> {
  const text = await fs.readFile(ran, 'utf8').catch(() => null);
  await fs.rm(ran, { force: true });
  return text;
}

function expectRefused(envelope: any, unknownKey: string, hint: string): void {
  expect(envelope).toMatchObject({ ok: false, error: { code: 'CONFIG_ERROR', details: { subcode: 'unknown-key', retryable: false, unknownKeys: [unknownKey] } } });
  expect(envelope.error.hint).toContain(`${unknownKey} ${hint}`);
  expect(envelope.error.hint).toContain('Such a key is not ignored like other unknown ones');
  expect(envelope.error.hint).not.toContain('no error by themselves');
  expect(envelope).not.toHaveProperty('warnings');
}
const misspelled = (key: string) => `looks like a misspelled ${key}: write ${key} instead.`;
const opposite = (key: string) => `says the opposite of ${key}, the key that this version knows: write ${key} instead, with the opposite value.`;

const without = (value: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

/** A Hook that writes its arguments to a file, and fails when it is asked to. */
const hook = (event: string, more: Record<string, unknown> = {}) => ({ id: 'one', enabled: true, events: [event], script: 'run.sh', interpreter: '/bin/sh', args: ['arguments:'], ...more });
async function writeHooks(file: string, content: Record<string, unknown>, exit = 0): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(path.join(path.dirname(file), 'run.sh'), `echo "ran $*" >> '${ran}'\nexit ${exit}\n`);
  await fs.writeFile(file, JSON.stringify({ schema_version: 1, ...content }));
}

describe('hooks of a repo in repos.yaml', () => {
  it('does not run the Hooks of a repository that somebody meant to turn off', async () => {
    const source = await makeSourceRepo(path.join(base, 'sources'), 'one');
    await fs.mkdir(path.join(source, '.betty'));
    await fs.writeFile(path.join(source, 'run.sh'), `echo "ran" >> '${ran}'\n`);
    await fs.writeFile(path.join(source, '.betty/hooks.json'), JSON.stringify({ schema_version: 1, hooks: [without(hook('workspace.create.after'), 'args')] }));
    git(['add', '.'], source);
    git(['commit', '-m', 'Hooks'], source);
    await ok('repo', 'add', 'one', '--local-path', source);
    await ok('start', 'usual', '--repo', 'one');
    expect(await whatRan()).toBe('ran\n');

    const file = rootPaths(root).registry;
    const entry = YAML.parse(await fs.readFile(file, 'utf8')).repos.one;
    const write = (keys: Record<string, unknown>) => fs.writeFile(file, YAML.stringify({ repos: { one: { ...entry, ...keys } } }));
    await write({ hook: false });
    const refused = await cli('start', 'careful', '--repo', 'one');
    expect(await whatRan()).toBeNull();
    expect((await fs.readdir(path.join(root, 'tasks'))).filter((name) => name.includes('careful'))).toEqual([]);
    expectRefused(refused, 'repos.one.hook', misspelled('hooks'));
    expect(refused.error.message).toBe('Repo registry schema validation failed.');

    await write({ hook: false, hooks: false });
    const started = await ok('start', 'careful', '--repo', 'one');
    expect(await whatRan()).toBeNull();
    expect(started.warnings).toMatchObject([{ filePath: file, unknownKeys: ['repos.one.hook'] }]);

    // `repo add` takes out the setting. What stood next to it would be the misspelled one then, and make the file unusable.
    await write({ hook: false, hooks: false, owner: 'me' });
    await ok('repo', 'add', 'one', '--local-path', source);
    expect(YAML.parse(await fs.readFile(file, 'utf8')).repos.one).toEqual({ ...entry, owner: 'me' });
    expect((await ok('repo', 'ls')).warnings).toMatchObject([{ unknownKeys: ['repos.one.owner'] }]);
  }, externalTimeout(120_000));
});

describe('enabled of a plugin in plugins.yaml', () => {
  it.each([
    ['enable', false, misspelled('enabled')],
    ['disabled', true, opposite('enabled')],
    ['disable', true, opposite('enabled')]
  ])('does not load a plugin with %s: %s', async (key, value, hint) => {
    const module = path.join(base, `plugin-${key}.mjs`);
    await fs.writeFile(module, `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(ran)}, 'loaded');\nexport default { apiVersion: 1, name: 'one', version: '1.0.0' };\n`);
    const write = (keys: Record<string, unknown>) => fs.writeFile(pluginsConfigPath(root), YAML.stringify({ schema_version: 1, plugins: [{ module, ...keys }] }));
    await write({ [key]: value });
    const refused = await cli('repo', 'ls');
    expect(await whatRan()).toBeNull();
    expectRefused(refused, `plugins.0.${key}`, hint);
    expect(refused.error).toMatchObject({ message: expect.stringContaining('is not a valid plugins.yaml'), details: { reason: 'invalid-config' } });
    expect(Object.keys(refused.error.details).sort()).toEqual(['module', 'plugin', 'reason', 'retryable', 'subcode', 'unknownKeys']);

    await write({ [key]: value, enabled: false });
    expect((await ok('repo', 'ls')).warnings).toMatchObject([{ unknownKeys: [`plugins.0.${key}`] }]);
    expect(await whatRan()).toBeNull();
    await write({ order: 1 });
    expect((await ok('repo', 'ls')).warnings).toMatchObject([{ unknownKeys: ['plugins.0.order'] }]);
    expect(await whatRan()).toBe('loaded');
  });
});

describe('the keys of a Hook file', () => {
  const GUARD = 'workspace.destroy.before';
  const files: Array<[string, () => string]> = [['hooks.json', () => path.join(config, 'hooks.json')], ['hooks.d/acme.json', () => path.join(config, 'hooks.d/acme.json')]];
  const cases: Array<[string, Record<string, unknown>, string, string]> = [
    ['hook for hooks', { hook: [hook(GUARD)] }, 'hook', misspelled('hooks')],
    ['enable for enabled', { hooks: [{ ...without(hook(GUARD), 'enabled'), enable: true }] }, 'hooks.0.enable', misspelled('enabled')],
    ['disabled for enabled', { hooks: [{ ...without(hook(GUARD), 'enabled'), disabled: false }] }, 'hooks.0.disabled', opposite('enabled')]
  ];

  it.each(files.flatMap(([name, file]) => cases.map(([what, ...rest]) => [name, what, file, ...rest] as const)))('%s: with %s, a Hook that guards the end of a task still stops it', async (_name, _what, file, content, key, hint) => {
    const { taskRoot } = (await ok('start', 'demo')).data;
    await writeHooks(file(), content, 1);
    const refused = await cli('end', path.basename(taskRoot), '--execute');
    expect(existsSync(path.join(taskRoot, 'context/manifest.yaml'))).toBe(true);
    expect(await fs.readdir(path.join(root, 'tasks'))).toContain(path.basename(taskRoot));
    expectRefused(refused, key, hint);
    expect(refused.error.message).toContain('Invalid lifecycle Hook configuration.');

    await writeHooks(file(), { hooks: [{ ...hook(GUARD), enable: false }], hook: [] }, 1);
    const stopped = await cli('end', path.basename(taskRoot), '--execute');
    expect(await whatRan()).toBe('ran arguments:\n');
    expect(existsSync(taskRoot)).toBe(true);
    expect(stopped).toMatchObject({ ok: false, error: { code: 'BLOCKING_STATE' }, warnings: [{ filePath: file(), unknownKeys: ['hooks.0.enable', 'hook'] }] });
  }, externalTimeout(60_000));

  it('does not run a script without the arguments that limit it', async () => {
    const file = path.join(config, 'hooks.json');
    const created = without(hook('workspace.create.after'), 'args');
    await writeHooks(file, { hooks: [{ ...created, arg: ['--dry-run'] }] });
    const refused = await cli('start', 'demo');
    expect(await whatRan()).toBeNull();
    expect(await fs.readdir(path.join(root, 'tasks'))).toEqual([]);
    expectRefused(refused, 'hooks.0.arg', misspelled('args'));

    await writeHooks(file, { hooks: [{ ...created, args: ['--dry-run'], argv: [] }] });
    expect((await ok('start', 'demo')).warnings).toMatchObject([{ unknownKeys: ['hooks.0.argv'] }]);
    expect(await whatRan()).toBe('ran --dry-run\n');
    // A script that has none, and a key that looks like nothing.
    await writeHooks(file, { hooks: [{ ...created, retries: 2 }], webhooks: [] });
    expect((await ok('start', 'other')).warnings).toMatchObject([{ unknownKeys: ['hooks.0.retries', 'webhooks'] }]);
    expect(await whatRan()).toBe('ran \n');
  }, externalTimeout(60_000));

  it('only warns of a key like args in a Hook with a prompt, which has no arguments', async () => {
    const { taskRoot } = (await ok('start', 'demo')).data;
    await fs.writeFile(path.join(config, 'ask.md'), 'Ask.\n');
    await fs.writeFile(path.join(config, 'hooks.json'), JSON.stringify({ schema_version: 1, hooks: [{ id: 'one', enabled: true, events: [GUARD], type: 'prompt', executor: 'caller', prompt_file: 'ask.md', arg: [] }] }));
    expect(await cli('end', path.basename(taskRoot), '--execute')).toMatchObject({ error: { code: 'HOOK_CONFIRMATION_REQUIRED' }, warnings: [{ unknownKeys: ['hooks.0.arg'] }] });
  });

  it('says so next to another mistake as well, once, and names what another kind of Hook has', async () => {
    const file = path.join(config, 'hooks.json');
    await writeHooks(file, { hooks: [{ ...without(hook(GUARD), 'enabled'), events: [], enable: true }] });
    const { error } = await cli('hooks', 'inspect');
    expect(error.details).toMatchObject({ subcode: 'unknown-key', unknownKeys: ['hooks.0.enable'] });
    expect(error.hint).toBe(`Fix ${file} (details.issues says where). hooks.0.enable ${misspelled('enabled')} Such a key is not ignored like other unknown ones, because the default of the right key would take effect.`);
    await writeHooks(file, { hooks: [{ ...hook(GUARD), prompt_file: 'ask.md' }], hook: [] });
    expect((await cli('hooks', 'inspect')).error.hint).not.toContain('misspelled');
    await writeHooks(file, { hooks: [{ ...without(hook(GUARD), 'args'), prompt_file: 'ask.md', Args: [] }] });
    const both = (await cli('hooks', 'inspect')).error.hint;
    expect(both).toContain('This version knows hooks.0.prompt_file, but in an entry of another kind');
    expect(both).toContain(`hooks.0.Args ${misspelled('args')}`);
  });
});

describe('args of an agent in launch.yaml', () => {
  it('does not start an agent without the arguments that limit it', async () => {
    await ok('start', 'demo');
    const write = (keys: Record<string, unknown>) => fs.writeFile(launchConfigPath(), YAML.stringify({
      schema_version: 1, custom_terminals: { term: { executable: '/bin/sh', window_args: ['{{cwd}}', '{{command}}'] } }, custom_agents: { careful: { executable: '/bin/sh', ...keys } }
    }));
    const open = ['open', 'demo', '--terminal', 'term', '--mode', 'window', '--agent', 'careful', '--dry-run'];
    await write({ arg: ['--permission-mode', 'plan'] });
    const refused = await cli(...open);
    expect(refused).not.toHaveProperty('data');
    expectRefused(refused, 'custom_agents.careful.arg', misspelled('args'));
    expect(refused.error.message).toBe('Launch config schema validation failed.');

    await write({ args: ['--permission-mode', 'plan'], arg: [] });
    const opened = await ok(...open);
    expect(opened.data.invocation.args.slice(-2)).toEqual(['--permission-mode', 'plan']);
    expect(opened.warnings).toMatchObject([{ unknownKeys: ['custom_agents.careful.arg'] }]);
    await write({ theme: 'dark' });
    expect((await ok(...open)).warnings).toMatchObject([{ unknownKeys: ['custom_agents.careful.theme'] }]);
  });
});

describe('what looks like a guarded key', () => {
  const schema = guardKeys(z.object({}), [{ path: ['a', '*'], key: 'hooks' }, { path: ['a', '*'], key: 'enabled' }, { path: ['a', '*'], key: 'args' }]);
  const meant = (key: string, object: Record<string, unknown> = {}, at: Array<string | number> = ['a', 0]) => misspelledKey(schema, { path: at, key }, { ...object, [key]: 1 })?.meant ?? null;

  it.each([
    ['hooks', ['hook', 'Hooks', 'HOOKS', 'h-ooks', '_hooks', 'hooks_', 'hoks', 'ooks', 'hookss', 'hoooks', 'xhooks', 'books', 'hookz', 'hokos', 'ohoks', 'hoosk', 'Hook_']],
    ['enabled', ['enable', 'Enabled', 'ENABLE', 'en_abled', 'enabeld', 'nabled', 'enabledd', 'enebled', 'disable', 'disabled', 'Disabled', 'dis-abled']],
    ['args', ['arg', 'ARGS', 'argv', 'rags', 'agrs', 'ags', 'argss', 'arg_s']]
  ])('%s: one letter more, less or different, two the other way round, or written in another way', (key, slips) => {
    expect(slips.map((slip) => [slip, meant(slip)])).toEqual(slips.map((slip) => [slip, key]));
  });

  it('is nothing further away, in another place, or in an object with the right key', () => {
    for (const key of ['hooked', 'ho', 'webhooks', 'hook_dir', 'kooh', 'able', 'enabel', 'disables', 'label', 'arguments', 'env', 'tags', 'ar', 'timeout_ms', '', '_']) expect([key, meant(key)]).toEqual([key, null]);
    for (const at of [[], ['a'], ['b', 0], ['a', 0, 'x']]) expect(meant('hook', {}, at)).toBeNull();
    expect(meant('hook', { hooks: undefined })).toBeNull();
    expect(meant('hook', { args: [] })).toBe('hooks');
    expect(misspelledKey(z.object({}), { path: ['a', 0], key: 'hook' }, { hook: 1 })).toBeNull();
  });
});
