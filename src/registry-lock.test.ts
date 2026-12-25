// `repo add --if-absent` and the registry lock: processes that register repos at the same time, real child processes
// started together behind a barrier, so that their read-modify-write cycles would overlap without the lock.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireDirLock } from './fsutil.js';
import { initRoot } from './init.js';
import { addRepo, readRegistry, scanRepos, withRegistryLock, writeRegistry } from './registry.js';
import { git } from './shell.js';
import { makeSourceRepo, makeTempDir, makeTestRoot, removeTemporaries, rootPaths, runCli } from './testing/index.js';
import { externalTimeout } from './testing/external-timeout.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsx = createRequire(import.meta.url).resolve('tsx');
const registryUrl = pathToFileURL(path.join(repoRoot, 'src', 'registry.ts')).href;
const children: ChildProcess[] = [];

let root: string;
let lockDir: string;

beforeEach(async () => {
  ({ root } = await makeTestRoot());
  lockDir = path.join(rootPaths(root).configDir, 'repos.lock');
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  vi.restoreAllMocks();
  await removeTemporaries();
});

interface Exit {
  code: number | null;
  stdout: string;
  stderr: string;
}

function startNode(script: string, args: string[]): { child: ChildProcess; exit: Promise<Exit>; stdout: () => string } {
  const child = spawn(process.execPath, ['--import', tsx, '--input-type=module', '-e', script, '--', ...args], { cwd: repoRoot, env: process.env });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk) => (stdout += chunk));
  child.stderr!.on('data', (chunk) => (stderr += chunk));
  const exit = new Promise<Exit>((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
  return { child, exit, stdout: () => stdout };
}

async function waitFor(condition: () => Promise<boolean> | boolean, what: string, timeoutMs = externalTimeout(20_000)): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const exists = (file: string) => fs.access(file).then(() => true, () => false);

// Every child loads the module, announces itself, waits for the go file, then registers one repo and prints the result.
const REGISTER = `
  import fs from 'node:fs';
  const [moduleUrl, root, name, gitUrl, readyFile, goFile, ifAbsent] = process.argv.slice(1);
  const { addRepo } = await import(moduleUrl);
  fs.writeFileSync(readyFile, '');
  while (!fs.existsSync(goFile)) await new Promise((resolve) => setTimeout(resolve, 2));
  try {
    const result = await addRepo(root, name, { gitUrl, ...(ifAbsent === 'yes' ? { ifAbsent: true } : {}) });
    console.log(JSON.stringify({ ok: true, action: result.action ?? null }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, code: error.code }));
  }
`;

async function registerTogether(registrations: Array<{ name: string; gitUrl: string }>, ifAbsent = true): Promise<Array<{ ok: boolean; action?: string | null; code?: string }>> {
  const barrier = await makeTempDir('betty-registry-barrier-');
  const go = path.join(barrier, 'go');
  const runs = registrations.map((registration, index) =>
    startNode(REGISTER, [registryUrl, root, registration.name, registration.gitUrl, path.join(barrier, `ready-${index}`), go, ifAbsent ? 'yes' : 'no'])
  );
  await waitFor(async () => (await fs.readdir(barrier)).length >= registrations.length, 'every process to be ready', externalTimeout(60_000));
  await fs.writeFile(go, '');
  const exits = await Promise.all(runs.map((started) => started.exit));
  return exits.map((exit) => {
    expect(exit.code, exit.stderr).toBe(0);
    return JSON.parse(exit.stdout.trim().split('\n').pop()!);
  });
}

describe('repo add --if-absent', () => {
  it('registers twenty different names from twenty processes at once without losing one', async () => {
    const names = Array.from({ length: 20 }, (_, index) => `svc-${String(index).padStart(2, '0')}`);
    const results = await registerTogether(names.map((name) => ({ name, gitUrl: `git@example.local:team/${name}.git` })));
    expect(results.every((result) => result.ok && result.action === 'added')).toBe(true);
    const registry = await readRegistry(root);
    expect(Object.keys(registry.repos).sort()).toEqual(names);
    for (const name of names) expect(registry.repos[name].git_url).toBe(`git@example.local:team/${name}.git`);
    expect(await exists(lockDir)).toBe(false);
  }, externalTimeout(120_000));

  it('writes one name from ten processes once: one added, nine unchanged', async () => {
    const results = await registerTogether(Array.from({ length: 10 }, () => ({ name: 'same', gitUrl: 'git@example.local:team/same.git' })));
    expect(results.filter((result) => result.action === 'added')).toHaveLength(1);
    expect(results.filter((result) => result.action === 'unchanged')).toHaveLength(9);
    expect(Object.keys((await readRegistry(root)).repos)).toEqual(['same']);
  }, externalTimeout(120_000));

  it('lets one name with two git_urls win once, and tells the other process why it did not', async () => {
    const results = await registerTogether([
      { name: 'race', gitUrl: 'git@example.local:team/one.git' },
      { name: 'race', gitUrl: 'git@example.local:team/two.git' }
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, code: 'VALIDATION_ERROR' }]);
    expect(Object.keys((await readRegistry(root)).repos)).toEqual(['race']);
  }, externalTimeout(120_000));

  it('does not lose a registration to a scan that writes the registry at the same time', async () => {
    const sources = await makeTempDir('betty-registry-scan-');
    for (const name of ['scan-a', 'scan-b', 'scan-c']) await makeSourceRepo(sources, name);
    const names = Array.from({ length: 8 }, (_, index) => `svc-${index}`);
    const barrier = await makeTempDir('betty-registry-barrier-');
    const go = path.join(barrier, 'go');
    const scan = startNode(
      `
        import fs from 'node:fs';
        const [moduleUrl, root, dir, readyFile, goFile] = process.argv.slice(1);
        const { scanRepos } = await import(moduleUrl);
        fs.writeFileSync(readyFile, '');
        while (!fs.existsSync(goFile)) await new Promise((resolve) => setTimeout(resolve, 2));
        await scanRepos(root, dir, true);
      `,
      [registryUrl, root, sources, path.join(barrier, 'ready-scan'), go]
    );
    const adds = names.map((name, index) => startNode(REGISTER, [registryUrl, root, name, `git@example.local:team/${name}.git`, path.join(barrier, `ready-${index}`), go, 'yes']));
    await waitFor(async () => (await fs.readdir(barrier)).length >= names.length + 1, 'every process to be ready', externalTimeout(60_000));
    await fs.writeFile(go, '');
    for (const exit of await Promise.all([scan.exit, ...adds.map((started) => started.exit)])) expect(exit.code, exit.stderr).toBe(0);
    expect(Object.keys((await readRegistry(root)).repos).sort()).toEqual([...names, 'scan-a', 'scan-b', 'scan-c'].sort());
  }, externalTimeout(120_000));

  it('refuses another git_url without touching the registry, and names both addresses and the repo', async () => {
    await addRepo(root, 'svc', { gitUrl: 'git@example.local:team/svc.git', readOnly: true });
    const before = await fs.readFile(rootPaths(root).registry, 'utf8');
    await expect(addRepo(root, 'svc', { gitUrl: 'git@example.local:other/svc.git', ifAbsent: true })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Repo "svc" is already registered with a different git_url.',
      details: { repo: 'svc', registered_git_url: 'git@example.local:team/svc.git', requested_git_url: 'git@example.local:other/svc.git' }
    });
    expect(await fs.readFile(rootPaths(root).registry, 'utf8')).toBe(before);
  });

  it('treats a registered repo with the same git_url but another read-only or hooks setting as different', async () => {
    await addRepo(root, 'svc', { gitUrl: 'git@example.local:team/svc.git' });
    const before = await fs.readFile(rootPaths(root).registry, 'utf8');
    await expect(addRepo(root, 'svc', { gitUrl: 'git@example.local:team/svc.git', readOnly: true, hooks: false, ifAbsent: true })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'svc', differences: { read_only: { registered: false, requested: true }, hooks_disabled: { registered: false, requested: true } } }
    });
    await expect(addRepo(root, 'svc', { gitUrl: 'git@example.local:team/svc.git', hooks: false, ifAbsent: true })).rejects.toMatchObject({
      details: { differences: { hooks_disabled: { registered: false, requested: true } } }
    });
    expect(await fs.readFile(rootPaths(root).registry, 'utf8')).toBe(before);
  });

  it('reports a repo with no git_url on either side as unchanged, and one with a git_url against none as different', async () => {
    const local = await makeSourceRepo(await makeTempDir('betty-registry-local-'), 'local');
    git(['remote', 'add', 'origin', 'git@example.local:team/local.git'], local);
    await addRepo(root, 'plain', { gitUrl: 'git@example.local:team/plain.git' });
    await expect(addRepo(root, 'plain', { gitUrl: 'git@example.local:team/plain.git', ifAbsent: true })).resolves.toMatchObject({ action: 'unchanged', entry: { git_url: 'git@example.local:team/plain.git' } });
    // A local path with an origin registers that origin as git_url: the second call finds the same one.
    await expect(addRepo(root, 'local', { localPath: local, ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
    await expect(addRepo(root, 'local', { localPath: local, ifAbsent: true })).resolves.toMatchObject({ action: 'unchanged', entry: { git_url: 'git@example.local:team/local.git' } });
    const bare = await makeSourceRepo(await makeTempDir('betty-registry-local-'), 'bare');
    await expect(addRepo(root, 'plain', { localPath: bare, ifAbsent: true })).rejects.toMatchObject({
      details: { registered_git_url: 'git@example.local:team/plain.git', requested_git_url: null }
    });
    await writeRegistry(root, { repos: { nogit: { local_path: bare, source_preference: 'local-first', base_ref: 'main', read_only: false } } });
    await expect(addRepo(root, 'nogit', { localPath: bare, ifAbsent: true })).resolves.toMatchObject({ action: 'unchanged' });
    await expect(addRepo(root, 'nogit', { gitUrl: 'git@example.local:team/nogit.git', ifAbsent: true })).rejects.toMatchObject({
      details: { registered_git_url: null, requested_git_url: 'git@example.local:team/nogit.git' }
    });
    await expect(addRepo(root, 'nogit', { localPath: bare, readOnly: true, ifAbsent: true })).rejects.toMatchObject({
      details: { git_url: null, differences: { read_only: { registered: false, requested: true } } }
    });
  });

  it('compares the settings the caller gave explicitly, and only those', async () => {
    const url = 'git@example.local:team/svc.git';
    const local = await makeSourceRepo(await makeTempDir('betty-registry-local-'), 'local');
    await addRepo(root, 'svc', { gitUrl: url, baseRef: 'main', sourcePreference: 'git-url-first' });
    const before = await fs.readFile(rootPaths(root).registry, 'utf8');
    await expect(addRepo(root, 'svc', { gitUrl: url, baseRef: 'main', sourcePreference: 'git-url-first', ifAbsent: true })).resolves.toMatchObject({ action: 'unchanged' });
    await expect(addRepo(root, 'svc', { gitUrl: url, ifAbsent: true })).resolves.toMatchObject({ action: 'unchanged' });
    await expect(addRepo(root, 'svc', { gitUrl: url, baseRef: 'develop', ifAbsent: true })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Repo "svc" is already registered with different settings.',
      details: { repo: 'svc', git_url: url, differences: { base_ref: { registered: 'main', requested: 'develop' } } }
    });
    await expect(addRepo(root, 'svc', { gitUrl: url, sourcePreference: 'local-first', ifAbsent: true })).rejects.toMatchObject({
      details: { differences: { source_preference: { registered: 'git-url-first', requested: 'local-first' } } }
    });
    await expect(addRepo(root, 'svc', { gitUrl: url, localPath: local, baseRef: 'release', ifAbsent: true })).rejects.toMatchObject({
      details: { differences: { local_path: { registered: null, requested: local }, base_ref: { registered: 'main', requested: 'release' } } }
    });
    expect(await fs.readFile(rootPaths(root).registry, 'utf8')).toBe(before);
    const cli = await runCli(['repo', 'add', 'svc', '--git-url', url, '--base-ref', 'develop', '--if-absent', '--json'], { root });
    expect(cli.exitCode).toBe(1);
    expect(JSON.parse(cli.stderr).error.details.differences).toEqual({ base_ref: { registered: 'main', requested: 'develop' } });
  });

  it('compares git_url as written: another spelling of the same repository is another address', async () => {
    await addRepo(root, 'svc', { gitUrl: 'git@example.local:team/svc.git' });
    await expect(addRepo(root, 'svc', { gitUrl: 'https://example.local/team/svc.git', ifAbsent: true })).rejects.toMatchObject({
      details: { registered_git_url: 'git@example.local:team/svc.git', requested_git_url: 'https://example.local/team/svc.git' }
    });
  });

  it('overwrites a registered name without the flag, as it always did, and reports no action', async () => {
    await addRepo(root, 'svc', { gitUrl: 'git@example.local:team/old.git' });
    const result = await addRepo(root, 'svc', { gitUrl: 'git@example.local:team/new.git', readOnly: true });
    expect(result).toEqual({ repo: 'svc', entry: expect.objectContaining({ git_url: 'git@example.local:team/new.git', read_only: true }) });
    expect(result).not.toHaveProperty('action');
    expect((await readRegistry(root)).repos.svc.git_url).toBe('git@example.local:team/new.git');
  });

  it('is on the command line, with the action in the JSON result', async () => {
    const add = async (...args: string[]) => runCli(['repo', 'add', 'svc', '--git-url', 'git@example.local:team/svc.git', ...args, '--json'], { root });
    expect(JSON.parse((await add('--if-absent')).stdout).data).toMatchObject({ repo: 'svc', action: 'added' });
    expect(JSON.parse((await add('--if-absent')).stdout).data).toMatchObject({ repo: 'svc', action: 'unchanged' });
    expect(JSON.parse((await add()).stdout).data).not.toHaveProperty('action');
    const different = await runCli(['repo', 'add', 'svc', '--git-url', 'git@example.local:other/svc.git', '--if-absent', '--json'], { root });
    expect(different.exitCode).toBe(1);
    expect(JSON.parse(different.stderr).error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { repo: 'svc', registered_git_url: 'git@example.local:team/svc.git', requested_git_url: 'git@example.local:other/svc.git' }
    });
  });

  it('keeps the file format: it reads back with nothing but the fields an older version knows', async () => {
    await addRepo(root, 'svc', { gitUrl: 'git@example.local:team/svc.git', ifAbsent: true });
    await addRepo(root, 'quiet', { gitUrl: 'git@example.local:team/quiet.git', hooks: false, readOnly: true, ifAbsent: true });
    expect(await fs.readFile(rootPaths(root).registry, 'utf8')).toBe(
      [
        'repos:',
        '  svc:',
        '    git_url: git@example.local:team/svc.git',
        '    source_preference: local-first',
        '    read_only: false',
        '  quiet:',
        '    git_url: git@example.local:team/quiet.git',
        '    source_preference: local-first',
        '    read_only: true',
        '    hooks: false',
        ''
      ].join('\n')
    );
  });
});

describe('the registry lock', () => {
  it('is released when the work throws, and the next call goes through', async () => {
    await expect(withRegistryLock(root, async () => {
      expect(await exists(path.join(lockDir, 'owner'))).toBe(true);
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await exists(lockDir)).toBe(false);
    await expect(addRepo(root, 'svc', { gitUrl: 'git@example.local:team/svc.git', ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
  });

  it('is taken by init, by scan --write and by init --repo-dir, and gone afterwards', async () => {
    const sources = await makeTempDir('betty-registry-init-');
    await makeSourceRepo(sources, 'alpha');
    const fresh = await makeTempDir('betty-registry-fresh-');
    await initRoot(fresh, { repoDir: sources });
    expect(Object.keys((await readRegistry(fresh)).repos)).toEqual(['alpha']);
    await scanRepos(fresh, sources, true);
    expect(await exists(path.join(rootPaths(fresh).configDir, 'repos.lock'))).toBe(false);
  });

  it('is reclaimed by the next command when the process holding it was killed', async () => {
    const holder = startNode(
      `
        const { withRegistryLock } = await import(process.argv[1]);
        await withRegistryLock(process.argv[2], async () => { console.log('locked'); await new Promise((resolve) => setTimeout(resolve, 600000)); });
      `,
      [registryUrl, root]
    );
    await waitFor(() => holder.stdout().includes('locked'), 'the holder to take the lock', externalTimeout(60_000));
    const owner = (await fs.readFile(path.join(lockDir, 'owner'), 'utf8')).split('\n')[0];
    expect(Number(owner)).toBe(holder.child.pid);
    holder.child.kill('SIGKILL');
    await holder.exit;
    expect(await exists(lockDir)).toBe(true);
    await expect(addRepo(root, 'after-kill', { gitUrl: 'git@example.local:team/after-kill.git', ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
    expect(await exists(lockDir)).toBe(false);
  }, externalTimeout(120_000));

  it('is not taken from a live process: after ten seconds the command fails with BLOCKING_STATE naming the holder', async () => {
    const holder = startNode(
      `
        const { withRegistryLock } = await import(process.argv[1]);
        await withRegistryLock(process.argv[2], async () => { console.log('locked'); await new Promise((resolve) => setTimeout(resolve, 600000)); });
      `,
      [registryUrl, root]
    );
    await waitFor(() => holder.stdout().includes('locked'), 'the holder to take the lock', externalTimeout(60_000));
    const started = Date.now();
    const failure = await addRepo(root, 'blocked', { gitUrl: 'git@example.local:team/blocked.git', ifAbsent: true }).catch((error) => error);
    expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(failure).toMatchObject({
      code: 'BLOCKING_STATE',
      exitCode: 2,
      message: expect.stringContaining(lockDir),
      details: { lockDir, owner: { pid: holder.child.pid } }
    });
    expect(Object.keys((await readRegistry(root)).repos)).toEqual([]);
    holder.child.kill('SIGKILL');
  }, externalTimeout(60_000));

  it('is reclaimed when its owner file is older than five minutes, and when it has no owner file and is not new', async () => {
    await fs.mkdir(lockDir);
    await fs.writeFile(path.join(lockDir, 'owner'), `${process.pid}\n2000-01-01T00:00:00.000Z\n`);
    await expect(addRepo(root, 'aged', { gitUrl: 'git@example.local:team/aged.git', ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
    await fs.mkdir(lockDir);
    const longAgo = new Date(Date.now() - 3_600_000);
    await fs.utimes(lockDir, longAgo, longAgo);
    await expect(addRepo(root, 'ownerless', { gitUrl: 'git@example.local:team/ownerless.git', ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
  });

  it('leaves a lock directory that has no owner file yet alone until it is not new: its creator is about to write the file', async () => {
    await fs.mkdir(lockDir);
    let finished = false;
    const adding = addRepo(root, 'patient', { gitUrl: 'git@example.local:team/patient.git', ifAbsent: true }).then((result) => {
      finished = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(finished).toBe(false);
    expect(await exists(lockDir)).toBe(true);
    const longAgo = new Date(Date.now() - 3_600_000);
    await fs.utimes(lockDir, longAgo, longAgo);
    await expect(adding).resolves.toMatchObject({ action: 'added' });
  });

  it('goes on when the lock directory disappears while it looks at it', async () => {
    await fs.mkdir(lockDir);
    const stat = fs.stat;
    vi.spyOn(fs, 'stat').mockImplementationOnce(async (...args: Parameters<typeof fs.stat>) => {
      await fs.rm(lockDir, { recursive: true, force: true });
      return stat(...args);
    });
    await expect(addRepo(root, 'vanished', { gitUrl: 'git@example.local:team/vanished.git', ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
  });

  it('lets twelve processes that find the same dead holder reclaim it without two of them holding the lock', async () => {
    await fs.mkdir(lockDir);
    await fs.writeFile(path.join(lockDir, 'owner'), `99999999\n${new Date().toISOString()}\n`);
    const names = Array.from({ length: 12 }, (_, index) => `after-dead-${index}`);
    const results = await registerTogether(names.map((name) => ({ name, gitUrl: `git@example.local:team/${name}.git` })));
    expect(results.filter((result) => !(result.ok && result.action === 'added'))).toEqual([]);
    expect(Object.keys((await readRegistry(root)).repos).sort()).toEqual([...names].sort());
    expect((await fs.readdir(rootPaths(root).configDir)).filter((name) => name.startsWith('repos.lock'))).toEqual([]);
  }, externalTimeout(120_000));

  describe('when two processes reclaim a dead holder at once', () => {
    const leftovers = async () => (await fs.readdir(rootPaths(root).configDir)).filter((name) => name.startsWith('repos.lock'));
    const deadHolder = async () => {
      await fs.mkdir(lockDir);
      await fs.writeFile(path.join(lockDir, 'owner'), `99999999\n${new Date().toISOString()}\n`);
    };

    it('leaves a lock alone that another process reclaimed and took after it was judged stale, and waits for it', async () => {
      await deadHolder();
      const realMkdir = fs.mkdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fs, 'mkdir').mockImplementation((async (target: unknown, ...rest: unknown[]) => {
        // The first reaper to ask for the mutex finds the lock in the hands of a live process: the stale holder is gone.
        if (String(target) === `${lockDir}.reaper` && (await fs.readFile(path.join(lockDir, 'owner'), 'utf8')).startsWith('99999999')) {
          await fs.writeFile(path.join(lockDir, 'owner'), `${process.pid}\n${new Date().toISOString()}\n`);
          setTimeout(() => void fs.rm(lockDir, { recursive: true, force: true }), 400);
        }
        return realMkdir(target, ...rest);
      }) as never);
      const started = Date.now();
      await expect(addRepo(root, 'patient', { gitUrl: 'git@example.local:team/patient.git', ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      expect(await leftovers()).toEqual([]);
    });

    it('does not remove a lock without an owner file that was made new after it was judged abandoned', async () => {
      await fs.mkdir(lockDir);
      const longAgo = new Date(Date.now() - 3_600_000);
      await fs.utimes(lockDir, longAgo, longAgo);
      const realMkdir = fs.mkdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
      let reclaimed = false;
      vi.spyOn(fs, 'mkdir').mockImplementation((async (target: unknown, ...rest: unknown[]) => {
        // Another process reclaimed the abandoned lock and has just created its own: no owner file yet. Only once: the
        // release takes the same mutex later, when nobody else is around.
        if (String(target) === `${lockDir}.reaper` && !reclaimed) {
          reclaimed = true;
          await fs.rm(lockDir, { recursive: true, force: true });
          await realMkdir(lockDir);
          setTimeout(() => void fs.rm(lockDir, { recursive: true, force: true }), 400);
        }
        return realMkdir(target, ...rest);
      }) as never);
      const started = Date.now();
      await expect(addRepo(root, 'patient', { gitUrl: 'git@example.local:team/patient.git', ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      expect(await leftovers()).toEqual([]);
    });

    it('waits while another reaper holds the mutex, and goes on when it is done', async () => {
      await deadHolder();
      await fs.mkdir(`${lockDir}.reaper`);
      setTimeout(() => void fs.rm(`${lockDir}.reaper`, { recursive: true, force: true }), 300);
      await expect(addRepo(root, 'patient', { gitUrl: 'git@example.local:team/patient.git', ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
      expect(await leftovers()).toEqual([]);
    });

    it('forgets the mutex of a reaper that crashed', async () => {
      await deadHolder();
      await fs.mkdir(`${lockDir}.reaper`);
      const longAgo = new Date(Date.now() - 3_600_000);
      await fs.utimes(`${lockDir}.reaper`, longAgo, longAgo);
      await expect(addRepo(root, 'after-crash', { gitUrl: 'git@example.local:team/after-crash.git', ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
      expect(await leftovers()).toEqual([]);
    });

    it('goes on when the mutex disappears while it looks at it', async () => {
      await deadHolder();
      await fs.mkdir(`${lockDir}.reaper`);
      const stat = fs.stat;
      vi.spyOn(fs, 'stat').mockImplementationOnce(async (...args: Parameters<typeof fs.stat>) => {
        await fs.rm(`${lockDir}.reaper`, { recursive: true, force: true });
        return stat(...args);
      });
      await expect(addRepo(root, 'vanished', { gitUrl: 'git@example.local:team/vanished.git', ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
      expect(await leftovers()).toEqual([]);
    });
  });

  it('reclaims a lock whose live owner has held it for over 30 seconds (a reused pid), where a lock without a TTL of its own waits five minutes', async () => {
    await fs.mkdir(lockDir);
    await fs.writeFile(path.join(lockDir, 'owner'), `${process.pid}\n${new Date(Date.now() - 60_000).toISOString()}\n`);
    await expect(addRepo(root, 'reused', { gitUrl: 'git@example.local:team/reused.git', ifAbsent: true })).resolves.toMatchObject({ action: 'added' });
    const cacheLock = path.join(rootPaths(root).locks, 'busy.lock');
    await fs.mkdir(cacheLock);
    await fs.writeFile(path.join(cacheLock, 'owner'), `${process.pid}\n${new Date(Date.now() - 60_000).toISOString()}\n`);
    await expect(
      acquireDirLock(cacheLock, { timeoutMs: 100, pollMs: 10, timeoutError: () => new Error('still held') })
    ).rejects.toThrow('still held');
  });

  it('is shared by every writer of the file: a registry that was changed in between is read again, not overwritten', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => addRepo(root, `inproc-${index}`, { gitUrl: `git@example.local:team/inproc-${index}.git`, ifAbsent: true })));
    expect(results.map((result) => result.action)).toEqual(Array(12).fill('added'));
    expect(Object.keys((await readRegistry(root)).repos)).toHaveLength(12);
  });
});
