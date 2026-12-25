// `repo scan --write` and `init --repo-dir` keep what a user set on a registered repo (read_only, source_preference,
// base_ref, git_url, hooks), refresh the clone's path and report a per-repo action; --replace overwrites the entry.
import fs from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initRoot } from './init.js';
import { readRegistry, scanRepos, writeRegistry } from './registry.js';
import { git, jsonSchemaDirectory, makeSourceRepo, makeTempDir, makeTestRoot, removeTemporaries, rootPaths, runCli } from './testing/index.js';
import type { RepoRegistryEntry } from './types.js';

const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const file of readdirSync(jsonSchemaDirectory()).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
}

function expectValid(schema: string, value: unknown): void {
  const validate = ajv.getSchema(schema);
  if (!validate || !validate(value)) {
    throw new Error(`${schema} rejected ${JSON.stringify(value)}: ${JSON.stringify(validate?.errors)}`);
  }
}

let root = '';
let sources = '';
let clone = '';

beforeEach(async () => {
  ({ root, sources } = await makeTestRoot());
  clone = await makeSourceRepo(sources, 'svc');
});

afterEach(removeTemporaries);

function entry(fields: Partial<RepoRegistryEntry> = {}): RepoRegistryEntry {
  return { local_path: '/old/clone', source_preference: 'local-first', read_only: false, ...fields };
}

async function registered(name = 'svc'): Promise<RepoRegistryEntry> {
  return (await readRegistry(root)).repos[name]!;
}

describe('repo scan --write', () => {
  it('registers a repo that is not registered as the scan detects it', async () => {
    git(['remote', 'add', 'origin', 'https://example.test/svc.git'], clone);
    const result = await scanRepos(root, sources, true);
    expect(result.actions).toEqual({ svc: 'added' });
    expect(await registered()).toEqual({ local_path: clone, base_ref: 'main', source_preference: 'local-first', read_only: false, git_url: 'https://example.test/svc.git' });
    expect(result.registry!.repos.svc).toEqual(await registered());
    expect(result.scanned.svc).toEqual(await registered());
  });

  it('keeps read_only, source_preference, base_ref, git_url and hooks of a registered repo and refreshes local_path', async () => {
    git(['remote', 'add', 'origin', 'https://example.test/local-clone.git'], clone);
    await writeRegistry(root, {
      repos: { svc: entry({ git_url: 'git@example.test:team/svc.git', base_ref: 'release', read_only: true, source_preference: 'git-url-first', hooks: false }) }
    });
    const result = await scanRepos(root, sources, true);
    expect(result.actions).toEqual({ svc: 'updated' });
    expect(await registered()).toEqual({
      git_url: 'git@example.test:team/svc.git',
      local_path: clone,
      base_ref: 'release',
      source_preference: 'git-url-first',
      read_only: true,
      hooks: false
    });
    // The raw detection is still reported, and differs from what is registered.
    expect(result.scanned.svc).toMatchObject({ base_ref: 'main', git_url: 'https://example.test/local-clone.git', read_only: false });
    expect(result.registry!.repos.svc).toEqual(await registered());
  });

  it('keeps an explicit base_ref where the detection falls back to the current branch', async () => {
    git(['checkout', '-b', 'topic'], clone);
    await writeRegistry(root, { repos: { svc: entry({ base_ref: 'develop' }) } });
    const result = await scanRepos(root, sources, true);
    expect(result.scanned.svc!.base_ref).toBe('topic');
    expect((await registered()).base_ref).toBe('develop');
  });

  it('does not drop a registered git_url because the clone has no origin, and fills one in only when none is registered', async () => {
    await writeRegistry(root, { repos: { svc: entry({ git_url: 'git@example.test:team/svc.git' }) } });
    await scanRepos(root, sources, true);
    expect((await registered()).git_url).toBe('git@example.test:team/svc.git');

    await writeRegistry(root, { repos: { svc: entry() } });
    await scanRepos(root, sources, true);
    expect((await registered()).git_url).toBeUndefined();

    git(['remote', 'add', 'origin', 'https://example.test/svc.git'], clone);
    await scanRepos(root, sources, true);
    expect((await registered()).git_url).toBe('https://example.test/svc.git');
  });

  it('reports unchanged and leaves the file as it is when the entry already says what the scan found', async () => {
    await scanRepos(root, sources, true);
    const file = rootPaths(root).registry;
    await fs.writeFile(file, `# kept by hand\n${await fs.readFile(file, 'utf8')}`);
    const before = await fs.readFile(file, 'utf8');
    const result = await scanRepos(root, sources, true);
    expect(result.actions).toEqual({ svc: 'unchanged' });
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  it('reports updated when any one field of the entry changes', async () => {
    await scanRepos(root, sources, true);
    const detected = await registered();
    for (const changed of [{ read_only: true }, { source_preference: 'git-url-first' as const }, { base_ref: 'other' }, { local_path: '/old' }]) {
      await writeRegistry(root, { repos: { svc: { ...detected, ...changed } } });
      const result = await scanRepos(root, sources, true, { replace: true });
      expect(result.actions, JSON.stringify(changed)).toEqual({ svc: 'updated' });
    }
  });

  it('does not touch the other repos of the registry and lists each scanned repo once', async () => {
    await makeSourceRepo(sources, 'other');
    await writeRegistry(root, { repos: { elsewhere: entry({ read_only: true }) } });
    const result = await scanRepos(root, sources, true);
    expect(result.actions).toEqual({ other: 'added', svc: 'added' });
    expect((await registered('elsewhere')).read_only).toBe(true);
  });

  it('with --replace overwrites a registered entry with the detection, keeping only hooks: false', async () => {
    git(['remote', 'add', 'origin', 'https://example.test/svc.git'], clone);
    await writeRegistry(root, {
      repos: { svc: entry({ git_url: 'git@example.test:team/svc.git', base_ref: 'release', read_only: true, source_preference: 'git-url-first', hooks: false }) }
    });
    const result = await scanRepos(root, sources, true, { replace: true });
    expect(result.actions).toEqual({ svc: 'updated' });
    expect(await registered()).toEqual({
      local_path: clone,
      base_ref: 'main',
      source_preference: 'local-first',
      read_only: false,
      git_url: 'https://example.test/svc.git',
      hooks: false
    });

    await writeRegistry(root, { repos: { svc: entry({ read_only: true }) } });
    await scanRepos(root, sources, true, { replace: true });
    expect(await registered()).toMatchObject({ read_only: false });
    expect(await registered()).not.toHaveProperty('hooks');
    expect((await scanRepos(root, sources, true, { replace: true })).actions).toEqual({ svc: 'unchanged' });
  });

  it('refuses --replace without --write', async () => {
    await expect(scanRepos(root, sources, false, { replace: true })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: '--replace needs --write.'
    });
  });

  it('prints the actions in the JSON result and nothing for a dry run', async () => {
    const dry = await runCli(['repo', 'scan', sources, '--json'], { root });
    expect(JSON.parse(dry.stdout).data).not.toHaveProperty('actions');
    expectValid('repo-scan-result.schema.json', JSON.parse(dry.stdout).data);
    const written = await runCli(['repo', 'scan', sources, '--write', '--json'], { root });
    expect(JSON.parse(written.stdout).data.actions).toEqual({ svc: 'added' });
    expectValid('repo-scan-result.schema.json', JSON.parse(written.stdout).data);
    const again = await runCli(['repo', 'scan', sources, '--write', '--replace', '--json'], { root });
    expect(JSON.parse(again.stdout).data.actions).toEqual({ svc: 'unchanged' });
    const refused = await runCli(['repo', 'scan', sources, '--replace', '--json'], { root });
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stderr || refused.stdout).error.code).toBe('VALIDATION_ERROR');
  });
});

describe('init --repo-dir', () => {
  it('keeps the settings of a registered repo and reports the actions beside registeredRepos', async () => {
    await writeRegistry(root, { repos: { svc: entry({ base_ref: 'release', read_only: true, source_preference: 'git-url-first', git_url: 'git@example.test:team/svc.git' }) } });
    await makeSourceRepo(sources, 'fresh');
    const result = await initRoot(root, { repoDir: sources });
    expect(result).toMatchObject({ registeredRepos: ['fresh', 'svc'], repoActions: { fresh: 'added', svc: 'updated' } });
    expect(await registered()).toEqual({
      git_url: 'git@example.test:team/svc.git',
      local_path: clone,
      base_ref: 'release',
      source_preference: 'git-url-first',
      read_only: true
    });
    expect(await initRoot(root, { repoDir: sources, repoNames: ['svc'] })).toMatchObject({ registeredRepos: ['svc'], repoActions: { svc: 'unchanged' } });
  });

  it('with --replace overwrites the entry, and takes no --replace without --repo-dir', async () => {
    await writeRegistry(root, { repos: { svc: entry({ base_ref: 'release', read_only: true }) } });
    expect(await initRoot(root, { repoDir: sources, replace: true })).toMatchObject({ repoActions: { svc: 'updated' } });
    expect(await registered()).toMatchObject({ base_ref: 'main', read_only: false, local_path: clone });
    await expect(initRoot(root, { replace: true })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: '--replace requires --repo-dir during init.' });
  });

  it('has no repoActions without --repo-dir', async () => {
    const plain = await initRoot(await makeTempDir('chora-init-plain-'));
    expect(plain).not.toHaveProperty('repoActions');
    expectValid('init-result.schema.json', plain);
  });

  it('is reachable as init --replace on the command line', async () => {
    await writeRegistry(root, { repos: { svc: entry({ read_only: true }) } });
    const kept = await runCli(['init', '--repo-dir', sources, '--json'], { root });
    expect(JSON.parse(kept.stdout).data.repoActions).toEqual({ svc: 'updated' });
    expectValid('init-result.schema.json', JSON.parse(kept.stdout).data);
    expect((await registered()).read_only).toBe(true);
    const replaced = await runCli(['init', '--repo-dir', sources, '--replace', '--json'], { root });
    expect(JSON.parse(replaced.stdout).data.repoActions).toEqual({ svc: 'updated' });
    expect((await registered()).read_only).toBe(false);
  });
});
