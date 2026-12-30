// Keys that this version does not know, in the files that the CLI writes again: every command that writes one keeps them
// in their places with their values, and writes the rest as it does without them.
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { z } from 'zod';
import { addBusinessRepo, readBusinessRegistry } from './business.js';
import { runCli } from './index.js';
import { manifestRelativePath, preparePersonalPromptSnapshot, readManifest, returnRepoEntry, writeManifest } from './manifest.js';
import { git } from './shell.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeSourceRepo, makeTempDir, resetTestDistribution, rootPaths, useFakeCheckoutProvider } from './testing/index.js';
import { withFileKeys } from './unknown-keys.js';

let base = '';
let root = '';
let sources = '';

beforeEach(async () => {
  base = await makeTempDir('betty-unknown-keys-');
  root = path.join(base, 'root');
  sources = path.join(base, 'sources');
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  for (const name of ['one', 'two', 'three']) await makeSourceRepo(sources, name);
  await cli('init', '--repo-dir', sources, '--repo', 'one', '--repo', 'two');
});

afterEach(() => {
  resetTestDistribution();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Runs a command that has to work, and gives its envelope. */
async function cli(...args: string[]): Promise<any> {
  const [stdout, stderr]: string[][] = [[], []];
  let code = 0;
  await runCli(['node', 'betty', '--root', root, ...args, '--json'], { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text), setExitCode: (value) => { code = value; } });
  expect({ args, code, stderr }).toEqual({ args, code: 0, stderr: [] });
  return JSON.parse(stdout.join(''));
}

const plain = (value: unknown) => YAML.stringify(value, { lineWidth: 0 });

const END = '<the end>';

/** The text of a file with these lines put behind the first line that starts like each key, or at its end. */
function withLines(text: string, { [END]: last, ...added }: Record<string, string>): string {
  const lines = `${text}${last === undefined ? '' : `${last}\n`}`.split('\n');
  for (const [behind, put] of Object.entries(added)) {
    const index = lines.findIndex((line) => line.startsWith(behind));
    expect(index, `${behind} in ${text}`).toBeGreaterThanOrEqual(0);
    lines.splice(index + 1, 0, ...put.split('\n'));
  }
  return lines.join('\n');
}

describe('a root file that is written again', () => {
  // `known` is what the file is before, as this CLI writes it; `behind` puts the unknown keys into that and into what the
  // command writes without them.
  async function check(file: string, behind: Record<string, string>, args: string[], unknownKeys: string[]): Promise<void> {
    const before = await fs.readFile(file, 'utf8');
    await cli(...args);
    const without = await fs.readFile(file, 'utf8');
    expect(without).not.toBe(before);
    await fs.writeFile(file, withLines(before, behind));
    const { warnings } = await cli(...args);
    expect(await fs.readFile(file, 'utf8')).toBe(withLines(without, behind));
    expect(warnings).toMatchObject([{ filePath: file, unknownKeys }]);
  }

  it.each([
    ['repo add', ['repo', 'add', 'three', '--git-url', 'https://git.example.local/three.git']],
    ['repo add of a repo that is there', ['repo', 'add', 'one', '--git-url', 'https://git.example.local/other.git', '--base-ref', 'main']],
    ['repo scan --write', ['repo', 'scan', '<sources>', '--write']],
    ['init --repo-dir', ['init', '--repo-dir', '<sources>', '--repo', 'three']]
  ])('keeps them in repos.yaml: %s', async (_name, args) => {
    await check(rootPaths(root).registry, { [END]: 'x_top: 12345678901234567890', '  one:': '    x_first: true', '    base_ref: main': '    x_entry:\n      deep:\n        - 1\n        - a: null' },
      args.map((arg) => arg.replace('<sources>', sources)), ['repos.one.x_first', 'repos.one.x_entry', 'x_top']);
  }, externalTimeout(60_000));

  it('keeps them, and the settings that a scan replaces go as before, with repo scan --write --replace', async () => {
    const file = rootPaths(root).registry;
    await cli('repo', 'add', 'one', '--local-path', path.join(sources, 'one'), '--base-ref', 'other', '--read-only');
    await check(file, { '  one:': '    x_first: 1' }, ['repo', 'scan', sources, '--write', '--replace'], ['repos.one.x_first']);
    expect((YAML.parse(await fs.readFile(file, 'utf8'))).repos.one).toMatchObject({ x_first: 1, read_only: false, base_ref: 'main' });
  });

  it('never writes a schema_version into repos.yaml and businesses.yaml, and keeps one that is there', async () => {
    await cli('business', 'add', 'web', '--repo', 'one', '--checkout', 'full');
    for (const [file, ...args] of [[rootPaths(root).registry, 'repo', 'add', 'four', '--git-url', 'https://git.example.local/four.git'], [rootPaths(root).businesses, 'business', 'add', 'web', '--repo', 'two', '--checkout', 'full']]) {
      const before = await fs.readFile(file!, 'utf8');
      expect(before).not.toContain('schema_version');
      await cli(...args);
      const without = await fs.readFile(file!, 'utf8');
      expect(without).not.toContain('schema_version');
      await fs.writeFile(file!, `schema_version: 1\n${before}`);
      expect(await cli(...args)).not.toHaveProperty('warnings');
      expect(await fs.readFile(file!, 'utf8')).toBe(`schema_version: 1\n${without}`);
    }
  });

  it.each([
    ['another repo', 'two', ['businesses.web.x_business', 'businesses.web.repos.one.checkout.x_checkout', 'businesses.web.repos.one.x_repo']],
    ['the same repo', 'one', ['businesses.web.x_business', 'businesses.web.repos.one.checkout.x_checkout', 'businesses.web.repos.one.x_repo']]
  ])('keeps them in businesses.yaml: business add of %s', async (_name, repo, keys) => {
    const file = rootPaths(root).businesses;
    await cli('business', 'add', 'web', '--repo', 'one', '--checkout', 'full');
    const before = await fs.readFile(file, 'utf8');
    const behind = { '  web:': '    x_business: a', '          type: full': '          x_checkout: 1.5\n        x_repo: []' };
    await fs.writeFile(file, withLines(before, behind));
    const { warnings } = await cli('business', 'add', 'web', '--repo', repo, '--checkout', 'full');
    expect(await fs.readFile(file, 'utf8')).toBe(withLines(plain(await readBusinessRegistry(root)), behind));
    expect(warnings).toMatchObject([{ filePath: file, unknownKeys: expect.arrayContaining(keys) }]);
  });

  it.each([
    ['config set repo-backend', ['config', 'set', 'repo-backend', 'dangerously-cursor-source']],
    ['config set checkout-workers', ['config', 'set', 'checkout-workers', '4']],
    ['init --repo-backend', ['init', '--repo-backend', 'dangerously-cursor-source']]
  ])('keeps them in config.yaml: %s', async (_name, args) => {
    await check(rootPaths(root).config, { 'schema_version: 2': 'x_top: a', '  repo_backend:': '  x_layout: flat' }, args, ['workspace.x_layout', 'x_top']);
  });

  it('keeps them when a setting goes, and behind what is still in front of them', async () => {
    const file = rootPaths(root).config;
    await cli('config', 'set', 'checkout-workers', '4');
    await fs.writeFile(file, withLines(await fs.readFile(file, 'utf8'), { '  checkout_workers: 4': '  x_after: 1' }));
    await cli('config', 'set', 'checkout-workers', 'auto');
    expect(await fs.readFile(file, 'utf8')).toBe('schema_version: 2\nworkspace:\n  repo_backend: worktree\n  x_after: 1\n');
  });

  it('keeps them in pool.yaml: pool set', async () => {
    await cli('pool', 'set', 'one', '--depth', '0');
    await check(rootPaths(root).poolConfig, { 'schema_version: 1': 'x_top: a', '    depth:': '    x_warm: true' }, ['pool', 'set', 'one', '--max-drift', '5'], ['repos.one.x_warm', 'x_top']);
  });

  it('are gone with a config that init replaces because it cannot be used', async () => {
    const file = rootPaths(root).config;
    await fs.writeFile(file, 'schema_version: 2\nx_top: a\n');
    await cli('init', '--repo-backend', 'worktree');
    expect(await fs.readFile(file, 'utf8')).toBe('schema_version: 2\nworkspace:\n  repo_backend: worktree\n');
  });
});

describe('a file that a newer version writes between the reading and the writing of a command', () => {
  const newer = (text: string, version: number) => `schema_version: ${version}\n${text.replace(/^schema_version: .*\n/, '')}x_new: 1\n`;
  const refusal = (file: string, message: string, version: number) => ({ code: 'CONFIG_ERROR', message, hint: expect.stringContaining('Leave the file as it is, upgrade'), details: { filePath: file, issues: expect.any(Array), subcode: 'unsupported-file-version', retryable: false, fileVersion: version, supportedVersion: version - 1 } });

  it.each([
    ['repos.yaml', () => rootPaths(root).registry, 2, 'Repo registry schema validation failed.', ['repo', 'add', 'three', '--git-url', 'https://git.example.local/three.git']],
    ['businesses.yaml', () => rootPaths(root).businesses, 2, 'Business registry schema validation failed.', ['business', 'add', 'web', '--repo', 'two', '--checkout', 'full']],
    ['config.yaml', () => rootPaths(root).config, 3, 'Agent task config schema validation failed.', ['config', 'set', 'checkout-workers', '4']],
    ['pool.yaml', () => rootPaths(root).poolConfig, 2, 'Pool config schema validation failed.', ['pool', 'set', 'one', '--max-drift', '5']]
  ])('is refused as when it is read, and stays as it is: %s', async (_name, at, version, message, args) => {
    await cli('business', 'add', 'web', '--repo', 'one', '--checkout', 'full');
    await cli('pool', 'set', 'one', '--depth', '0');
    const file = at();
    const text = newer(await fs.readFile(file, 'utf8'), version);
    const read = fs.readFile;
    let times = 0;
    vi.spyOn(fs, 'readFile').mockImplementation((async (...given: Parameters<typeof read>) => {
      const content = await read(...given);
      if (given[0] === file && (times += 1) === 1) await fs.writeFile(file, text);
      return content;
    }) as typeof read);
    const errors: string[] = [];
    await runCli(['node', 'betty', '--root', root, ...args, '--json'], { stdout: () => undefined, stderr: (line) => errors.push(line), setExitCode: () => undefined });
    vi.restoreAllMocks();
    expect(await fs.readFile(file, 'utf8')).toBe(text);
    // Read once by the command, and once more to write it.
    expect(times).toBe(2);
    expect(JSON.parse(errors.join('')).error).toEqual(refusal(file, message, version));
  });

  it('is refused also when it is a manifest whose repos a returning entry cannot be put into', async () => {
    const { taskRoot } = (await cli('start', 'demo', '--repo', 'one')).data;
    const file = path.join(taskRoot, manifestRelativePath);
    const manifest = await readManifest(taskRoot);
    returnRepoEntry(manifest, 'one', 'x_repo: 1\n');
    const text = 'schema_version: 4\nrepos: none\n';
    await fs.writeFile(file, text);
    await expect(writeManifest(taskRoot, manifest)).rejects.toMatchObject(refusal(file, 'Manifest schema validation failed.', 4));
    expect(await fs.readFile(file, 'utf8')).toBe(text);
    // One that is no YAML has nothing to say, as before.
    await fs.writeFile(file, 'schema_version: [\n');
    await writeManifest(taskRoot, manifest);
    expect((await readManifest(taskRoot)).repos).toHaveProperty('one');
  });
});

describe('a manifest that is written again', () => {
  const manifestFile = (taskRoot: string) => path.join(taskRoot, manifestRelativePath);

  /** The keys that a newer version could have put into a manifest, for the task itself and for each of these repos. */
  function withKeys(text: string, repos: string[]): string {
    let [repo, inRepos]: [string | null, boolean] = [null, false];
    const lines = text.split('\n').flatMap((line) => {
      if (line === 'repos:') inRepos = true;
      if (inRepos && /^ {2}\S+:$/.test(line)) repo = line.trim().slice(0, -1);
      const put = !repo || !repos.includes(repo) ? undefined : { '    cache:': `    x_repo: ${repo}`, '      preference:': '      x_source:\n        - a: 1\n        - b', '      last_status:': '      x_fetch: null' };
      const top = { 'schema_version:': 'x_top:\n  deep:\n    deeper: true', '  slug:': '  x_task: 98765432109876543210', '  freshness_window_seconds:': '  x_default: "1"' };
      const [, added] = Object.entries({ ...top, ...put }).find(([start]) => line.startsWith(start)) ?? [];
      return added === undefined ? [line] : [line, ...added.split('\n')];
    });
    return lines.join('\n');
  }

  async function start(...repos: string[]): Promise<string> {
    const { taskRoot } = (await cli('start', 'demo', ...repos.flatMap((name) => ['--repo', name]))).data;
    const file = manifestFile(taskRoot);
    const text = await fs.readFile(file, 'utf8');
    expect(text).toBe(plain(await readManifest(taskRoot)));
    await fs.writeFile(file, withKeys(text, repos));
    return taskRoot;
  }

  /** The file is what this version writes, with the keys of the task and of these repos in their places. */
  async function expectKept(taskRoot: string, repos: string[]): Promise<void> {
    expect(await fs.readFile(manifestFile(taskRoot), 'utf8')).toBe(withKeys(plain(await readManifest(taskRoot)), repos));
  }

  it('keeps them when start resumes the task, add-repo adds to it and prompt sync changes its prompt', async () => {
    const taskRoot = await start('one');
    const { warnings, data } = await cli('start', 'demo', '--repo', 'one');
    await expectKept(taskRoot, ['one']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ filePath: manifestFile(taskRoot), unknownKeys: ['task.x_task', 'defaults.x_default', 'repos.one.source.x_source', 'repos.one.fetch.x_fetch', 'repos.one.x_repo', 'x_top'] });
    // Nothing of them gets into a result, except where the check of the manifest names them.
    expect(JSON.stringify({ ...data, doctor: null })).not.toContain('x_');

    await cli('add-repo', path.basename(taskRoot), '--repo', 'two');
    await expectKept(taskRoot, ['one']);
    expect(Object.keys((await readManifest(taskRoot)).repos)).toEqual(['one', 'two']);

    await cli('prompt', 'set', '--text', 'Reply in English.');
    await cli('prompt', 'sync', '--all', '--execute');
    await expectKept(taskRoot, ['one']);
    expect((await readManifest(taskRoot)).task.personal_prompt).toBe('Reply in English.');

    await fs.rm(path.join(taskRoot, 'AGENTS.md'));
    const before = await fs.readFile(manifestFile(taskRoot), 'utf8');
    await cli('doctor', path.basename(taskRoot), '--repair', '--execute');
    expect(await fs.readFile(manifestFile(taskRoot), 'utf8')).toBe(before);
  }, externalTimeout(120_000));

  it('keeps them through remove-repo and restore-repo, and those of a removed repo in its restore point', async () => {
    const taskRoot = await start('one', 'two');
    const name = path.basename(taskRoot);
    const removed = await cli('remove-repo', name, '--repo', 'one');
    await expectKept(taskRoot, ['two']);
    expect(await fs.readFile(manifestFile(taskRoot), 'utf8')).not.toContain('x_repo: one');
    const point = path.join(taskRoot, removed.data.restorePoints.one.path);
    // The record itself is one that every version can read.
    expect(await fs.readFile(path.join(point, 'restore-point.json'), 'utf8')).not.toContain('x_');
    expect(await fs.readFile(path.join(point, 'manifest-entry.yaml'), 'utf8')).toContain('x_repo: one\n');

    await cli('restore-repo', name, '--repo', 'one');
    await expectKept(taskRoot, ['one', 'two']);
    expect(Object.keys((await readManifest(taskRoot)).repos)).toEqual(['two', 'one']);

    // A repo that is added anew is another one, and a point without anything unknown has no such file.
    await cli('remove-repo', name, '--repo', 'one');
    await cli('add-repo', name, '--repo', 'one');
    await expectKept(taskRoot, ['two']);
    const again = await cli('remove-repo', name, '--repo', 'one');
    await expect(fs.access(path.join(taskRoot, again.data.restorePoints.one.path, 'manifest-entry.yaml'))).rejects.toThrow('ENOENT');
    await cli('restore-repo', name, '--repo', 'one');
    await expectKept(taskRoot, ['two']);
  }, externalTimeout(120_000));

  it('brings them back for a repo that had no checkout, and takes them away again when the restore fails', async () => {
    const taskRoot = await start('one', 'two');
    const name = path.basename(taskRoot);
    await fs.rm(path.join(taskRoot, (await readManifest(taskRoot)).repos.one!.path), { recursive: true });
    await cli('remove-repo', name, '--repo', 'one');
    const source = path.join(sources, 'one');
    const { cache } = (await readManifest(taskRoot)).repos.two!;
    const mirror = path.join(path.dirname(cache), 'one.git');
    await fs.rename(source, `${source}.away`);
    await fs.rename(mirror, `${mirror}.away`);
    const errors: string[] = [];
    await runCli(['node', 'betty', '--root', root, 'restore-repo', name, '--repo', 'one', '--json'], { stdout: () => undefined, stderr: (text) => errors.push(text), setExitCode: () => undefined });
    expect(JSON.parse(errors.join(''))).toMatchObject({ ok: false });
    await expectKept(taskRoot, ['two']);
    await fs.rename(`${source}.away`, source);
    await fs.rename(`${mirror}.away`, mirror);
    await cli('restore-repo', name, '--repo', 'one');
    await expectKept(taskRoot, ['one', 'two']);
  }, externalTimeout(120_000));

  it('refuses to restore from an entry that cannot be read, and restores without it once it is moved away', async () => {
    const taskRoot = await start('one');
    const name = path.basename(taskRoot);
    const { data } = await cli('remove-repo', name, '--repo', 'one');
    const file = path.join(taskRoot, data.restorePoints.one.path, 'manifest-entry.yaml');
    const before = await fs.readFile(manifestFile(taskRoot), 'utf8');
    for (const [text, reason] of [['x_repo: 1\n', 'It is no entry of a manifest.'], ['a: [\n', 'Flow sequence']]) {
      await fs.writeFile(file, text!);
      const errors: string[] = [];
      await runCli(['node', 'betty', '--root', root, 'restore-repo', name, '--repo', 'one', '--json'], { stdout: () => undefined, stderr: (line) => errors.push(line), setExitCode: () => undefined });
      expect(JSON.parse(errors.join('')).error).toMatchObject({ code: 'CONFIG_ERROR', message: 'The manifest entry in the restore point cannot be read.', hint: expect.stringContaining('move it away'), details: { file, error: expect.stringContaining(reason!) } });
      expect(await fs.readFile(manifestFile(taskRoot), 'utf8')).toBe(before);
    }
    await fs.rename(file, `${file}.away`);
    await cli('restore-repo', name, '--repo', 'one');
    await expectKept(taskRoot, []);
  }, externalTimeout(60_000));

  it('keeps the manifest of a parent as it is, gives a child none of its keys, and archives the file as it is', async () => {
    const taskRoot = await start('one');
    const text = await fs.readFile(manifestFile(taskRoot), 'utf8');
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '--allow-empty', '-m', 'more'], path.join(taskRoot, (await readManifest(taskRoot)).repos.one!.path));
    const { data } = await cli('child', 'create', path.basename(taskRoot), 'part', '--repo', 'one');
    expect(await fs.readFile(manifestFile(taskRoot), 'utf8')).toBe(text);
    expect(await fs.readFile(manifestFile(data.taskRoot), 'utf8')).not.toContain('x_');
    await cli('end', path.basename(data.taskRoot), '--execute', '--reclaim-sync');
    const ended = await cli('end', path.basename(taskRoot), '--execute', '--archive-unpushed', '--reclaim-sync');
    expect(await fs.readFile(path.join(ended.data.archiveRoot, manifestRelativePath), 'utf8')).toBe(text);
  }, externalTimeout(120_000));

  it('refuses a new prompt only for what is really wrong with the manifest', async () => {
    const taskRoot = await start('one');
    await (await preparePersonalPromptSnapshot(taskRoot, 'New'))();
    await expectKept(taskRoot, ['one']);
    await fs.writeFile(manifestFile(taskRoot), (await fs.readFile(manifestFile(taskRoot), 'utf8')).replace(/^ {2}created_at: .*\n/m, ''));
    await expect(preparePersonalPromptSnapshot(taskRoot, 'Newer')).rejects.toMatchObject({ code: 'CONFIG_ERROR', details: { issues: expect.arrayContaining([expect.objectContaining({ path: 'task.created_at' })]) } });
  });

  it('still checks what it writes itself', async () => {
    const taskRoot = await start('one');
    const manifest = await readManifest(taskRoot);
    await expect(writeManifest(taskRoot, { ...manifest, extra: 1 } as never)).rejects.toMatchObject({ code: 'CONFIG_ERROR', hint: undefined });
    await expectKept(taskRoot, ['one']);
  });
});

describe('what a plugin defines', () => {
  const item = z.object({ name: z.string(), size: z.number().optional() }).strict();
  const lists = (extra: z.ZodRawShape = {}) => z.object({ type: z.literal('fake'), selectors: z.array(item), ...extra });

  it('keeps the unknown keys of the items of a list that are still the same', async () => {
    useFakeCheckoutProvider({ registrySchema: lists().strict() as never, normalize: (plan) => plan });
    const file = rootPaths(root).businesses;
    const entry = (selectors: unknown[]) => plain({ businesses: { web: { repos: { one: { checkout: { type: 'fake', selectors } } } } } });
    await fs.writeFile(file, entry([{ name: 'a', x_a: 1 }, { name: 'b', x_b: 2 }]));
    expect((await readBusinessRegistry(root)).businesses.web!.repos.one!.checkout).toEqual({ type: 'fake', selectors: [{ name: 'a' }, { name: 'b' }] });
    await addBusinessRepo(root, 'web', 'one', { type: 'fake', selectors: [{ name: 'a' }, { name: 'c' }, { name: 'b' }] } as never);
    expect(await fs.readFile(file, 'utf8')).toBe(entry([{ name: 'a', x_a: 1 }, { name: 'c' }, { name: 'b' }]));
  });

  it('drops a key that would mean something where it is now, and keeps the others', async () => {
    // This plugin takes any key and uses one of them.
    useFakeCheckoutProvider({ registrySchema: z.object({ type: z.literal('fake'), depth: z.number().optional() }) as never, normalize: (plan) => ({ type: plan.type }) as never });
    const file = rootPaths(root).businesses;
    await fs.writeFile(file, plain({ businesses: { web: { repos: { one: { checkout: { type: 'full', depth: 3, x_other: 1 }, x_repo: 2 } } } } }));
    await addBusinessRepo(root, 'web', 'one', { type: 'fake' } as never);
    expect(YAML.parse(await fs.readFile(file, 'utf8'))).toEqual({ businesses: { web: { repos: { one: { checkout: { type: 'fake', x_other: 1 }, x_repo: 2 } } } } });
  });
});

describe('withFileKeys', () => {
  const schema = z.object({ a: z.object({ b: z.number() }).strict().nullable(), list: z.array(z.object({ c: z.number() }).strict()).optional() }).strict();
  const keep = (content: string, text: string) => withFileKeys(content, schema, [{ path: [], text }]);

  it('gives the content as it is when the file has nothing to keep, is empty, or cannot be used', () => {
    for (const text of ['a:\n  b: 1\n', '', 'a: [\n', 'a: 1\nx: 1\n', '- 1\n']) expect(keep('a:\n  b: 2\n', text)).toBe('a:\n  b: 2\n');
  });

  it('puts a key behind the one it was behind, or in front when there is none any more', () => {
    expect(keep('a:\n  b: 2\n', 'x: 1\na:\n  y: 1\n  b: 1\n  z: 1\nw: 1\n')).toBe('x: 1\na:\n  y: 1\n  b: 2\n  z: 1\nw: 1\n');
  });

  it('takes the keys of an object away with it', () => {
    expect(keep('a: null\n', 'a:\n  b: 1\n  y: 1\nlist:\n  - c: 1\n    z: 1\nx: 1\n')).toBe('a: null\nx: 1\n');
    expect(keep('a: null\nlist: []\n', 'a: null\nlist:\n  - c: 1\n    z: 1\n')).toBe('a: null\nlist: []\n');
  });

  it('writes a value that the file has twice with an alias in both places', () => {
    expect(keep('a:\n  b: 2\n', 'x: &one\n  y: 1\na:\n  b: 1\nz: *one\n')).toBe('x:\n  y: 1\na:\n  b: 2\nz:\n  y: 1\n');
  });
});
