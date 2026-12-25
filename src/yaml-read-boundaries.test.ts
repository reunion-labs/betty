// Boundaries of the YAML read errors and of the scan merge that the two main test files (yaml-parse-errors.test.ts,
// repo-scan-merge.test.ts) leave open: other parser failures, the commands that read a file and must leave it alone,
// the hint of the business name-key errors, and what a registered `hooks: true` does to a scan.
import fs from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBusinessRegistry } from './business.js';
import { initRoot } from './init.js';
import { readRegistry, scanRepos, writeRegistry } from './registry.js';
import { jsonSchemaDirectory, makeSourceRepo, makeTestRoot, removeTemporaries, rootPaths, runCli } from './testing/index.js';

let root = '';
let sources = '';
let clone = '';

beforeEach(async () => {
  ({ root, sources } = await makeTestRoot());
  clone = await makeSourceRepo(sources, 'svc');
});

afterEach(removeTemporaries);

async function readText(file: string): Promise<string> {
  return fs.readFile(file, 'utf8');
}

describe('other YAML parser failures', () => {
  it.each([
    ['a second document', 'repos: {}\n---\nrepos: {}\n', /multiple documents/, 2],
    ['a tab as indentation', 'repos:\n\tsvc: {}\n', /Tabs are not allowed/, 2]
  ])('%s is CONFIG_ERROR with the line of the parser', async (_name, text, message, line) => {
    await fs.writeFile(rootPaths(root).registry, text);
    await expect(readRegistry(root)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      exitCode: 3,
      message: expect.stringMatching(message),
      details: { filePath: rootPaths(root).registry, line, column: expect.any(Number) }
    });
  });

  it('a file with a byte order mark, an empty file and a file of spaces and null read as before', async () => {
    await fs.writeFile(rootPaths(root).registry, `\uFEFFrepos:\n  svc:\n    local_path: ${clone}\n    source_preference: local-first\n    read_only: false\n`);
    expect(Object.keys((await readRegistry(root)).repos)).toEqual(['svc']);
    for (const text of ['', '   \n', 'null\n', '# only a comment\n']) {
      await fs.writeFile(rootPaths(root).registry, text);
      expect(await readRegistry(root)).toEqual({ repos: {} });
    }
  });
});

describe('a root file that does not parse is only reported', () => {
  const garbage = 'repos: {}\nrepos: {}\n';

  it.each([
    ['repo add', ['repo', 'add', 'svc', '--local-path', 'CLONE']],
    ['repo scan --write', ['repo', 'scan', 'SOURCES', '--write']],
    ['init --repo-dir', ['init', '--repo-dir', 'SOURCES']]
  ])('%s fails with CONFIG_ERROR and leaves repos.yaml byte for byte', async (_name, argv) => {
    await fs.writeFile(rootPaths(root).registry, garbage);
    const args = argv.map((arg) => (arg === 'CLONE' ? clone : arg === 'SOURCES' ? sources : arg));
    const result = await runCli([...args, '--json'], { root });
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout || result.stderr)).toMatchObject({
      ok: false,
      error: { code: 'CONFIG_ERROR', details: { filePath: rootPaths(root).registry, line: 2, column: 1 } }
    });
    expect(await readText(rootPaths(root).registry)).toBe(garbage);
  });

  it('business ls and pool status report their file as CONFIG_ERROR with exit code 3', async () => {
    await fs.writeFile(rootPaths(root).businesses, 'businesses: [\n');
    await fs.writeFile(rootPaths(root).poolConfig, 'repos: [\n');
    for (const [argv, file] of [[['business', 'ls'], rootPaths(root).businesses], [['pool', 'status'], rootPaths(root).poolConfig]] as const) {
      const result = await runCli([...argv, '--json'], { root });
      expect(result.exitCode, argv.join(' ')).toBe(3);
      expect(JSON.parse(result.stdout || result.stderr).error).toMatchObject({
        code: 'CONFIG_ERROR',
        details: { filePath: file, line: expect.any(Number), column: expect.any(Number) },
        hint: expect.stringContaining(path.basename(file))
      });
    }
  });
});

describe('the business name-key errors', () => {
  it('carry the hint that names the file, as the other errors of businesses.yaml do', async () => {
    const entry = '    repos:\n      gateway_app:\n        checkout:\n          type: full\n';
    await fs.writeFile(rootPaths(root).businesses, `businesses:\n  ../bad:\n${entry}`);
    await expect(readBusinessRegistry(root)).rejects.toMatchObject({
      message: 'Business registry contains an invalid business name.',
      hint: expect.stringContaining('businesses.yaml'),
      details: { filePath: rootPaths(root).businesses, business: '../bad' }
    });
    await fs.writeFile(rootPaths(root).businesses, `businesses:\n  webapp:\n    repos:\n      ../bad:\n        checkout:\n          type: full\n`);
    await expect(readBusinessRegistry(root)).rejects.toMatchObject({
      message: 'Business registry contains an invalid repo name.',
      hint: expect.stringContaining('businesses.yaml'),
      details: { business: 'webapp', repo: '../bad' }
    });
  });
});

describe('repo scan --write on registered entries the scan does not model', () => {
  function entry(fields: Record<string, unknown> = {}) {
    return { local_path: '/old/clone', source_preference: 'local-first' as const, read_only: false, ...fields };
  }

  it('keeps hooks: true and an absent base_ref, and its JSON result validates against the schema', async () => {
    await writeRegistry(root, { repos: { svc: entry({ hooks: true }), other: entry({ hooks: true, base_ref: 'x' }) } });
    const written = await runCli(['repo', 'scan', sources, '--write', '--json'], { root });
    const data = JSON.parse(written.stdout).data;
    expect(data.actions).toEqual({ svc: 'updated' });
    const registry = await readRegistry(root);
    expect(registry.repos.svc).toEqual({ local_path: clone, source_preference: 'local-first', read_only: false, hooks: true });
    expect(registry.repos.svc).not.toHaveProperty('base_ref');
    expect(registry.repos.other).toEqual(entry({ hooks: true, base_ref: 'x' }));

    const ajv = new Ajv2020({ allErrors: true, strict: false });
    for (const file of readdirSync(jsonSchemaDirectory()).filter((name) => name.endsWith('.schema.json'))) {
      ajv.addSchema(JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
    }
    const validate = ajv.getSchema('repo-scan-result.schema.json')!;
    expect(validate(data), JSON.stringify(validate.errors)).toBe(true);
  });

  it('a scan that finds no repo registers nothing and leaves the other entries alone', async () => {
    await writeRegistry(root, { repos: { other: entry({ read_only: true }) } });
    const before = await readText(rootPaths(root).registry);
    const empty = path.join(sources, 'nothing-here');
    await fs.mkdir(empty);
    const result = await scanRepos(root, empty, true);
    expect(result).toMatchObject({ scanned: {}, actions: {} });
    expect(await readText(rootPaths(root).registry)).toBe(before);
  });

  it('a scan that finds no repo still creates a missing repos.yaml, as it always did', async () => {
    const empty = path.join(sources, 'nothing-here');
    await fs.mkdir(empty);
    await fs.rm(rootPaths(root).registry, { force: true });
    const result = await scanRepos(root, empty, true);
    expect(result).toMatchObject({ scanned: {}, actions: {}, registry: { repos: {} } });
    expect(await readRegistry(root)).toEqual({ repos: {} });
    expect(await readText(rootPaths(root).registry)).toContain('repos: {}');
  });

  it('init --repo-dir on a registered repo whose entry has only a git_url takes the clone path and keeps the url and preference', async () => {
    await writeRegistry(root, { repos: { svc: { git_url: 'git@example.test:team/svc.git', source_preference: 'git-url-first', read_only: true } } });
    const result = await initRoot(root, { repoDir: sources });
    expect(result).toMatchObject({ repoActions: { svc: 'updated' } });
    expect((await readRegistry(root)).repos.svc).toEqual({
      git_url: 'git@example.test:team/svc.git',
      local_path: clone,
      source_preference: 'git-url-first',
      read_only: true
    });
  });
});
