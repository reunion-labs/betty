// Files on disk that a newer version may have written. With the same `schema_version`, the keys that this version does not
// know are ignored and noted for a warning; with a higher one, or when anything else is wrong as well, the file is refused:
// `unsupported-file-version` and `unknown-key`, with the code, exit code and message that these errors always had.
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { readBusinessRegistry } from './business.js';
import { readConfig } from './config.js';
import { fileSchemaDetails, fileSchemaHint } from './file-schema.js';
import { unknownKeysFoundIn } from './file-warnings.js';
import { readHookConfig } from './hooks-config.js';
import { manifestRelativePath, readManifest } from './manifest.js';
import { firstPluginFailure, loadPlugins, pluginsConfigPath } from './plugins.js';
import { readPoolConfig } from './pool-config.js';
import { readRegistry } from './registry.js';
import { launchConfigPath, readLaunchConfig } from './user-config.js';
import { makeTempDir, removeTemporaries, resetTestDistribution, rootPaths, useFakeCheckoutProvider } from './testing/index.js';

let root = '';

beforeEach(async () => {
  root = await makeTempDir('betty-file-schema-');
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(root, 'user-config'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await removeTemporaries();
});

const UPGRADE = 'upgrade with `betty update apply --json`';
const task = { id: 'deadbeef', slug: 'demo', workspace_name: null, created_at: '2026-09-12T00:00:00.000Z' };
const hook = { id: 'one', events: ['workspace.create.after'], script: 'run.sh', interpreter: '/bin/sh' };

const files = [
  {
    name: 'manifest.yaml', version: 3, message: 'Manifest schema validation failed.', repair: 'Fix context/manifest.yaml of the task',
    file: () => path.join(root, manifestRelativePath), read: () => readManifest(root),
    valid: { schema_version: 3, task, defaults: { freshness_window_seconds: 300 }, repos: {} },
    unknown: { task: { ...task, color: 'red' }, extra: { deep: [1] } }, unknownKeys: ['task.color', 'extra'], wrong: { defaults: {} }, plain: { task }
  },
  {
    name: 'repos.yaml', version: 1, optional: true, message: 'Repo registry schema validation failed.', repair: 'repo scan <dir> --write --json',
    file: () => rootPaths(root).registry, read: () => readRegistry(root),
    valid: { repos: {} },
    unknown: { repos: { api: { git_url: 'git@example.local:team/api.git', source_preference: 'local-first', read_only: false, mirror: 'x' } }, extra: null }, unknownKeys: ['repos.api.mirror', 'extra'],
    // The refinement of an entry, which is only looked at when its keys are right.
    wrong: { repos: { api: { source_preference: 'local-first', read_only: false, git_ulr: 'x' } } },
    plain: { repos: { api: { git_url: 'git@example.local:team/api.git', source_preference: 'local-first', read_only: false } } }
  },
  {
    name: 'businesses.yaml', version: 1, optional: true, message: 'Business registry schema validation failed.', repair: 'business add <business>',
    file: () => rootPaths(root).businesses, read: () => readBusinessRegistry(root),
    valid: { businesses: {} },
    unknown: { businesses: { web: { repos: { api: { checkout: { type: 'full', depth: 1 }, pinned: true } }, owner: 'x' } } },
    unknownKeys: ['businesses.web.repos.api.checkout.depth', 'businesses.web.repos.api.pinned', 'businesses.web.owner'],
    wrong: { businesses: { web: { repos: { api: { checkout: { type: 1 } } }, owner: 'x' } } },
    plain: { businesses: { web: { repos: { api: { checkout: { type: 'full' } } } } } }
  },
  {
    name: 'config.yaml', version: 2, message: 'Agent task config schema validation failed.', repair: 'init --repo-backend worktree --json',
    file: () => rootPaths(root).config, read: () => readConfig(root),
    valid: { schema_version: 2, workspace: { repo_backend: 'worktree' } },
    unknown: { workspace: { repo_backend: 'worktree', layout: 'flat' } }, unknownKeys: ['workspace.layout'], wrong: { workspace: { layout: 'flat' } }, plain: {}
  },
  {
    name: 'hooks.json', version: 1, message: 'Invalid lifecycle Hook configuration.', repair: 'hooks.json (details.issues says where).',
    file: () => path.join(root, 'hooks.json'), read: () => readHookConfig(root, 'global'),
    valid: { schema_version: 1, hooks: [] },
    unknown: { hooks: [{ ...hook, retries: 2 }], notes: 'x' }, unknownKeys: ['hooks.0.retries', 'notes'], wrong: { hooks: [{ ...hook, retries: 2, events: [] }] }, plain: { hooks: [hook] }
  },
  {
    name: 'plugins.yaml', version: 1, message: 'is not a valid plugins.yaml', repair: 'Fix or disable the plugin, then retry; `plugins list --json` shows every plugin.',
    file: () => pluginsConfigPath(root),
    read: async () => { const failure = firstPluginFailure(await loadPlugins({ root })); if (failure) throw failure; return true; },
    valid: { schema_version: 1, plugins: [] },
    unknown: { plugins: [{ module: 'x', enabled: false, order: 1 }] }, unknownKeys: ['plugins.0.order'], wrong: { plugins: [{ order: 1 }] }, plain: { plugins: [{ module: 'x', enabled: false }] }
  },
  {
    name: 'pool.yaml', version: 1, message: 'Pool config schema validation failed.', repair: 'Fix or delete',
    file: () => rootPaths(root).poolConfig, read: () => readPoolConfig(root),
    valid: { schema_version: 1, repos: {} },
    unknown: { repos: { api: { depth: 0, warm: true } } }, unknownKeys: ['repos.api.warm'], wrong: { repos: { api: { depth: 1, warm: true } } }, plain: { repos: { api: { depth: 0 } } }
  },
  {
    name: 'launch.yaml', version: 2, message: 'Launch config schema validation failed.', repair: 'Fix the launch.yaml fields or remove the file to use defaults.',
    file: () => launchConfigPath(), read: () => readLaunchConfig(),
    valid: { schema_version: 2 },
    unknown: { terminal: { mode: 'tab', theme: 'dark' }, remote_targets: { dev: { ssh_host: 'dev', task_root: '/srv/tasks', port: 22 } } },
    unknownKeys: ['terminal.theme', 'remote_targets.dev.port'],
    wrong: { terminal: { theme: 'dark' }, remote_targets: { dev: { ssh_host: 'dev', port: 22 } } },
    plain: { terminal: { mode: 'tab' }, remote_targets: { dev: { ssh_host: 'dev', task_root: '/srv/tasks' } } }
  }
];

type StrictFile = (typeof files)[number];

async function write({ file }: StrictFile, content: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(file()), { recursive: true });
  await fs.writeFile(file(), file().endsWith('.json') ? JSON.stringify(content) : YAML.stringify(content));
}

const failure = async ({ read }: StrictFile) => read().then(() => { throw new Error('Expected a rejection'); }, (error) => error);

const noted = (entry: StrictFile) => unknownKeysFoundIn(() => entry.read());

describe.each(files)('$name', (entry) => {
  const { message, repair, read, file, valid, unknown, unknownKeys, wrong, plain } = entry;

  it('is read when it is valid, and nothing is noted', async () => {
    await write(entry, valid);
    await expect(read()).resolves.toBeDefined();
    expect(await noted(entry)).toEqual([]);
  });

  it('is read as if the keys that are not known were not there, and each is noted by its full path', async () => {
    if (entry.name === 'hooks.json') await fs.writeFile(path.join(root, 'run.sh'), 'true\n');
    await write(entry, { ...valid, ...plain });
    // The digest of Hook files covers their bytes.
    const parts = async () => { const { digest: _digest, files: _files, ...rest } = await read() as Record<string, unknown>; return rest; };
    const without = await parts();
    expect(await noted(entry)).toEqual([]);
    await write(entry, { ...valid, ...unknown });
    expect(await parts()).toEqual(without);
    const found = await noted(entry);
    expect(found).toEqual([{ filePath: file(), unknownKeys: expect.arrayContaining(unknownKeys) }]);
    expect(found[0]!.unknownKeys).toHaveLength(unknownKeys.length);
  });

  it('is refused as a whole when anything else is wrong, with the keys that are not known', async () => {
    await write(entry, { ...valid, ...wrong });
    const error = await failure(entry);
    expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3, message: expect.stringContaining(message) });
    const issues = error.details.issues ?? [];
    if (entry.name !== 'manifest.yaml') {
      expect(error.details).toMatchObject({ subcode: 'unknown-key', retryable: false });
      for (const text of [repair, 'no error by themselves', 'misspelled', 'newer version of Betty', UPGRADE]) expect(error.hint).toContain(text);
      if (entry.name !== 'plugins.yaml') expect(issues.map((issue: { message: string }) => issue.message).join()).toContain('Unrecognized key(s)');
    }
    expect(error.details).not.toHaveProperty('fileVersion');
    expect((await unknownKeysFoundIn(() => read().catch(() => undefined)))).toEqual([]);
  });
});

describe.each(files)('$name and its schema_version', (entry) => {
  const { message, repair, file, valid, unknown, version } = entry;

  it('says that a newer version wrote a file with a higher schema_version, whatever else is unknown in it', async () => {
    await write(entry, { ...valid, ...unknown, schema_version: version + 1 });
    const error = await failure(entry);
    expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3, message: expect.stringContaining(message) });
    expect(error.details).toMatchObject({ subcode: 'unsupported-file-version', retryable: false, fileVersion: version + 1, supportedVersion: version });
    expect(error.details).not.toHaveProperty('unknownKeys');
    expect(error.hint).toBe(`A newer version of Betty wrote ${file()}: its schema_version is ${version + 1}, and this version reads up to ${version}. Leave the file as it is, ${UPGRADE}, then run the command again.`);
  });

  it('adds no subcode for another wrong schema_version', async () => {
    for (const wrong of [0, String(version + 1), version + 0.5]) {
      await write(entry, { ...valid, schema_version: wrong });
      const error = await failure(entry);
      expect(error).toMatchObject({ code: 'CONFIG_ERROR', message: expect.stringContaining(message) });
      expect(error.details).not.toHaveProperty('subcode');
      expect(error.details).not.toHaveProperty('retryable');
      expect(error.hint).toContain(repair);
      expect(error.hint).not.toContain('update apply');
    }
  });
});

describe.each(files.filter((entry) => entry.optional))('$name, which needs no schema_version', (entry) => {
  it('may have it, and what is read does not show it', async () => {
    await write(entry, entry.valid);
    const without = await entry.read();
    await write(entry, { schema_version: 1, ...entry.valid });
    expect(await entry.read()).toEqual(without);
    expect(await noted(entry)).toEqual([]);
  });
});

describe('launch.yaml with schema_version 1 and keys of version 2', () => {
  const remote = { remote_targets: { dev: { ssh_host: 'dev', task_root: '/srv/tasks' } }, remote_apps: { client: { kind: 'argv-v1', executable: 'client', platforms: ['linux'], open_args: [] } } };
  const launch = files.find((entry) => entry.name === 'launch.yaml')!;

  it.each([[['remote_targets']], [['remote_apps']], [['remote_targets', 'remote_apps']]] as Array<[Array<keyof typeof remote>]>)('says to raise the version for %j, which then reads', async (keys) => {
    const content = { schema_version: 1, terminal: { mode: 'tab' }, ...Object.fromEntries(keys.map((key) => [key, remote[key]])) };
    await write(launch, content);
    const error = await failure(launch);
    expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3, message: 'Launch config schema validation failed.', details: { subcode: 'unknown-key', retryable: false, unknownKeys: keys } });
    expect(error.hint).toBe(`Only schema_version 2 has ${keys.join(' and ')}. Change schema_version from 1 to 2 in ${launchConfigPath()}; the other fields keep their meaning.`);
    await write(launch, { ...content, schema_version: 2 });
    await expect(launch.read()).resolves.toBeDefined();
  });

  it('keeps the general hint when another key is unknown too', async () => {
    await write(launch, { schema_version: 1, ...remote, remote_target: {} });
    const error = await failure(launch);
    expect(error.details).toMatchObject({ subcode: 'unknown-key', unknownKeys: expect.arrayContaining(['remote_targets', 'remote_apps', 'remote_target']) });
    expect(error.hint).toContain('This version knows remote_targets and remote_apps, but in an entry of another kind: ');
  });

  it('ignores a key that version 2 does not know either', async () => {
    await write(launch, { schema_version: 1, theme: 'x' });
    expect(await noted(launch)).toEqual([{ filePath: launchConfigPath(), unknownKeys: ['theme'] }]);
  });
});

it('gives the error of Hook JSON that does not parse a hint', async () => {
  await fs.writeFile(path.join(root, 'hooks.json'), '{');
  await expect(readHookConfig(root, 'global')).rejects.toMatchObject({
    code: 'CONFIG_ERROR', exitCode: 3, message: 'Invalid lifecycle Hook JSON.', hint: `Fix ${path.join(root, 'hooks.json')} (details.error says where).`,
    details: { configPath: path.join(root, 'hooks.json'), error: expect.any(String) }
  });
});

describe('a value with several allowed forms', () => {
  const unrecognized = (keys: string[]) => ({ code: 'unrecognized_keys', keys, path: ['hooks', 0], message: '' });
  const union = (...forms: unknown[][]) => [{ code: 'invalid_union', path: ['hooks', 0], message: '', unionErrors: forms.map((issues) => ({ issues })) }];

  it('has only the unknown keys that no form knows', () => {
    const value = { schema_version: 1 };
    // `script` belongs to the first form, `prompt_file` to the second.
    expect(fileSchemaDetails(value, union([unrecognized(['prompt_file', 'url'])], [unrecognized(['script', 'url'])]) as never, 1)).toEqual({
      subcode: 'unknown-key', retryable: false, unknownKeys: ['hooks.0.url']
    });
    expect(fileSchemaDetails(value, union([unrecognized(['prompt_file'])], [unrecognized(['script'])]) as never, 1)).toEqual({});
  });

  it('names the unknown key of a Hook of a kind this version does not know', async () => {
    await fs.writeFile(path.join(root, 'hooks.json'), JSON.stringify({ schema_version: 1, hooks: [{ id: 'one', type: 'http', events: ['workspace.create.after'], url: 'http://localhost' }] }));
    await expect(readHookConfig(root, 'global')).rejects.toMatchObject({ details: { subcode: 'unknown-key', unknownKeys: ['hooks.0.url'] } });
  });

  const prompt = { id: 'one', events: ['workspace.create.after'], type: 'prompt', prompt_file: 'p.md', runner: 'r' };
  const app = { executable: 'client', platforms: ['linux'] };
  it.each([
    ['a Hook that runs a script', 'hooks.json', { schema_version: 1, hooks: [{ ...hook, prompt_file: 'p.md' }] }, ['hooks.0.prompt_file']],
    ['a Hook with a prompt', 'hooks.json', { schema_version: 1, hooks: [{ ...prompt, interpreter: '/bin/sh', colour: 1 }] }, ['hooks.0.interpreter']],
    ['a remote app', 'launch.yaml', { schema_version: 2, remote_apps: { one: { ...app, kind: 'argv-v1', open_args: [], driver_options: {} } } }, ['remote_apps.one.driver_options']],
    ['a checkout', 'businesses.yaml', { businesses: { web: { repos: { api: { checkout: { type: 'full', selectors: ['a'] } } } } } }, ['businesses.web.repos.api.checkout.selectors']]
  ])('still refuses a key that only another form knows: %s', async (_what, name, content, misplaced) => {
    useFakeCheckoutProvider();
    try {
      const entry = files.find((one) => one.name === name)!;
      await write(entry, content);
      const error = await failure(entry);
      expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3, details: { subcode: 'unknown-key', unknownKeys: expect.arrayContaining(misplaced) } });
      expect(error.hint).toContain(`This version knows ${misplaced[0]}, but in an entry of another kind: change the kind of the entry, or take the key out.`);
      expect(error.hint).not.toContain('newer version');
    } finally {
      resetTestDistribution();
    }
  });
});

describe('content that is no mapping', () => {
  it.each([null, undefined, 'text', 7, []])('%j has no version and no unknown keys', (value) => {
    const details = fileSchemaDetails(value, [{ code: 'invalid_type', path: [], message: '' }], 1);
    expect(details).toEqual({});
    expect(fileSchemaHint(details, '/file', 'Fix it.')).toBe('Fix it.');
  });
});
