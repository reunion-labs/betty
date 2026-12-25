// A root YAML file or a manifest that does not parse is CONFIG_ERROR with the file path, line and column, like the
// launch config; it used to escape as the parser's own error, UNEXPECTED_ERROR with exit code 5.
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBusinessRegistry } from './business.js';
import { ensureConfig, readConfig } from './config.js';
import { readYaml } from './fsutil.js';
import { manifestRelativePath, readManifest } from './manifest.js';
import { readPoolConfig } from './pool-config.js';
import { readRegistry } from './registry.js';
import { makeTempDir, removeTemporaries, rootPaths, runCli } from './testing/index.js';

let root = '';

beforeEach(async () => {
  root = await makeTempDir('chora-yaml-errors-');
  await fs.mkdir(rootPaths(root).configDir, { recursive: true });
});

afterEach(removeTemporaries);

// The key `repos` twice: the third line is where the parser stops.
const duplicateKey = 'repos: {}\nother: 1\nrepos: {}\n';

const readers = [
  {
    label: 'Repo registry',
    file: () => rootPaths(root).registry,
    name: 'repos.yaml',
    read: () => readRegistry(root)
  },
  {
    label: 'Business registry',
    file: () => rootPaths(root).businesses,
    name: 'businesses.yaml',
    read: () => readBusinessRegistry(root)
  },
  {
    label: 'Agent task config',
    file: () => rootPaths(root).config,
    name: 'config.yaml',
    read: () => readConfig(root)
  },
  {
    label: 'Pool config',
    file: () => rootPaths(root).poolConfig,
    name: 'pool.yaml',
    read: () => readPoolConfig(root)
  },
  {
    label: 'Manifest',
    file: () => path.join(root, manifestRelativePath),
    name: 'manifest.yaml',
    read: () => readManifest(root)
  }
];

describe.each(readers)('$name that does not parse', ({ label, file, name, read }) => {
  beforeEach(async () => {
    await fs.mkdir(path.dirname(file()), { recursive: true });
  });

  it('is CONFIG_ERROR with the path, line and column of a duplicate key', async () => {
    await fs.writeFile(file(), duplicateKey);
    await expect(read()).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      exitCode: 3,
      message: `${label} YAML is invalid: Map keys must be unique at line 3, column 1.`,
      details: { filePath: file(), line: 3, column: 1, reason: expect.stringContaining('Map keys must be unique') },
      hint: expect.stringContaining(name)
    });
  });

  it('is CONFIG_ERROR for a syntax error', async () => {
    await fs.writeFile(file(), 'a: [1, 2\n');
    await expect(read()).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      details: { filePath: file(), line: expect.any(Number), column: expect.any(Number) }
    });
  });

  it('is CONFIG_ERROR when the path is a directory', async () => {
    await fs.mkdir(file());
    await expect(read()).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      exitCode: 3,
      message: `${label} could not be read.`,
      details: { filePath: file(), code: 'EISDIR', reason: expect.any(String) },
      hint: `Make ${file()} a readable file (details.code says why it could not be read).`
    });
  });

  it('names the file in the hint of a schema error, whose message stays as it was', async () => {
    await fs.writeFile(file(), 'unknown_top_level_key: 1\n');
    await expect(read()).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: `${label} schema validation failed.`,
      details: { filePath: file(), issues: expect.any(Array) },
      hint: expect.stringContaining(name)
    });
  });
});

// A manifest at such a path stays `Manifest not found`: readManifest asks whether the file is there before it reads it.
describe.each(readers.filter((reader) => reader.name !== 'manifest.yaml'))('$name at a path that cannot be reached', ({ label, file, read }) => {
  it('is CONFIG_ERROR, not an absent file (a symlink loop)', async () => {
    await fs.symlink(file(), file());
    await expect(read()).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      exitCode: 3,
      message: `${label} could not be read.`,
      details: { filePath: file(), code: 'ELOOP' }
    });
  });
});

describe('the hints that name a command', () => {
  const syntaxError = 'a: [1\n';

  it.each([
    ['config', () => rootPaths(root).config, () => readConfig(root), /`\S+ init --repo-backend worktree --json`/],
    ['repos', () => rootPaths(root).registry, () => readRegistry(root), /`\S+ repo scan <dir> --write --json`.*`\S+ repo add <name> --local-path <path> --json`/],
    ['businesses', () => rootPaths(root).businesses, () => readBusinessRegistry(root), /`\S+ business add <business> --repo <repo> --checkout full --json`/]
  ])('of %s.yaml give the command in backticks, complete with --json', async (_name, file, read, command) => {
    await fs.writeFile(file(), syntaxError);
    await expect(read()).rejects.toMatchObject({ hint: expect.stringMatching(command) });
  });
});

describe('readYaml', () => {
  it('reads a file under a path that runs through a file as absent', async () => {
    const blocker = path.join(root, 'blocker');
    await fs.writeFile(blocker, 'x');
    expect(await readYaml(path.join(blocker, 'inner.yaml'), { fallback: true })).toEqual({ fallback: true });
  });

  it('words an error of a file it was not given a name for generically', async () => {
    const file = path.join(root, 'plain.yaml');
    await fs.writeFile(file, 'a: [1\n');
    await expect(readYaml(file, null)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: expect.stringMatching(/^File YAML is invalid: /),
      details: { filePath: file }
    });
  });
});

describe('commands that read a file that does not parse', () => {
  it('config show and status report CONFIG_ERROR with exit code 3 in the JSON envelope, and ls lists the task with the error', async () => {
    await fs.writeFile(rootPaths(root).config, duplicateKey);
    const shown = await runCli(['config', 'show', '--json'], { root });
    expect(shown.exitCode).toBe(3);
    expect(JSON.parse(shown.stdout || shown.stderr)).toMatchObject({
      ok: false,
      error: { code: 'CONFIG_ERROR', details: { filePath: rootPaths(root).config, line: 3, column: 1 } }
    });

    const task = path.join(rootPaths(root).tasks, 'task-broken-11111111');
    await fs.mkdir(path.join(task, 'context'), { recursive: true });
    await fs.writeFile(path.join(task, manifestRelativePath), duplicateKey);
    const listed = await runCli(['ls', '--json'], { root });
    expect(listed.exitCode).toBe(0);
    expect(JSON.parse(listed.stdout).data).toMatchObject([
      { name: 'task-broken-11111111', error: { code: 'CONFIG_ERROR', details: { filePath: path.join(task, manifestRelativePath) } } }
    ]);
    const status = await runCli(['status', 'task-broken-11111111', '--json'], { root });
    expect(status.exitCode).toBe(3);
    expect(JSON.parse(status.stderr)).toMatchObject({
      error: { code: 'CONFIG_ERROR', details: { filePath: path.join(task, manifestRelativePath) } }
    });
  });

  it('init --repo-backend still replaces a config that does not parse', async () => {
    await fs.writeFile(rootPaths(root).config, duplicateKey);
    await expect(readConfig(root)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await expect(ensureConfig(root, 'worktree')).resolves.toMatchObject({ workspace: { repo_backend: 'worktree' } });
    await expect(readConfig(root)).resolves.toMatchObject({ workspace: { repo_backend: 'worktree' } });
  });
});
