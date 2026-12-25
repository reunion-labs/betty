// The locks of businesses.yaml, config.yaml and pool.yaml: real child processes started together behind a barrier,
// so that their read-modify-write cycles would overlap without the lock (the same shape as registry-lock.test.ts).
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addBusinessRepo, readBusinessRegistry } from './business.js';
import { ensureConfig, readConfig, setCheckoutWorkers, setRepoBackend } from './config.js';
import { acquireDirLock } from './fsutil.js';
import { initRoot } from './init.js';
import { readPoolConfig, setPoolRepo } from './pool-config.js';
import { addRepo } from './registry.js';
import { makeTempDir, makeTestRoot, removeTemporaries, rootPaths } from './testing/index.js';
import { externalTimeout } from './testing/external-timeout.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsx = createRequire(import.meta.url).resolve('tsx');
const children: ChildProcess[] = [];
const moduleUrl = (name: string) => pathToFileURL(path.join(repoRoot, 'src', name)).href;

let root: string;

beforeEach(async () => {
  ({ root } = await makeTestRoot());
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  vi.restoreAllMocks();
  await removeTemporaries();
});

// Each child loads the module, announces itself, waits for the go file, then runs `module.fn(root, ...args)`.
const CALL = `
  import fs from 'node:fs';
  const [moduleUrl, fn, root, argsJson, readyFile, goFile] = process.argv.slice(1);
  const module = await import(moduleUrl);
  fs.writeFileSync(readyFile, '');
  while (!fs.existsSync(goFile)) await new Promise((resolve) => setTimeout(resolve, 2));
  try {
    await module[fn](root, ...JSON.parse(argsJson));
    console.log('ok');
  } catch (error) {
    console.log('failed ' + error.code);
  }
`;

interface Call {
  module: string;
  fn: string;
  args: unknown[];
}

async function callTogether(calls: Call[]): Promise<string[]> {
  const barrier = await makeTempDir('betty-root-lock-barrier-');
  const go = path.join(barrier, 'go');
  const runs = calls.map((call, index) => {
    const child = spawn(
      process.execPath,
      ['--import', tsx, '--input-type=module', '-e', CALL, '--', moduleUrl(call.module), call.fn, root, JSON.stringify(call.args), path.join(barrier, `ready-${index}`), go],
      { cwd: repoRoot, env: process.env }
    );
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (chunk) => (stdout += chunk));
    child.stderr!.on('data', (chunk) => (stderr += chunk));
    return new Promise<string>((resolve) => child.on('close', (code) => resolve(code === 0 ? stdout.trim() : `exit ${code}: ${stderr}`)));
  });
  const deadline = Date.now() + externalTimeout(60_000);
  while ((await fs.readdir(barrier)).length < calls.length) {
    if (Date.now() > deadline) throw new Error('timed out waiting for every process to be ready');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await fs.writeFile(go, '');
  return Promise.all(runs);
}

const exists = (file: string) => fs.access(file).then(() => true, () => false);

describe('businesses.yaml', () => {
  it('keeps every repo of concurrent `business add` calls', async () => {
    const names = Array.from({ length: 12 }, (_, index) => `svc-${String(index).padStart(2, '0')}`);
    for (const name of names) await addRepo(root, name, { gitUrl: `git@example.local:team/${name}.git` });
    const results = await callTogether(names.map((name) => ({ module: 'business.ts', fn: 'addBusinessRepo', args: ['web', name, { type: 'full' }] })));
    expect(results).toEqual(names.map(() => 'ok'));
    expect(Object.keys((await readBusinessRegistry(root)).businesses.web.repos).sort()).toEqual(names);
    expect(await exists(path.join(rootPaths(root).configDir, 'businesses.lock'))).toBe(false);
  }, externalTimeout(120_000));
});

describe('config.yaml', () => {
  it('keeps both settings of a concurrent `config set repo-backend` and `config set checkout-workers`', async () => {
    const results = await callTogether([
      { module: 'config.ts', fn: 'setRepoBackend', args: ['dangerously-cursor-source'] },
      { module: 'config.ts', fn: 'setCheckoutWorkers', args: [3] }
    ]);
    expect(results).toEqual(['ok', 'ok']);
    expect((await readConfig(root)).workspace).toEqual({ repo_backend: 'dangerously-cursor-source', checkout_workers: 3 });
    expect(await exists(path.join(rootPaths(root).configDir, 'config.lock'))).toBe(false);
  }, externalTimeout(120_000));

  it('does not let a re-run init revert a concurrent `config set checkout-workers`', async () => {
    const calls: Call[] = [];
    for (let index = 0; index < 4; index += 1) {
      calls.push({ module: 'init.ts', fn: 'initRoot', args: [{}] }, { module: 'config.ts', fn: 'setCheckoutWorkers', args: [index + 2] });
    }
    const results = await callTogether(calls);
    expect(results.every((result) => result === 'ok')).toBe(true);
    expect((await readConfig(root)).workspace.checkout_workers).toBeGreaterThanOrEqual(2);
  }, externalTimeout(120_000));

  it('does not rewrite an existing config for init without a backend, and creates a missing one', async () => {
    await setCheckoutWorkers(root, 5);
    const configPath = rootPaths(root).config;
    const before = await fs.stat(configPath);
    await initRoot(root);
    await expect(ensureConfig(root)).resolves.toMatchObject({ workspace: { checkout_workers: 5 } });
    expect((await fs.stat(configPath)).mtimeMs).toBe(before.mtimeMs);
    await fs.rm(configPath);
    await ensureConfig(root);
    expect(await exists(configPath)).toBe(true);
    await setRepoBackend(root, 'dangerously-cursor-source');
    await expect(ensureConfig(root, 'worktree')).resolves.toMatchObject({ workspace: { repo_backend: 'worktree' } });
  });
});

describe('pool.yaml', () => {
  it('keeps every repo of concurrent `pool set` calls', async () => {
    const names = Array.from({ length: 10 }, (_, index) => `svc-${String(index).padStart(2, '0')}`);
    const results = await callTogether(names.map((name) => ({ module: 'pool-config.ts', fn: 'setPoolRepo', args: [name, { depth: '1', maxSize: '1g' }] })));
    expect(results).toEqual(names.map(() => 'ok'));
    expect(Object.keys((await readPoolConfig(root)).repos).sort()).toEqual(names);
    expect(await exists(path.join(rootPaths(root).configDir, 'pool.lock'))).toBe(false);
    await expect(setPoolRepo(root, 'svc-00', { depth: '2' })).resolves.toMatchObject({ config: { depth: 2 } });
  }, externalTimeout(120_000));
});

describe('a lock held by a live process', () => {
  it('fails each writer with BLOCKING_STATE after ten seconds, naming the lock and the holder', async () => {
    await addRepo(root, 'svc', { gitUrl: 'git@example.local:team/svc.git' });
    const held = ['businesses.lock', 'config.lock', 'pool.lock'].map((name) => path.join(rootPaths(root).configDir, name));
    const releases = await Promise.all(held.map((lockDir) => acquireDirLock(lockDir, { timeoutMs: 1000, pollMs: 5, timeoutError: () => new Error('unexpected') })));
    try {
      const started = Date.now();
      const failures = await Promise.all([
        addBusinessRepo(root, 'web', 'svc', { type: 'full' }).catch((error) => error),
        setCheckoutWorkers(root, 2).catch((error) => error),
        setPoolRepo(root, 'svc', { depth: '0' }).catch((error) => error)
      ]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
      const words = ['business registry', 'config', 'pool config'];
      failures.forEach((failure, index) => {
        expect(failure).toMatchObject({
          code: 'BLOCKING_STATE',
          exitCode: 2,
          message: `Timed out waiting for the ${words[index]} lock: ${held[index]}`,
          details: { lockDir: held[index], owner: { pid: process.pid } }
        });
      });
      expect(failures[0].hint).toContain('changing the business registry');
      expect((await readBusinessRegistry(root)).businesses).toEqual({});
    } finally {
      await Promise.all(releases.map((release) => release()));
    }
  }, externalTimeout(60_000));
});
