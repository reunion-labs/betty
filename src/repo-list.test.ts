import { Ajv2020 } from 'ajv/dist/2020.js';
import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setPoolRepo } from './pool-config.js';
import { addRepo, listRepos, showRepo } from './registry.js';
import { jsonSchemaDirectory, makeSourceRepo, makeTestRoot, mirrorPath, removeTemporaries, rootPaths, runCli } from './testing/index.js';

// `repo ls` and `repo show`: the read-only view of repos.yaml, with whether each repo has a mirror and a pool.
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

beforeEach(async () => {
  ({ root, sources } = await makeTestRoot());
});

afterEach(removeTemporaries);

describe('repo ls and repo show', () => {
  it('lists an empty registry as an empty array', async () => {
    const result = await runCli(['--root', root, '--json', 'repo', 'ls']);
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload).toEqual({ ok: true, command: 'repo ls', data: [] });
    expectValid('repo-list-result.schema.json', payload);
  });

  it('lists the registered repos by name with their source, flags, mirror and pool', async () => {
    const local = await makeSourceRepo(sources, 'local-repo');
    await addRepo(root, 'zeta', { gitUrl: 'git@example.com:team/zeta.git', sourcePreference: 'git-url-first', baseRef: 'develop', readOnly: true, hooks: false });
    await addRepo(root, 'alpha', { localPath: local });
    await fs.mkdir(mirrorPath(root, 'alpha'), { recursive: true });
    await setPoolRepo(root, 'alpha', { depth: '2', maxSize: '1g' });
    await setPoolRepo(root, 'zeta', { depth: '0' });

    const result = await runCli(['--root', root, '--json', 'repo', 'ls']);
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout);
    expectValid('repo-list-result.schema.json', payload);
    expect(payload.data).toEqual([
      {
        repo: 'alpha',
        git_url: null,
        local_path: local,
        source_preference: 'local-first',
        base_ref: 'main',
        read_only: false,
        hooks: true,
        mirror: true,
        pool: true
      },
      {
        repo: 'zeta',
        git_url: 'git@example.com:team/zeta.git',
        local_path: null,
        source_preference: 'git-url-first',
        base_ref: 'develop',
        read_only: true,
        hooks: false,
        mirror: false,
        pool: false
      }
    ]);
    expect(await listRepos(root)).toEqual(payload.data);
  });

  it('shows one repo with its mirror path and its pool configuration, and none for a repo without a pool entry', async () => {
    await addRepo(root, 'alpha', { gitUrl: 'git@example.com:team/alpha.git' });
    await addRepo(root, 'beta', { gitUrl: 'git@example.com:team/beta.git' });
    await setPoolRepo(root, 'alpha', { depth: '1', maxSize: '2g', baseRef: 'develop' });

    const alpha = await runCli(['--root', root, '--json', 'repo', 'show', 'alpha']);
    expect(alpha.exitCode).toBe(0);
    const alphaPayload = JSON.parse(alpha.stdout);
    expectValid('repo-show-result.schema.json', alphaPayload);
    expect(alphaPayload).toMatchObject({
      ok: true,
      command: 'repo show',
      data: {
        repo: 'alpha',
        git_url: 'git@example.com:team/alpha.git',
        base_ref: null,
        mirror: false,
        pool: true,
        mirror_path: path.join(rootPaths(root).mirrors, 'alpha.git'),
        pool_config: { depth: 1, base_ref: 'develop', max_bytes: 2 * 1024 ** 3 }
      }
    });

    const beta = await showRepo(root, 'beta');
    expect(beta).toMatchObject({ repo: 'beta', pool: false, pool_config: null });
  });

  it('reports a name that is not registered with the registered names', async () => {
    await addRepo(root, 'alpha', { gitUrl: 'git@example.com:team/alpha.git' });
    const result = await runCli(['--root', root, '--json', 'repo', 'show', 'alpah']);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      command: 'repo show',
      error: { code: 'CONFIG_ERROR', details: { repo: 'alpah', registered: ['alpha'] } }
    });
  });

  it('changes nothing in the root: no run record, no lock, no registry rewrite', async () => {
    await addRepo(root, 'alpha', { gitUrl: 'git@example.com:team/alpha.git' });
    const registry = await fs.readFile(rootPaths(root).registry, 'utf8');
    const before = await fs.readdir(rootPaths(root).configDir);
    await runCli(['--root', root, '--json', 'repo', 'ls']);
    await runCli(['--root', root, '--json', 'repo', 'show', 'alpha']);
    expect(await fs.readFile(rootPaths(root).registry, 'utf8')).toBe(registry);
    expect(await fs.readdir(rootPaths(root).configDir)).toEqual(before);
  });
});
