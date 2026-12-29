// `doctor` without a task: what is left over or damaged in the agent root, and that each command it gives does what it says.
import { spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireHookWorkspaceLock } from './hooks-lock.js';
import { hookStore } from './hooks-store.js';
import { initRoot } from './init.js';
import { manifestRelativePath } from './manifest.js';
import { doctorRoot, type LeftoverItem } from './root-doctor.js';
import { jsonSchemaDirectory, makeTempDir, removeTemporaries, rootPaths, runCli } from './testing/index.js';

const ajv = new Ajv2020({ allErrors: true, strict: false });
const schema = (name: string) => ajv.compile(JSON.parse(fsSync.readFileSync(path.join(jsonSchemaDirectory(), name), 'utf8')));
const [validate, validateGc] = [schema('root-doctor-result.schema.json'), schema('gc-result.schema.json')];

const runningAsRoot = process.getuid?.() === 0;
let base: string;
let root: string;
let tasks: string;
let archive: string;

beforeEach(async () => {
  base = await makeTempDir('betty-root-doctor-');
  // The commands have to quote this.
  root = path.join(base, "agent's root");
  await initRoot(root);
  ({ tasks, archive } = rootPaths(root));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTemporaries();
});

async function run(...args: string[]): Promise<{ code: number; data: any; error: any }> {
  const result = await runCli(['--json', ...args], { root });
  const { data, error } = JSON.parse(result.stdout || result.stderr);
  return { code: result.exitCode, data, error };
}

async function doctor(...args: string[]): Promise<any> {
  const { code, data } = await run('doctor', ...args);
  expect(code).toBe(0);
  expect(validate(data), JSON.stringify(validate.errors)).toBe(true);
  expect(data.root).toBe(root);
  return data;
}

async function files(directory: string, contents: Record<string, string>): Promise<string> {
  await fs.mkdir(directory, { recursive: true });
  for (const [file, content] of Object.entries(contents)) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), content);
  }
  return directory;
}

// Every entry below a directory with its type, mode, times and content.
async function snapshot(directory: string): Promise<string[]> {
  const entries: string[] = [];
  for (const name of (await fs.readdir(directory, { recursive: true })).sort()) {
    const target = path.join(directory, name);
    const stat = await fs.lstat(target, { bigint: true });
    entries.push([name, stat.mode, stat.mtimeNs, stat.ctimeNs, stat.isFile() ? await fs.readFile(target, 'utf8') : ''].join(' '));
  }
  return entries;
}

const shell = (command: string) => spawnSync('sh', ['-c', command], { encoding: 'utf8' });

// Runs a command that was given for the next step as it is, here without the root that `run` adds.
async function follow(command: string): Promise<{ code: number; data: any; error: any }> {
  const words = shell(`printf '%s\\n' ${command}`).stdout.trimEnd().split('\n');
  expect(words.shift()).toBe('betty');
  const result = await runCli(words);
  const { data, error } = JSON.parse(result.stdout || result.stderr);
  return { code: result.exitCode, data, error };
}

const gone = (target: string) => fs.lstat(target).then(() => false, () => true);

describe('doctor without a task', () => {
  it('finds nothing in a clean root, also without its directories, and --brief changes nothing', async () => {
    await run('start', 'fine');
    const none = { count: 0, items: [] };
    const data = await doctor();
    expect(data).toEqual({
      root, leftovers: none, withoutManifest: none, brokenManifests: none,
      notChecked: [
        { what: expect.any(String), nextCommand: expect.stringMatching(/^betty hooks locks --json --root '/) },
        { what: expect.any(String), nextCommand: expect.stringMatching(/^betty hooks prune --json --root '/) }
      ]
    });
    expect(await doctor('--brief')).toEqual(data);
    expect((await follow(data.notChecked[0].nextCommand)).data).toEqual({ locks: [] });
    expect((await follow(data.notChecked[1].nextCommand)).data).toMatchObject({ dryRun: true, pruned: [] });
    await fs.rm(tasks, { recursive: true });
    await fs.rm(archive, { recursive: true, force: true });
    expect(await doctor()).toEqual(data);
  });

  it('lists the leftovers as gc --dry-run does, with their age and what to do about each', async () => {
    const task = await files(path.join(tasks, 'task-a-11111111.terminating-1700000000000-aaaaaaaa'), { 'x.txt': 'x' });
    const plain = await files(path.join(archive, '22222222.terminating-1700000001000-bbbbbbbb'), { 'context/x.md': 'x' });
    const held = await files(path.join(archive, '33333333.terminating-1700000002000-cccccccc'), { 'context/x.md': 'x', 'protected-untracked/web/.env': 'A=1', 'task-files/draft.md': 'draft' });
    const locked = await files(path.join(archive, '44444444.terminating-by-hand'), { 'task-files/draft.md': 'draft' });
    const release = await acquireHookWorkspaceLock(root, '44444444', path.join(tasks, 'task-d-44444444'));
    const before = await snapshot(root);
    const { leftovers } = await doctor();
    expect(await snapshot(root)).toEqual(before);

    const { sentinels } = (await run('gc', '--dry-run')).data;
    expect(leftovers.items.map(({ since: _since, nextCommand: _next, ...sentinel }: LeftoverItem) => sentinel)).toEqual(sentinels);
    expect(validateGc({ dryRun: true, sentinels }), JSON.stringify(validateGc.errors)).toBe(true);
    const byPath = new Map<string, LeftoverItem>(leftovers.items.map((item: LeftoverItem) => [item.path, item]));
    expect(leftovers.count).toBe(4);
    expect([task, plain, held, locked].map((target) => byPath.get(target)!.since)).toEqual(['2023-11-14T22:13:20.000Z', '2023-11-14T22:13:21.000Z', '2023-11-14T22:13:22.000Z', null]);
    expect([task, plain, held, locked].map((target) => byPath.get(target)!.skipReason)).toEqual([null, null, 'holds-protected-files', 'task-locked']);

    // What gc leaves is looked at first, and nothing of that deletes anything.
    expect(shell(byPath.get(held)!.nextCommand).stdout.trimEnd().split('\n').sort()).toEqual([path.join(held, 'protected-untracked/web/.env'), path.join(held, 'task-files/draft.md')]);
    expect((await follow(byPath.get(locked)!.nextCommand)).data.locks).toMatchObject([{ taskId: '44444444', pid: process.pid }]);
    expect(await snapshot(root)).toEqual(before);
    for (const part of ['still being deleted in the background', 'deletes every entry with skipReason null', 'gc leaves the staging directories that hold protected files', 'A directory skipped as task-locked']) expect(leftovers.hint).toContain(part);

    expect(byPath.get(task)!.nextCommand).toBe(byPath.get(plain)!.nextCommand);
    expect(await follow(byPath.get(task)!.nextCommand)).toMatchObject({ code: 0, data: { reaped: [task, plain], skipped: expect.any(Array) } });
    expect(await Promise.all([task, plain, held, locked].map(gone))).toEqual([true, true, false, false]);
    await release();
    // With the lock gone, the commands in the hint say and do the rest, on this root.
    const hint = (await doctor()).leftovers.hint as string;
    expect(hint).not.toContain('deletes every entry with skipReason null');
    const [look, remove] = [...hint.matchAll(/`(betty [^`]+)`/g)].map((match) => match[1]!);
    expect((await follow(look!)).data.sentinels).toHaveLength(2);
    expect((await follow(remove!)).data.reaped).toHaveLength(2);
    expect((await doctor()).leftovers).toEqual({ count: 0, items: [] });
  });

  it('lists what an interrupted archive prune left as such, protected files and all', async () => {
    const { task } = (await run('start', 'done')).data;
    await run('end', task.id, '--execute', '--reclaim-sync');
    await files(path.join(archive, task.id), { 'task-files/draft.md': 'draft' });
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target).includes('.terminating-prune-')) throw Object.assign(new Error('interrupted'), { code: 'EBUSY' });
      await rm(target, options);
    });
    const { leftover } = (await run('archive', 'prune', task.id, '--execute', '--delete-protected')).error.details.failed[0];
    vi.restoreAllMocks();

    const { leftovers } = await doctor();
    expect(leftovers).toMatchObject({ count: 1, items: [{ path: leftover, kind: 'pruned-archive', holdsProtectedFiles: false, skipReason: null }] });
    expect(Math.abs(Date.now() - Date.parse(leftovers.items[0].since))).toBeLessThan(600_000);
    expect(leftovers.hint).toContain('with the kind pruned-archive of archives that an interrupted archive prune was deleting');
    // The user had asked for all of it to be deleted, so nothing has to be looked at first.
    expect(leftovers.hint).not.toContain('protected files');
    expect(await follow(leftovers.items[0].nextCommand)).toMatchObject({ code: 0, data: { reaped: [leftover], skipped: [] } });
    expect([await gone(leftover), (await doctor()).leftovers]).toEqual([true, { count: 0, items: [] }]);
  });

  it('lists the directories without a manifest, and deletes only an empty one', async () => {
    await run('start', 'fine');
    const empty = path.join(tasks, 'task-empty-11111111');
    await fs.mkdir(empty);
    const full = await files(path.join(tasks, "somebody's notes"), { 'sub/notes.md': 'text', ...Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`${String(index).padStart(2, '0')}.txt`, 'x'])) });
    const directories = path.join(tasks, 'task-half-22222222');
    await fs.mkdir(path.join(directories, 'repos'), { recursive: true });
    for (const target of [path.join(full, 'sub'), path.join(full, '03.txt'), full]) await fs.utimes(target, 1_700_000_000, 1_700_000_000);
    for (let index = 0; index < 11; index += 1) if (index !== 3) await fs.utimes(path.join(full, `${String(index).padStart(2, '0')}.txt`), 1_600_000_000, 1_600_000_000);
    // `ls` leaves these out as well, and they are no directories.
    await fs.symlink(full, path.join(tasks, 'task-link-33333333'));
    await fs.writeFile(path.join(tasks, 'file.txt'), 'x');

    const before = await snapshot(root);
    const { withoutManifest } = await doctor();
    expect(await snapshot(root)).toEqual(before);
    expect(withoutManifest).toMatchObject({ count: 3, hint: expect.stringContaining('delete it yourself') });
    const [first, second, third] = withoutManifest.items;
    expect(first).toEqual({
      path: full, empty: false, modifiedAt: '2023-11-14T22:13:20.000Z', entryCount: 12,
      entries: ['00.txt', '01.txt', '02.txt', '03.txt', '04.txt', '05.txt', '06.txt', '07.txt', '08.txt', '09.txt'], nextCommand: expect.any(String)
    });
    expect(second).toMatchObject({ path: empty, empty: true, entryCount: 0, entries: [] });
    expect(third).toMatchObject({ path: directories, empty: false, entryCount: 1, entries: ['repos'] });
    const listed = shell(first.nextCommand).stdout.trimEnd().split('\n');
    expect(listed).toHaveLength(12);
    expect(listed).toContain(path.join(full, 'sub/notes.md'));
    expect(shell(third.nextCommand)).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(await snapshot(root)).toEqual(before);
    expect(shell(second.nextCommand)).toMatchObject({ status: 0, stderr: '' });
    expect(await gone(empty)).toBe(true);
    expect((await doctor()).withoutManifest.count).toBe(2);
    // The same command after somebody has put a file there.
    await files(empty, { 'late.md': 'x' });
    expect(shell(second.nextCommand).status).not.toBe(0);
    expect(await gone(path.join(empty, 'late.md'))).toBe(false);
  });

  it('does not take a task that is being made for one without a manifest', async () => {
    const mkdir = fs.mkdir.bind(fs);
    const seen: unknown[] = [];
    vi.spyOn(fs, 'mkdir').mockImplementation((async (target: string, options: any) => {
      const made = await mkdir(target, options);
      if (path.basename(target) === 'quarantine') {
        seen.push(await gone(path.join(path.dirname(target), manifestRelativePath)), (await doctorRoot(root)).withoutManifest);
      }
      return made;
    }) as never);
    expect((await run('start', 'in-the-making')).code).toBe(0);
    vi.restoreAllMocks();
    expect(seen).toEqual([true, { count: 0, items: [] }]);

    // Locked by a process that has died: the task will not be finished. A lock of another slug says nothing about it.
    const left = path.join(tasks, 'task-in-pieces-11111111');
    await fs.mkdir(left);
    const releases = [await acquireHookWorkspaceLock(root, 'operation:in-pieces', left), await acquireHookWorkspaceLock(root, 'operation:in', left)];
    expect((await doctor()).withoutManifest.count).toBe(0);
    const locks = path.join(hookStore(root), 'workspace-locks');
    for (const file of await fs.readdir(locks)) {
      const owner = JSON.parse(await fs.readFile(path.join(locks, file), 'utf8'));
      if (owner.taskId === 'operation:in-pieces') await fs.writeFile(path.join(locks, file), JSON.stringify({ ...owner, pid: 2 ** 30 }));
    }
    expect((await doctor()).withoutManifest.items).toMatchObject([{ path: left, empty: true }]);
    for (const release of releases) await release();
  });

  it('leaves out what gets its manifest or goes away while it looks, and keeps a directory of which only a file goes away', async () => {
    const [finished, ended, changing] = ['task-a-11111111', 'task-b-22222222', 'task-c-33333333'].map((name) => path.join(tasks, name));
    for (const directory of [finished!, ended!]) await fs.mkdir(directory);
    await files(changing!, { 'short-lived.txt': 'x' });
    await fs.mkdir(path.join(hookStore(root), 'workspace-locks'), { recursive: true });
    const readdir = fs.readdir.bind(fs) as (target: string, options?: unknown) => Promise<string[]>;
    let listed = false;
    vi.spyOn(fs, 'readdir').mockImplementation((async (target: string, options?: unknown) => {
      // After the directories are listed, and before each is looked at.
      if (listed && path.basename(target) === 'workspace-locks') {
        await files(finished!, { [manifestRelativePath]: 'a: [1\n' });
        await fs.rmdir(ended!);
      }
      const names = await readdir(target, options);
      listed ||= target === tasks && options !== undefined;
      if (target === changing) await fs.rm(path.join(changing!, 'short-lived.txt'));
      return names;
    }) as never);
    const { withoutManifest } = await doctorRoot(root);
    expect(withoutManifest.items).toMatchObject([{ path: changing, entries: ['short-lived.txt'] }]);
    expect([await gone(ended!), await gone(path.join(finished!, manifestRelativePath))]).toEqual([true, false]);
  });

  it('lists the tasks whose manifest cannot be used, as ls does', async () => {
    await run('start', 'fine');
    const yaml = await files(path.join(tasks, 'task-yaml-11111111'), { [manifestRelativePath]: 'a: [1\n' });
    const newer = await files(path.join(tasks, 'task-newer-22222222'), { [manifestRelativePath]: 'schema_version: 99\n' });
    const { brokenManifests, withoutManifest } = await doctor();
    expect(withoutManifest.count).toBe(0);
    const listed = (await run('ls')).data.filter((entry: any) => entry.error);
    expect(brokenManifests.items.map((item: any) => [item.name, item.path, item.error.code, item.error.message, item.error.subcode]))
      .toEqual(listed.map((entry: any) => [entry.name, entry.root, entry.error.code, entry.error.message, entry.error.details.subcode]));
    expect(brokenManifests).toMatchObject({ count: 2, hint: expect.stringContaining('upgrade with `betty update apply --json`') });
    expect(new Set(brokenManifests.items.map((item: any) => item.error.subcode))).toEqual(new Set([undefined, 'unsupported-file-version']));
    for (const item of brokenManifests.items) {
      expect([yaml, newer]).toContain(item.path);
      expect(await follow(item.nextCommand)).toMatchObject({ code: 1, error: { message: 'Task doctor failed.', details: { checks: [{ check: 'file:context/manifest.yaml', state: 'error' }] } } });
    }
  });

  it.skipIf(runningAsRoot)('says what it cannot look into, and still looks at the rest', async () => {
    const closed = await files(path.join(tasks, 'task-closed-11111111'), { 'x.txt': 'x' });
    const context = await files(path.join(tasks, 'task-context-22222222'), { [manifestRelativePath]: 'a: [1\n' });
    const staging = await files(path.join(archive, '33333333.terminating-1700000000000-aaaaaaaa'), { 'x.txt': 'x' });
    const open = async (target: string, mode: number, look: () => Promise<void>) => {
      const { mode: before } = await fs.stat(target);
      await fs.chmod(target, mode);
      try { await look(); } finally { await fs.chmod(target, before & 0o7777); }
    };
    await open(closed, 0, () => open(path.join(context, 'context'), 0, () => open(staging, 0, async () => {
      const data = await doctor();
      expect(data.withoutManifest.items).toEqual([closed, context].map((target) => ({
        path: target, empty: null, modifiedAt: expect.stringMatching(/^\d{4}-/), entryCount: null, entries: [], error: expect.stringContaining('EACCES'), nextCommand: expect.stringMatching(/^ls -la '/)
      })));
      expect(shell(data.withoutManifest.items[0].nextCommand).stderr).toContain('denied');
      // It may hold protected files, and the command shows why that is not known.
      expect(data.leftovers.items).toMatchObject([{ path: staging, holdsProtectedFiles: true, skipReason: 'holds-protected-files' }]);
      expect(shell(data.leftovers.items[0].nextCommand).stderr).toContain('denied');
    })));
    await open(archive, 0, async () => {
      const data = await doctor();
      expect(data.leftovers).toEqual({ count: null, items: [], error: { code: 'UNEXPECTED_ERROR', message: expect.stringContaining('EACCES') } });
      expect(data).toMatchObject({ withoutManifest: { count: 1 }, brokenManifests: { count: 1 } });
    });
    await open(tasks, 0, async () => {
      const data = await doctor();
      for (const kind of ['leftovers', 'withoutManifest', 'brokenManifests']) expect(data[kind]).toMatchObject({ count: null, error: { message: expect.stringContaining('EACCES') } });
    });
    // The names can be read, and nothing about them.
    await open(tasks, 0o444, async () => {
      expect((await doctor()).withoutManifest.items).toMatchObject([{ path: closed, empty: null, modifiedAt: null }, { path: context, empty: null, modifiedAt: null }]);
    });
    // Nothing in the root can be looked up, which must not look like a root without findings.
    await open(root, 0o444, async () => {
      expect(await run('doctor')).toMatchObject({ code: 3, error: { code: 'CONFIG_ERROR', message: 'The agent root cannot be read.', details: { root, reason: expect.stringContaining('EACCES') } } });
    });
  });

  it('fails for a root that is not there, and for the options of a repair', async () => {
    await fs.rm(root, { recursive: true });
    expect(await run('doctor')).toMatchObject({ code: 3, error: { code: 'CONFIG_ERROR', hint: expect.stringContaining('`betty init --json`'), details: { root, reason: expect.stringContaining('ENOENT') } } });
    await fs.writeFile(root, 'x');
    expect(await run('doctor')).toMatchObject({ code: 3, error: { code: 'CONFIG_ERROR', details: { reason: expect.stringContaining('ENOTDIR') } } });
    for (const options of [['--repair'], ['--dry-run'], ['--execute'], ['--repair', '--dry-run'], ['--repair', '--execute']]) {
      expect(await run('doctor', ...options), options.join(' ')).toMatchObject({ code: 1, error: { code: 'VALIDATION_ERROR', message: 'Doctor without a task repairs nothing.' } });
    }
    // An empty name is a name, for example of a variable that is not set.
    expect(await run('doctor', '')).toMatchObject({ code: 3, error: { message: 'Task argument is required.' } });
  });
});
