// `archive prune` deletes for good. Most of what is tested here is what it does not delete.
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pruneArchives } from './archive-prune.js';
import { acquireHookWorkspaceLock, listHookLocks } from './hooks-lock.js';
import { publishHookOperation, type HookOperation } from './hooks-operation-store.js';
import { listHookRuns, newHookId, readRun, saveRun } from './hooks-store.js';
import { manifestRelativePath, readManifest, writeManifest } from './manifest.js';
import { reapTerminating } from './reclaim.js';
import { externalTimeout } from './testing/external-timeout.js';
import { jsonSchemaDirectory, makeTempDir, runCli } from './testing/index.js';

const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
for (const file of readdirSync(jsonSchemaDirectory()).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
}
const schema = ajv.getSchema('archive-prune-result.schema.json')!;

let base = '';
let root = '';
const children: ChildProcess[] = [];
const archiveOf = (id: string) => path.join(root, 'archive', id);
const PROTECTED = {
  unpushed: 'unpushed/web.bundle',
  'protected-untracked': 'protected-untracked/web/.env.local',
  'task-files': 'task-files/draft.md',
  'restore-points': 'context/restore-points/web/20260101T000000000Z-aaaaaaaa/restore-point.json'
};

async function run(...args: string[]): Promise<{ code: number; data: any; error: any }> {
  const { stdout, stderr, exitCode } = await runCli(['--json', ...args], { root });
  const envelope = JSON.parse(stdout || stderr);
  if (exitCode === 0 && envelope.command === 'archive prune') expect(schema(envelope), JSON.stringify(schema.errors)).toBe(true);
  return { code: exitCode, data: envelope.data, error: envelope.error };
}
async function ok(...args: string[]): Promise<any> {
  const { code, data, error } = await run(...args);
  expect(code, JSON.stringify(error)).toBe(0);
  return data;
}
const prune = (...args: string[]) => run('archive', 'prune', ...args);
async function put(directory: string, files: Record<string, string>): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), text);
  }
}
const manifestOf = (id: string, slug: string) => ({
  schema_version: 3 as const, task: { id, slug, workspace_name: null, created_at: '2026-10-01T00:00:00.000Z' }, defaults: { freshness_window_seconds: 300 }, repos: {}
});
async function archive(id: string, slug = `task-of-${id}`, files: Record<string, string> = {}): Promise<string> {
  await writeManifest(archiveOf(id), manifestOf(id, slug));
  await put(archiveOf(id), { 'context/current-task.md': 'state\n', ...files });
  await fs.appendFile(path.join(root, 'archive', 'index.jsonl'), `${JSON.stringify({ endedAt: '2026-10-02T00:00:00.000Z', id, slug, archiveRoot: archiveOf(id), taskRoot: path.join(root, 'tasks', `task-${slug}-${id}`), repos: [] })}\n`);
  return archiveOf(id);
}
/** The content, the modification time and the inode of everything below `directory`; links are not followed. */
async function snapshot(directory: string): Promise<Record<string, string>> {
  const seen: Record<string, string> = {};
  for (const name of ['', ...(await fs.readdir(directory, { recursive: true }))].sort()) {
    const target = path.join(directory, name);
    const stat = await fs.lstat(target, { bigint: true });
    seen[name] = `${stat.mtimeNs} ${stat.ino} ${stat.isFile() ? crypto.createHash('sha256').update(await fs.readFile(target)).digest('hex') : ''}`;
  }
  return seen;
}
const there = (target: string) => fs.lstat(target).then(() => true, () => false);
const reasons = (error: any) => error.details.problems.map((problem: any) => problem.reason);
/** Refused with and without every option, and nothing changes. */
async function expectRefused(input: string | string[], expected: string[], keep = root): Promise<any> {
  const before = await snapshot(keep);
  let error: any;
  for (const options of [[], ['--execute'], ['--execute', '--delete-protected']]) {
    const result = await prune(...[input].flat(), ...options);
    expect(result.code, `${input} ${options}`).not.toBe(0);
    expect(reasons(result.error), `${input} ${options}`).toEqual(expected);
    error = result.error;
  }
  expect(await snapshot(keep)).toEqual(before);
  return error;
}
async function process_(script: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  await new Promise((resolve) => child.stdout!.once('data', resolve));
  return child;
}

beforeEach(async () => {
  base = await makeTempDir('betty-prune-');
  root = path.join(base, 'root');
  await fs.mkdir(path.join(base, 'config'));
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await ok('init');
  await fs.mkdir(path.join(root, 'archive'), { recursive: true });
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('archive prune', () => {
  it('previews without a change, and deletes the named archives with --execute, each once', async () => {
    for (const id of ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee']) await archive(id);
    const names = ['aaaaaaaa', 'task-task-of-bbbbbbbb-bbbbbbbb', path.join(root, 'tasks', 'task-task-of-cccccccc-cccccccc'), `${archiveOf('dddddddd')}/`, 'aaaaaaaa', archiveOf('aaaaaaaa')];
    const before = await snapshot(root);
    const preview = await ok('archive', 'prune', ...names);
    expect(await snapshot(root)).toEqual(before);
    expect(preview).toMatchObject({ dryRun: true, archives: ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd'].map((id) => ({ id, archiveRoot: archiveOf(id), protected: [], requires: [], size: { files: 2, truncated: false } })) });

    expect(await ok('archive', 'prune', ...names, '--execute')).toEqual({ ...preview, dryRun: false, removed: ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd'] });
    expect((await fs.readdir(path.join(root, 'archive'))).sort()).toEqual(['eeeeeeee', 'index.jsonl']);
    // The index keeps its lines, so a deleted archive can still be told from one that never was.
    expect(Object.entries(await snapshot(path.join(root, 'archive'))).find(([name]) => name === 'index.jsonl')![1]).toBe(before['archive/index.jsonl']);
    expect((await run('archive', 'show', 'aaaaaaaa')).error.hint).toContain('its archive has been deleted since');
    expect((await prune('aaaaaaaa')).error.details.problems).toEqual([{ input: 'aaaaaaaa', reason: 'not-found', message: 'The archive of this task has been deleted already.', subcode: 'task-not-found', retryable: false }]);
    expect(await listHookLocks(root)).toEqual([]);
  });

  it('requires names, and takes only those that mean one archive for good', async () => {
    await archive('aaaaaaaa', 'demo');
    await archive('bbbbbbbb', 'demo');
    await archive('cccccccc', 'single');
    for (const options of [[], ['--execute'], ['--execute', '--delete-protected']]) {
      expect((await prune(...options)).error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'archive prune requires the archives to delete.' });
    }
    expect((await prune('--all')).error).toMatchObject({ code: 'VALIDATION_ERROR', details: { subcode: 'unknown-option' } });
    const slug = await expectRefused(['demo', 'single', path.join(root, 'tasks', 'single')], ['slug', 'slug', 'slug']);
    expect(slug).toMatchObject({ code: 'VALIDATION_ERROR', details: { problems: [{ input: 'demo', ids: ['aaaaaaaa', 'bbbbbbbb'] }, { input: 'single', ids: ['cccccccc'] }, { ids: ['cccccccc'] }] } });
    expect((await expectRefused([path.join(root, 'tasks/task-demo-aaaaaaaa/context'), path.join(archiveOf('aaaaaaaa'), 'context/current-task.md')], ['inside-path', 'inside-path'])).details.problems[0].ids).toEqual(['aaaaaaaa']);
    await fs.writeFile(path.join(root, 'archive', 'note.md'), 'x');
    await expectRefused(['..', '.', '', '/', 'nothing', 'index.jsonl', 'note.md', 'task-other-aaaaaaaa', path.join(root, 'archive'), path.join(root, 'tasks'), root, '../tasks/x', path.join(root, 'archive', '..', 'tasks')], Array(13).fill('not-found'));
  });

  it('takes a path outside of the root only when nothing of the former root is left there', async () => {
    await archive('aaaaaaaa', 'demo');
    const [one, two] = [root, path.join(base, 'two')];
    const former = path.join(one, 'tasks', 'task-demo-aaaaaaaa');
    await fs.cp(one, two, { recursive: true });
    root = two;
    const inOne = `This is a path in another agent root, ${one}, which is still there. To delete something in that root, pass it as --root. To delete ${archiveOf('aaaaaaaa')}, pass its id.`;
    for (const input of [path.join(one, 'archive', 'aaaaaaaa'), path.join(one, 'archive', 'aaaaaaaa', 'context'), former, path.join(former, 'context/x.md')]) {
      const error = await expectRefused(input, ['path-elsewhere'], base);
      expect(error, input).toMatchObject({ code: 'VALIDATION_ERROR', details: { problems: [{ input, ids: ['aaaaaaaa'], message: inOne }] } });
    }
    await fs.mkdir(former);
    await expectRefused(former, ['path-elsewhere'], base);
    await fs.rmdir(former);
    // Also when the archive in the other root is gone, as after the same command for that root.
    await fs.rm(path.join(one, 'archive', 'aaaaaaaa'), { recursive: true });
    await expectRefused([former, path.join(one, 'archive', 'aaaaaaaa')], ['path-elsewhere', 'path-elsewhere'], base);

    // Something at the path alone is enough, and so is what cannot be looked at.
    await fs.rename(one, path.join(base, 'three'));
    const stat = fs.stat.bind(fs);
    const spy = vi.spyOn(fs, 'stat').mockImplementation((async (target: string, options: any) => {
      if (target === one) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return stat(target, options);
    }) as never);
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementation((async (target: string, options: any) => {
      if (target === one) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return lstat(target, options);
    }) as never);
    expect((await prune(former, '--execute')).error.details.problems).toMatchObject([{ reason: 'path-elsewhere', message: expect.stringContaining('cannot be looked up whether this leads to something else (denied)') }]);
    spy.mockRestore();
    vi.restoreAllMocks();
    await fs.symlink('/nowhere', one);
    await expectRefused(former, ['path-elsewhere'], base);
    await fs.rm(one);
    // Now the root really has moved, and the rest is as after a move.
    expect((await ok('archive', 'prune', former, '--execute')).removed).toEqual(['aaaaaaaa']);
    expect(await there(archiveOf('aaaaaaaa'))).toBe(false);
  });

  it('takes a path as the system does, and no name that leads to something else where the command runs', async () => {
    const dir = await archive('aaaaaaaa', 'demo');
    await archive('bbbbbbbb', 'other');
    const copy = path.join(base, 'backup');
    await fs.cp(path.join(root, 'archive'), copy, { recursive: true });
    // As text both are archive/aaaaaaaa, but the links lead out of the root first.
    await fs.symlink(path.join(copy, 'aaaaaaaa', 'context'), path.join(dir, 'context', 'link'));
    const nowhere = `${dir}/context/link/../../../aaaaaaaa`;
    expect(path.resolve(nowhere)).toBe(dir);
    expect((await expectRefused(nowhere, ['path-elsewhere'], base)).details.problems[0].message).toContain('This path does not lead to the archive.');
    await fs.symlink(path.join(copy, 'bbbbbbbb'), path.join(root, 'archive', 'other'));
    const toCopy = `${root}/archive/other/../aaaaaaaa`;
    expect(path.resolve(toCopy)).toBe(dir);
    expect((await expectRefused(toCopy, ['path-elsewhere'], base)).details.problems[0].message).toContain(`This leads to something else, ${path.join(copy, 'aaaaaaaa')}.`);

    // A worker cannot change its directory, so the name is looked up as if the command ran in the copy.
    for (const lookup of ['stat', 'realpath'] as const) {
      const real = fs[lookup].bind(fs) as (target: string, options: any) => Promise<any>;
      vi.spyOn(fs, lookup).mockImplementation((async (target: string, options: any) => real(target === 'aaaaaaaa' ? path.join(copy, target) : target, options)) as never);
    }
    const plain = await expectRefused('aaaaaaaa', ['path-elsewhere'], base);
    expect(plain.details.problems[0].message).toContain('pass its id in another working directory.');
    vi.restoreAllMocks();
    expect((await ok('archive', 'prune', 'aaaaaaaa', '--execute')).removed).toEqual(['aaaaaaaa']);
    expect(await there(path.join(copy, 'aaaaaaaa'))).toBe(true);
  });

  it('takes no path without the id of the task in it, whatever the index says', async () => {
    await archive('aaaaaaaa', 'demo');
    await fs.appendFile(path.join(root, 'archive', 'index.jsonl'), `${JSON.stringify({ endedAt: '2026-10-05T00:00:00.000Z', id: 'aaaaaaaa', slug: 'demo', archiveRoot: '/gone/archive/99999999', taskRoot: '/gone/tasks/task-demo-99999999' })}\n`);
    const inTasks = path.join(root, 'tasks', 'aaaaaaaa');
    const error = await expectRefused(['/gone/tasks/task-demo-99999999', '/gone/archive/99999999', inTasks, ' aaaaaaaa'], Array(4).fill('not-found'));
    expect(error.details.problems[0]).toMatchObject({ ids: ['aaaaaaaa'], message: expect.stringContaining('Pass the id.') });
    await fs.mkdir(inTasks);
    await expectRefused(inTasks, ['not-found']);
  });

  it.each(Object.entries(PROTECTED))('deletes an archive with %s only with --delete-protected', async (kind, file) => {
    const dir = await archive('aaaaaaaa', 'demo', { [file]: 'x' });
    const directory = kind === 'restore-points' ? path.join(dir, 'context/restore-points') : path.join(dir, kind);
    const content = { kind, path: directory, files: 1, ...(kind === 'unpushed' ? { items: [path.join(dir, file)] } : kind === 'restore-points' ? { items: [path.dirname(path.join(dir, file))] } : {}) };
    expect((await ok('archive', 'prune', 'aaaaaaaa')).archives).toMatchObject([{ protected: [content], requires: ['--delete-protected'] }]);
    const before = await snapshot(root);
    const { code, error } = await prune('aaaaaaaa', '--execute');
    expect(await snapshot(root)).toEqual(before);
    expect(code).toBe(2);
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', hint: expect.stringContaining('--delete-protected'), details: { problems: [{ id: 'aaaaaaaa', reason: 'requires-delete-protected', protected: [content] }] } });
    expect(error.details).not.toHaveProperty('subcode');
    expect((await ok('archive', 'prune', 'aaaaaaaa', '--execute', '--delete-protected')).removed).toEqual(['aaaaaaaa']);
    expect(await there(dir)).toBe(false);
  });

  it('counts what it cannot look into as protected, and does not say how many files there are', async () => {
    const dir = await archive('aaaaaaaa', 'demo');
    await fs.symlink('/nowhere', path.join(dir, 'task-files'));
    expect((await ok('archive', 'prune', 'aaaaaaaa')).archives[0].protected).toEqual([{ kind: 'task-files', path: path.join(dir, 'task-files'), files: null }]);
    await fs.rm(path.join(dir, 'task-files'));
    if (process.getuid!() !== 0) {
      await put(dir, { 'unpushed/web.bundle': 'x' });
      await fs.chmod(path.join(dir, 'unpushed'), 0o000);
      expect((await ok('archive', 'prune', 'aaaaaaaa')).archives[0].protected).toEqual([{ kind: 'unpushed', path: path.join(dir, 'unpushed'), files: null, items: [] }]);
      expect(reasons((await prune('aaaaaaaa', '--execute')).error)).toEqual(['requires-delete-protected']);
      expect((await ok('archive', 'prune', 'aaaaaaaa', '--execute', '--delete-protected')).removed).toEqual(['aaaaaaaa']);
      expect(await there(dir)).toBe(false);
    }
  });

  it('checks everything first: one problem keeps every archive, and all problems are listed', async () => {
    await archive('aaaaaaaa');
    await archive('bbbbbbbb', 'demo', { 'task-files/a.md': 'x' });
    await fs.mkdir(archiveOf('by-hand'));
    const before = await snapshot(root);
    const { error } = await prune('aaaaaaaa', 'bbbbbbbb', 'by-hand', 'nothing', '--execute');
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'The archives to delete are not valid.', details: { problems: [{ input: 'nothing', reason: 'not-found' }, { id: 'bbbbbbbb', reason: 'requires-delete-protected' }, { id: 'by-hand', reason: 'no-manifest' }] } });
    expect(reasons((await prune('aaaaaaaa', 'bbbbbbbb', '--execute')).error)).toEqual(['requires-delete-protected']);
    expect(await snapshot(root)).toEqual(before);
  });
});

describe('what is no archive of a task in archive/', () => {
  it('is refused with every option: links, other directories, manifests that prove nothing', async () => {
    const outside = path.join(base, 'outside');
    await writeManifest(path.join(outside, 'aaaaaaaa'), manifestOf('aaaaaaaa', 'demo'));
    await fs.symlink(path.join(outside, 'aaaaaaaa'), archiveOf('aaaaaaaa'));
    await writeManifest(path.join(root, 'tasks', 'task-live-bbbbbbbb'), manifestOf('bbbbbbbb', 'live'));
    await fs.symlink(path.join(root, 'tasks', 'task-live-bbbbbbbb'), archiveOf('bbbbbbbb'));
    await fs.mkdir(archiveOf('cccccccc'));
    await writeManifest(archiveOf('dddddddd'), manifestOf('99999999', 'demo'));
    await put(archiveOf('eeeeeeee'), { [manifestRelativePath]: 'task: [\n' });
    // `archive ls` shows a linked archive, because its files can be reached there.
    expect((await ok('archive', 'ls')).archives.map(({ id }: any) => id)).toContain('aaaaaaaa');
    const error = await expectRefused(['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee'], ['not-in-archive', 'not-in-archive', 'no-manifest', 'id-mismatch', 'manifest-unreadable'], base);
    expect(error.details.problems).toMatchObject([{}, {}, {}, { manifestId: '99999999' }, { error: { code: 'CONFIG_ERROR' } }]);
    await expectRefused(path.join(outside, 'aaaaaaaa'), ['not-found'], base);
  });

  it('is never reached through an archive: a link in it goes, what it points to stays', async () => {
    const outside = path.join(base, 'outside');
    await put(outside, { 'keep.txt': 'keep', 'deep/keep.txt': 'keep' });
    const dir = await archive('aaaaaaaa');
    await fs.symlink(outside, path.join(dir, 'context', 'linked'));
    await fs.symlink(path.join(outside, 'keep.txt'), path.join(dir, 'linked.txt'));
    await fs.symlink('../../tasks', path.join(dir, 'tasks'));
    const before = await snapshot(outside);
    expect((await ok('archive', 'prune', 'aaaaaaaa', '--execute')).removed).toEqual(['aaaaaaaa']);
    expect(await there(dir)).toBe(false);
    expect(await snapshot(outside)).toEqual(before);
    expect(await there(path.join(root, 'tasks'))).toBe(true);
  });

  it('does not include archive/ on another disk, reached through a link', async () => {
    await archive('aaaaaaaa');
    const disk = path.join(base, 'disk');
    await fs.rename(path.join(root, 'archive'), disk);
    await fs.symlink(disk, path.join(root, 'archive'));
    expect((await ok('archive', 'prune', path.join(disk, 'aaaaaaaa'), '--execute')).removed).toEqual(['aaaaaaaa']);
    expect(await fs.readdir(disk)).toEqual(['index.jsonl']);
  });
});

describe('an archive that something still works on', () => {
  it('is refused while a task with its id is in tasks/, whatever its manifest or directory name say', async () => {
    await archive('aaaaaaaa', 'demo');
    const taskRoot = path.join(root, 'tasks', 'task-demo-aaaaaaaa');
    await writeManifest(taskRoot, manifestOf('aaaaaaaa', 'demo'));
    expect((await expectRefused('aaaaaaaa', ['task-active'])).details.problems[0]).toMatchObject({ taskRoot });
    // Its path names the active task, which is a better reason than that something is there.
    await expectRefused(taskRoot, ['task-active']);
    await fs.writeFile(path.join(taskRoot, manifestRelativePath), 'task: [\n');
    await expectRefused('aaaaaaaa', ['task-active']);
    await fs.rm(taskRoot, { recursive: true });
    await writeManifest(path.join(root, 'tasks', 'renamed'), manifestOf('aaaaaaaa', 'demo'));
    expect((await expectRefused('aaaaaaaa', ['task-active']))).toMatchObject({ code: 'BLOCKING_STATE' });
    await fs.rename(path.join(root, 'tasks', 'renamed'), `${taskRoot}.terminating-1-2`);
    await writeManifest(path.join(root, 'tasks', 'task-other-bbbbbbbb'), manifestOf('bbbbbbbb', 'other'));
    await put(path.join(root, 'tasks', 'task-broken-cccccccc'), { [manifestRelativePath]: 'task: [\n' });
    expect((await ok('archive', 'prune', 'aaaaaaaa', '--execute')).removed).toEqual(['aaaaaaaa']);
    await archive('dddddddd');
    await fs.rm(path.join(root, 'tasks'), { recursive: true });
    expect((await ok('archive', 'prune', 'dddddddd')).archives).toHaveLength(1);
  });

  it.each([['the operation lock', 'operation:demo'], ['the workspace lock', 'aaaaaaaa']])('is refused while a running process holds %s, and only then', async (_label, lock) => {
    const dir = await archive('aaaaaaaa', 'demo');
    const others = [await acquireHookWorkspaceLock(root, 'operation:other', dir), await acquireHookWorkspaceLock(root, 'bbbbbbbb', dir)];
    const release = await acquireHookWorkspaceLock(root, lock, dir);
    expect((await expectRefused('aaaaaaaa', ['lock-held'])).details).toMatchObject({ subcode: 'lock-held', retryable: true, problems: [{ pid: process.pid }] });
    await release();
    expect((await ok('archive', 'prune', 'aaaaaaaa', '--execute')).removed).toEqual(['aaaaaaaa']);
    for (const free of others) await free();
  });

  it('is deleted although a process that is gone left its locks', async () => {
    const dir = await archive('aaaaaaaa', 'demo');
    for (const lock of ['operation:demo', 'aaaaaaaa']) await acquireHookWorkspaceLock(root, lock, dir);
    const locks = path.join(root, 'hook-runs', 'workspace-locks');
    for (const name of await fs.readdir(locks)) await fs.writeFile(path.join(locks, name), (await fs.readFile(path.join(locks, name), 'utf8')).replace(`"pid": ${process.pid}`, `"pid": ${2 ** 30}`));
    expect((await ok('archive', 'prune', 'aaaaaaaa')).archives).toHaveLength(1);
    expect((await ok('archive', 'prune', 'aaaaaaaa', '--execute')).removed).toEqual(['aaaaaaaa']);
    expect(await listHookLocks(root)).toEqual([]);
  });

  it('is refused while the process of the end that wrote it is there, which logs into it after its locks', async () => {
    const dir = await archive('aaaaaaaa', 'demo');
    const { pid } = await process_('console.log(1); setInterval(() => {}, 1000)');
    const operation = async (values: Partial<HookOperation>, id = 'aaaaaaaa') => publishHookOperation(root, {
      schemaVersion: 1, id: newHookId(), kind: 'destroy', taskRoot: dir, manifest: manifestOf(id, 'demo'), input: {}, status: 'succeeded', phase: 'after', events: {}, result: null, failure: null, pid: pid!, createdAt: '', updatedAt: '', ...values
    });
    await operation({});
    expect((await expectRefused('aaaaaaaa', ['lock-held'])).details).toMatchObject({ retryable: true, problems: [{ pid }] });
    // An operation of another task with the slug, one of this process, an old one, and a damaged record say nothing.
    for (const other of [() => operation({}, 'bbbbbbbb'), () => operation({ pid: process.pid }), async () => {
      await operation({});
      const directory = path.join(root, 'hook-runs', 'operations');
      for (const name of await fs.readdir(directory)) {
        const record = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
        await fs.writeFile(path.join(directory, name), JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 61_000).toISOString() }));
      }
    }, async () => {
      await operation({});
      await fs.rm(path.join(root, 'hook-runs', 'operations'), { recursive: true });
    }, async () => {
      const directory = path.join(root, 'hook-runs', 'active-operations');
      for (const name of await fs.readdir(directory)) await fs.writeFile(path.join(directory, name), '{');
    }]) {
      await other();
      expect((await ok('archive', 'prune', 'aaaaaaaa')).archives).toHaveLength(1);
    }
  });

  it('is refused while a Hook of the task runs or has an outcome that nobody has looked at', async () => {
    const [config, gate] = [path.join(base, 'config'), path.join(base, 'gate')];
    await fs.writeFile(path.join(config, 'wait.mjs'), "import fs from 'node:fs';\nwhile (!fs.existsSync(process.argv[2])) await new Promise((resolve) => setTimeout(resolve, 20));\n");
    await fs.writeFile(path.join(config, 'hooks.json'), JSON.stringify({ schema_version: 1, hooks: [{ id: 'report', enabled: true, events: ['workspace.destroy.after'], script: 'wait.mjs', interpreter: process.execPath, args: [gate], mode: 'async' }] }));
    const { task } = await ok('start', 'demo');
    try {
      await ok('end', 'demo', '--execute', '--reclaim-sync');
      const [run_] = await listHookRuns(root, task.id);
      for (const options of [[], ['--execute', '--delete-protected']]) {
        const { error } = await prune(task.id, ...options);
        expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { subcode: 'hook-running', retryable: true, problems: [{ reason: 'hook-running', runIds: [run_!.id], message: expect.stringContaining('hooks wait') }] } });
      }
      const release = await acquireHookWorkspaceLock(root, 'operation:demo', archiveOf(task.id));
      expect((await prune(task.id)).error.details).toMatchObject({ subcode: 'lock-held', retryable: true, problems: [{ reason: 'lock-held' }, { reason: 'hook-running' }] });
      expect((await prune(task.id, 'nothing')).error.details).not.toHaveProperty('retryable');
      await release();
    } finally {
      await fs.writeFile(gate, '');
    }
    await vi.waitFor(async () => expect((await listHookRuns(root, task.id)).map(({ status }) => status)).toEqual(['succeeded']), { timeout: externalTimeout(20_000) });
    const [finished] = await listHookRuns(root, task.id);
    await saveRun(root, { ...await readRun(root, finished!.id), status: 'unknown' });
    expect((await prune(task.id)).error.details).toMatchObject({ subcode: 'hook-running', retryable: false, problems: [{ message: expect.stringContaining('hooks resolve') }] });
    await saveRun(root, { ...await readRun(root, finished!.id), status: 'abandoned' });
    expect((await ok('archive', 'prune', task.id, '--execute')).removed).toEqual([task.id]);
    // The records of its Hooks are for `hooks prune`.
    expect(await listHookRuns(root, task.id)).toHaveLength(1);
  }, externalTimeout(40_000));

  it('is looked at again under its locks before it goes, and what fails does not keep the others', async () => {
    const first = await archive('aaaaaaaa', 'one');
    await archive('bbbbbbbb', 'two');
    await archive('cccccccc', 'three');
    const link = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      await put(first, { 'task-files/late.md': 'x' });
      await link(from, to);
    });
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target).includes('bbbbbbbb.terminating-prune-')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      await rm(target, options);
    });
    const { code, error } = await prune('aaaaaaaa', 'bbbbbbbb', 'cccccccc', '--execute');
    vi.restoreAllMocks();
    expect(code).toBe(2);
    expect(error).toMatchObject({
      code: 'BLOCKING_STATE', message: 'archive prune --execute: 2 of 3 archives could not be deleted (aaaaaaaa, bbbbbbbb); error.details holds the whole result.',
      details: {
        dryRun: false, archives: [{ id: 'aaaaaaaa' }, { id: 'bbbbbbbb' }, { id: 'cccccccc' }], removed: ['cccccccc'],
        failed: [
          { id: 'aaaaaaaa', archiveRoot: first, leftover: null, error: { code: 'BLOCKING_STATE', hint: expect.stringMatching(/^This archive was not deleted\. details\.problems has every reason\. /), details: { problems: [{ reason: 'requires-delete-protected' }] } } },
          { id: 'bbbbbbbb', leftover: expect.stringContaining('/archive/bbbbbbbb.terminating-prune-'), error: { code: 'UNEXPECTED_ERROR', message: 'busy' } }
        ]
      }
    });
    expect(error.hint).toMatch(/is as it was.*`betty gc --json` removes it\.$/);
    expect(await there(path.join(first, 'task-files/late.md'))).toBe(true);
    expect(await listHookLocks(root)).toEqual([]);
    expect((await ok('archive', 'ls')).archives.map(({ id }: any) => id)).toEqual(['aaaaaaaa']);
    expect(await reapTerminating(root)).toEqual({ reaped: [error.details.failed[1].leftover], skipped: [] });

    vi.spyOn(fs, 'rm').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    const single = await pruneArchives(root, ['aaaaaaaa'], { execute: true, deleteProtected: true }).catch((failure) => failure);
    expect(single).toMatchObject({ exitCode: 5, message: expect.stringContaining('1 of 1 archive could not be deleted'), hint: expect.not.stringContaining('as it was') });
  });

  it('counts as deleted when something else, such as gc, removes the rest of it first', async () => {
    for (const id of ['aaaaaaaa', 'bbbbbbbb', 'cccccccc']) await archive(id);
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target).includes('.terminating-prune-') && !String(target).includes('cccccccc')) {
        await rm(target, options);
        throw Object.assign(new Error('directory not empty'), { code: 'ENOTEMPTY' });
      }
      await rm(target, options);
    });
    expect((await ok('archive', 'prune', 'aaaaaaaa', 'cccccccc', '--execute')).removed).toEqual(['aaaaaaaa', 'cccccccc']);

    // It is no success when that cannot be found out, and the archive is not said to be as it was.
    const lstat = fs.lstat.bind(fs);
    let renamed = false;
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      renamed ||= String(to).includes('.terminating-prune-');
    });
    vi.spyOn(fs, 'lstat').mockImplementation((async (target: string, options: any) => {
      if (renamed && String(target).includes('bbbbbbbb')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return lstat(target, options);
    }) as never);
    const { error } = await prune('bbbbbbbb', '--execute');
    expect(error).toMatchObject({ code: 'UNEXPECTED_ERROR', details: { removed: [], failed: [{ id: 'bbbbbbbb', leftover: expect.stringContaining('.terminating-prune-') }] } });
    expect(error.hint).not.toContain('as it was');
    expect(error.hint).toContain('`betty gc --json`');
  });

  it.each([['before the first look at its directory', 'realpath', ''], ['between two looks at it', 'lstat', manifestRelativePath]] as const)('is not found when something else deletes it %s', async (_when, look, at) => {
    await archive('aaaaaaaa');
    const kept = await archive('bbbbbbbb');
    const real = fs[look].bind(fs) as (target: string, ...rest: unknown[]) => Promise<unknown>;
    const place = look === 'lstat' ? path.join(archiveOf('aaaaaaaa'), at) : await fs.realpath(path.join(root, 'archive'));
    let deleted = 0;
    vi.spyOn(fs, look).mockImplementation((async (target: string, ...rest: unknown[]) => {
      if (String(target) === place && deleted === 0) {
        deleted += 1;
        await fs.rm(archiveOf('aaaaaaaa'), { recursive: true });
      }
      return real(target, ...rest);
    }) as never);
    const { code, error } = await prune('aaaaaaaa', 'bbbbbbbb', '--execute');
    expect(deleted).toBe(1);
    expect(code).toBe(1);
    expect(error).toMatchObject({
      code: 'VALIDATION_ERROR', hint: 'Nothing was deleted. details.problems has every reason.',
      details: { subcode: 'task-not-found', retryable: false, problems: [{ id: 'aaaaaaaa', reason: 'not-found', message: 'The archive of this task has been deleted already.' }] }
    });
    expect(error.details.problems).toHaveLength(1);
    expect(await there(kept)).toBe(true);
  });

  it('fails with the error itself when an archive that is there cannot be looked at', async () => {
    await archive('aaaaaaaa');
    const directory = await fs.realpath(path.join(root, 'archive'));
    const realpath = fs.realpath.bind(fs) as (target: string) => Promise<string>;
    vi.spyOn(fs, 'realpath').mockImplementation((async (target: string) => {
      if (target === directory) throw Object.assign(new Error('input/output error'), { code: 'EIO' });
      return realpath(target);
    }) as never);
    expect(await prune('aaaaaaaa', '--execute')).toMatchObject({ code: 5, error: { code: 'UNEXPECTED_ERROR', message: 'input/output error' } });
    expect(await there(archiveOf('aaaaaaaa'))).toBe(true);
  });

  it('reports an archive whose lock another process takes meanwhile', async () => {
    await archive('aaaaaaaa', 'demo');
    vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('taken'), { code: 'EACCES' }));
    const { error } = await prune('aaaaaaaa', '--execute');
    expect(error).toMatchObject({ code: 'UNEXPECTED_ERROR', details: { removed: [], failed: [{ leftover: null, error: { message: 'taken' } }] } });
    expect(error.hint).not.toContain('gc');
    expect(await readManifest(archiveOf('aaaaaaaa'))).toBeDefined();
  });
});
