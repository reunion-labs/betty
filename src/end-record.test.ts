// What `end` tells about a task besides its plan: the size of context/, the record it leaves in the archive, where the
// run is recorded, and the tasks whose manifest cannot be read. And that a context/ that cannot be copied leaves no
// staging directory behind.
import { spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { measureContext } from './context-size.js';
import { initRoot } from './init.js';
import { manifestRelativePath, readManifest, writeManifest } from './manifest.js';
import { git } from './shell.js';
import { startTask } from './task.js';
import { externalTimeout } from './testing/external-timeout.js';
import { addRepo, jsonSchemaDirectory, makeSourceRepo, makeTempDir, removeTemporaries, rootPaths, runCli } from './testing/index.js';
import type { Manifest, ManifestRepo } from './types.js';

const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const file of fsSync.readdirSync(jsonSchemaDirectory()).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(fsSync.readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
}
function valid(schema: string, value: unknown): void {
  const validate = ajv.getSchema(schema)!;
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

const runningAsRoot = process.getuid?.() === 0;
let root: string;
let archive: string;

beforeEach(async () => {
  root = await makeTempDir('betty-end-record-');
  await initRoot(root);
  archive = rootPaths(root).archive;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTemporaries();
});

interface Output { code: number; stderr: string; data: any; error: any }

async function end(task: string, ...args: string[]): Promise<Output> {
  const result = await runCli(['--json', 'end', task, ...args], { root });
  if (result.exitCode === 0) valid('end-result.schema.json', JSON.parse(result.stdout));
  const envelope = JSON.parse(result.stdout || result.stderr);
  return { code: result.exitCode, stderr: result.stderr, data: envelope.data, error: envelope.error };
}
const execute = (task: string, ...args: string[]) => end(task, '--execute', '--reclaim-sync', ...args);

// A task that is only its manifest, which is all that these commands need of one without repos.
async function task(id: string, extra: { parent?: string; repos?: Record<string, ManifestRepo> } = {}): Promise<string> {
  const taskRoot = path.join(rootPaths(root).tasks, `task-demo-${id}`);
  const manifest: Manifest = {
    schema_version: 3,
    task: { id, slug: `demo-${id}`, workspace_name: null, created_at: '2026-09-12T08:00:00.000Z', ...(extra.parent ? { parent_id: extra.parent } : {}) },
    defaults: { freshness_window_seconds: 300 },
    repos: extra.repos ?? {}
  };
  await writeManifest(taskRoot, manifest);
  return taskRoot;
}

async function files(directory: string, contents: Record<string, string>): Promise<void> {
  for (const [file, content] of Object.entries(contents)) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), content);
  }
}

async function tree(directory: string): Promise<string[]> {
  return (await fs.readdir(directory, { recursive: true })).sort();
}

describe('contextSize of end --dry-run', () => {
  it('counts the files, names the five largest children and does not follow links', async () => {
    const outside = await makeTempDir('betty-context-outside-');
    await files(outside, { 'big.bin': 'x'.repeat(10_000) });
    const base = await makeTempDir('betty-context-');
    await files(base, {
      'context/notes/log.md': 'x'.repeat(30), 'context/notes/deep/er/more.md': 'x'.repeat(20), 'context/evidence/a.json': 'x'.repeat(200),
      'context/manifest.yaml': 'x'.repeat(7), 'context/b.md': 'x'.repeat(9), 'context/a.md': 'x'.repeat(9), 'context/tiny.md': 'x', 'elsewhere.md': 'x'.repeat(5000)
    });
    await fs.symlink(outside, path.join(base, 'context', 'link'));
    const link = (await fs.lstat(path.join(base, 'context', 'link'))).size;
    expect(measureContext(base)).toEqual({
      bytes: 30 + 20 + 200 + 7 + 9 + 9 + 1 + link, files: 8, unreadable: [], truncated: false,
      largest: [
        { path: 'context/evidence', bytes: 200 }, { path: 'context/notes', bytes: 50 }, { path: 'context/link', bytes: link },
        { path: 'context/a.md', bytes: 9 }, { path: 'context/b.md', bytes: 9 }
      ].sort((left, right) => right.bytes - left.bytes)
    });
  });

  it('is in the dry run only, and changes neither the verdict nor the exit code', async () => {
    const taskRoot = await task('a1');
    await files(taskRoot, { 'context/runs/huge.log': 'x'.repeat(100_000) });
    for (const args of [[], ['--dry-run']]) {
      const dry = await end('demo-a1', ...args);
      expect(dry).toMatchObject({ code: 0, data: { dryRun: true, hasBlock: false, contextSize: { files: 2, largest: [{ path: 'context/runs', bytes: 100_000 }, { path: 'context/manifest.yaml' }], truncated: false } } });
    }
    expect((await execute('demo-a1')).data).not.toHaveProperty('contextSize');
  });

  it('stops at the limit of entries, after all direct children, and not when there are exactly as many', async () => {
    const base = await makeTempDir('betty-context-');
    // Seven entries: three children, then what is in them.
    await files(base, { 'context/one/a': 'xx', 'context/one/b': 'xx', 'context/two/c': 'xx', 'context/two/d': 'xx', 'context/three': 'xxx' });
    expect(measureContext(base, { maxEntries: 7 })).toMatchObject({ files: 5, bytes: 11, truncated: false });
    const stopped = measureContext(base, { maxEntries: 4 });
    expect(stopped).toMatchObject({ files: 2, bytes: 5, truncated: true });
    expect(stopped.largest.map((child) => child.path).sort()).toEqual(['context/one', 'context/three', 'context/two']);
  });

  it('stops at the limit of time', async () => {
    const base = await makeTempDir('betty-context-');
    await files(base, { 'context/a': 'x', 'context/b': 'x', 'context/c': 'x' });
    // One call for the start, one for the directory, then one for each entry.
    const clock = (step: number) => { let time = -step; return () => (time += step); };
    expect(measureContext(base, { now: clock(400) })).toMatchObject({ files: 3, truncated: false });
    expect(measureContext(base, { now: clock(700) })).toMatchObject({ files: 1, truncated: true });
    expect(measureContext(base, { maxMs: 0 })).toEqual({ bytes: 0, files: 0, largest: [], unreadable: [], truncated: true });
  });

  it('stops at the limit of time in directories that have no entries too', async () => {
    const base = await makeTempDir('betty-context-');
    for (const name of ['a', 'b', 'c']) await fs.mkdir(path.join(base, 'context', name), { recursive: true });
    const opendir = vi.spyOn(fsSync, 'opendirSync');
    // The start, context/ and its three entries take 1200 ms, and then each directory 300: the third is over the limit.
    let time = -300;
    expect(measureContext(base, { now: () => (time += 300) })).toMatchObject({ files: 0, unreadable: [], truncated: true });
    expect(opendir).toHaveBeenCalledTimes(3);
  });

  it('allows 50,000 entries', () => {
    let left = 50_001;
    const directory = { readSync: () => (left-- > 0 ? { name: String(left) } : null), closeSync: vi.fn() };
    vi.spyOn(fsSync, 'opendirSync').mockReturnValue(directory as never);
    vi.spyOn(fsSync, 'lstatSync').mockReturnValue({ isDirectory: () => false, size: 1 } as never);
    expect(measureContext('/nowhere', { now: () => 0 })).toMatchObject({ files: 50_000, bytes: 50_000, truncated: true });
    expect(directory.closeSync).toHaveBeenCalledTimes(1);
  });

  it.skipIf(runningAsRoot)('names at most twenty directories that cannot be read, and counts the rest', async () => {
    const taskRoot = await task('a1');
    // One that cannot be listed at all, and one whose names can be read but not what they are. Both are direct children of
    // context/, which are read before the many below them: within a level, the order is that of the file system.
    const closed = ['context/secret', 'context/listed'];
    await files(taskRoot, { 'context/notes/open.md': 'xx', 'context/secret/a': 'x', 'context/listed/b': 'x' });
    const locked = [...closed, ...Array.from({ length: 25 }, (_, index) => `context/many/${String(index).padStart(2, '0')}`)];
    for (const directory of locked) {
      await fs.mkdir(path.join(taskRoot, directory), { recursive: true });
      await fs.chmod(path.join(taskRoot, directory), directory === 'context/listed' ? 0o444 : 0);
    }
    try {
      const { code, data } = await end('demo-a1');
      expect([code, data.hasBlock]).toEqual([0, false]);
      expect(data.contextSize).toMatchObject({ files: 2, truncated: false });
      expect(data.contextSize.unreadable).toHaveLength(20);
      expect(data.contextSize.unreadable).toEqual([...data.contextSize.unreadable].sort());
      expect(data.contextSize.unreadable).toEqual(expect.arrayContaining(closed));
    } finally {
      for (const directory of locked) await fs.chmod(path.join(taskRoot, directory), 0o755);
    }
  });

  it('passes over what goes away while it counts', async () => {
    const base = await makeTempDir('betty-context-');
    await files(base, { 'context/file': 'xx', 'context/gone/a': 'xx', 'context/kept/b': 'xx', 'context/fading': 'xx' });
    const [opendir, lstat] = [fsSync.opendirSync, fsSync.lstatSync];
    vi.spyOn(fsSync, 'opendirSync').mockImplementation((target) => {
      if (String(target).endsWith('/gone')) fsSync.renameSync(String(target), path.join(base, 'moved'));
      return opendir(target);
    });
    vi.spyOn(fsSync, 'lstatSync').mockImplementation(((target: string, options: object) => {
      if (target.endsWith('/fading')) fsSync.renameSync(target, path.join(base, 'faded'));
      return lstat(target, options);
    }) as never);
    expect(measureContext(base)).toMatchObject({ files: 2, bytes: 4, unreadable: [], truncated: false });
  });
});

describe('end --execute when context/ cannot be copied', () => {
  const failed = (error: any) => ({ message: error.message, path: error.details.path, staging: error.details.staging });
  const keptHint = 'The staging directory in details.staging was kept, because something in it may no longer be in the task or because it could not be removed. Copy what is missing from the task back before you run end again or gc: gc deletes this directory.';

  it('removes the staging directory it just made, names the path and leaves the task as it was', async () => {
    const taskRoot = await task('a1');
    await files(taskRoot, { 'context/notes/log.md': 'log', 'context/a/first.md': 'first' });
    const pipe = path.join(taskRoot, 'context', 'notes', 'pipe');
    expect(spawnSync('mkfifo', [pipe]).status).toBe(0);
    const before = await tree(taskRoot);
    const { code, error } = await execute('demo-a1');
    expect({ code, error }).toMatchObject({ code: 5, error: { code: 'UNEXPECTED_ERROR', message: expect.stringContaining('pipe'), details: { path: pipe, failureHooks: { event: 'workspace.operation.failed' } } } });
    expect(error.details).not.toHaveProperty('staging');
    expect(error).not.toHaveProperty('hint');
    expect(await fs.readdir(archive)).toEqual([]);
    expect((await tree(taskRoot)).filter((entry) => !entry.startsWith('context/runs'))).toEqual(before);
    // Nothing is in the way of the next run.
    await fs.unlink(pipe);
    expect((await end('demo-a1')).data).toMatchObject({ hasBlock: false });
    expect((await execute('demo-a1')).code).toBe(0);
    expect(await fs.readFile(path.join(archive, 'a1', 'context', 'notes', 'log.md'), 'utf8')).toBe('log');
  });

  it.skipIf(runningAsRoot)('does so for a directory that cannot be read', async () => {
    const taskRoot = await task('a1');
    const secret = path.join(taskRoot, 'context', 'secret');
    await files(taskRoot, { 'context/secret/a': 'a' });
    await fs.chmod(secret, 0);
    try {
      const { error } = await execute('demo-a1');
      expect(failed(error)).toEqual({ message: expect.stringContaining('EACCES'), path: secret, staging: undefined });
      expect(await fs.readdir(archive)).toEqual([]);
    } finally {
      await fs.chmod(secret, 0o755);
    }
  });

  it('names the file it was copying when the error has no path, and the directory it could not make', async () => {
    const taskRoot = await task('a1');
    await files(taskRoot, { 'AGENTS.md': 'agents' });
    const cp = fs.cp.bind(fs);
    vi.spyOn(fs, 'cp').mockImplementation(async (source, target, options) => {
      if (path.basename(String(source)) === 'AGENTS.md') throw new Error('disk full');
      await cp(source, target, options);
    });
    expect(failed((await execute('demo-a1')).error)).toEqual({ message: 'disk full', path: path.join(taskRoot, 'AGENTS.md'), staging: undefined });
    expect(await fs.readdir(archive)).toEqual([]);

    const mkdir = fs.mkdir.bind(fs);
    vi.spyOn(fs, 'mkdir').mockImplementation((async (target: string, options: object) => {
      if (target.includes('.terminating-')) throw Object.assign(new Error('no space'), { code: 'ENOSPC', path: target });
      return mkdir(target, options);
    }) as never);
    expect(failed((await execute('demo-a1')).error)).toEqual({ message: 'no space', path: expect.stringContaining(`${archive}/a1.terminating-`), staging: undefined });
  });

  // Somebody works in the task while it is copied. What is only in the staging directory then must not go with it.
  it.each([
    ['is gone from the task', async (file: string) => { await fs.unlink(file); }],
    ['has become a directory', async (file: string) => { await fs.unlink(file); await fs.mkdir(file); }]
  ])('keeps the staging directory when a file that was copied %s', async (_label, change) => {
    const taskRoot = await task('a1');
    await files(taskRoot, { 'context/notes/only.md': 'only copy', 'context/notes/log.md': 'log' });
    const cp = fs.cp.bind(fs);
    vi.spyOn(fs, 'cp').mockImplementationOnce(async (source, target, options) => {
      await cp(source, target, options);
      await change(path.join(taskRoot, 'context', 'notes', 'only.md'));
      throw Object.assign(new Error('interrupted'), { path: path.join(taskRoot, 'context', 'notes', 'log.md') });
    });
    const { code, error } = await execute('demo-a1');
    expect([code, error.code]).toEqual([5, 'UNEXPECTED_ERROR']);
    expect(failed(error)).toEqual({ message: 'interrupted', path: path.join(taskRoot, 'context', 'notes', 'log.md'), staging: [expect.stringContaining(`${archive}/a1.terminating-`)] });
    const [staging] = error.details.staging;
    expect(await fs.readFile(path.join(staging, 'context', 'notes', 'only.md'), 'utf8')).toBe('only copy');
    expect(await fs.readdir(archive)).toEqual([path.basename(staging)]);
    // As the hint says, because gc takes it for one of those that hold nothing of the task.
    expect(error.hint).toBe(keptHint);
    const gc = async (...args: string[]) => JSON.parse((await runCli(['--json', 'gc', ...args], { root })).stdout).data;
    expect((await gc('--dry-run')).sentinels).toMatchObject([{ path: staging, holdsProtectedFiles: false, skipReason: null }]);
    expect(await gc()).toMatchObject({ reaped: [staging], skipped: [] });
  });

  it('says which directory stays when it cannot be removed', async () => {
    await task('a1');
    vi.spyOn(fs, 'cp').mockRejectedValueOnce(new Error('interrupted'));
    vi.spyOn(fs, 'rm').mockImplementation(async (target) => { if (String(target).includes('.terminating-')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
    const { error } = await execute('demo-a1');
    expect(error).toMatchObject({ message: 'interrupted', hint: keptHint, details: { staging: [expect.any(String)] } });
    expect(await fs.readdir(archive)).toEqual([path.basename(error.details.staging[0])]);
  });
});

describe('the record of an ended task', () => {
  const recordOf = async (id: string) => JSON.parse(await fs.readFile(path.join(archive, id, 'end-record.json'), 'utf8'));

  async function startWith(repos: string[], options: Parameters<typeof startTask>[4] = {}): Promise<{ taskRoot: string; id: string; manifest: Manifest }> {
    const sources = await makeTempDir('betty-end-sources-');
    for (const name of repos) await addRepo(root, name, { localPath: await makeSourceRepo(sources, name) });
    const taskRoot = (await startTask(root, 'main', repos, {}, { refreshLocal: false, ...options })).taskRoot as string;
    const manifest = await readManifest(taskRoot);
    return { taskRoot, id: manifest.task.id, manifest };
  }

  it('has the branch, the commit and the base of each repo, and whether commits were not pushed', async () => {
    const { taskRoot, id, manifest } = await startWith(['web', 'api']);
    const [web, api] = [path.join(taskRoot, manifest.repos.web!.path), path.join(taskRoot, manifest.repos.api!.path)];
    git(['switch', '--quiet', '-c', 'topic'], web);
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.local', 'commit', '--quiet', '--allow-empty', '-m', 'work'], web);
    git(['switch', '--quiet', '--detach'], api);
    const sha = git(['rev-parse', 'HEAD'], web).stdout.trim();

    const { code, data } = await execute('main', '--archive-unpushed');
    expect(code).toBe(0);
    expect(data).toMatchObject({ archiveRoot: path.join(archive, id), archiveIndex: path.join(archive, 'index.jsonl'), endRecord: path.join(archive, id, 'end-record.json') });
    const record = await recordOf(id);
    valid('end-record.schema.json', record);
    const shared = { task_branch: `task/main/${id}` };
    expect(record).toEqual({
      schema_version: 1, task_id: id, slug: 'main', ended_at: JSON.parse(await fs.readFile(data.archiveIndex, 'utf8')).endedAt,
      repos: [
        { name: 'web', path: manifest.repos.web!.path, ...shared, branch: 'topic', head: sha, base_ref_resolved_sha: manifest.repos.web!.base_ref_resolved_sha, has_unpushed_commits: true },
        { name: 'api', path: manifest.repos.api!.path, ...shared, branch: null, head: manifest.repos.api!.base_ref_resolved_sha, base_ref_resolved_sha: manifest.repos.api!.base_ref_resolved_sha, has_unpushed_commits: false }
      ]
    });
  }, externalTimeout(60_000));

  it('says of a source-backed repo that nobody looked for commits that were not pushed', async () => {
    const { id, manifest } = await startWith(['web'], { repoBackend: 'dangerously-cursor-source' });
    expect((await execute('main')).code).toBe(0);
    const record = await recordOf(id);
    valid('end-record.schema.json', record);
    expect(record.repos).toEqual([{
      name: 'web', path: manifest.repos.web!.path, task_branch: manifest.repos.web!.task_branch, branch: manifest.repos.web!.task_branch, head: manifest.repos.web!.base_ref_resolved_sha,
      base_ref_resolved_sha: manifest.repos.web!.base_ref_resolved_sha, has_unpushed_commits: null
    }]);
  }, externalTimeout(60_000));

  it('has no commit for a checkout that was never created, and no repos for a task without any', async () => {
    const missing = {
      source: { canonical: 'git@example.local:team/web.git', value: 'git@example.local:team/web.git', type: 'git_url', preference: 'git-url-first', git_url: 'git@example.local:team/web.git', local_path: null },
      cache: path.join(root, 'cache', 'web.git'), path: 'repos/team/web', base_ref: 'main', base_ref_resolved_sha: null, task_branch: 'task/demo/a1', read_only: false,
      runtime: { checkout: { type: 'full' }, materialization: { type: 'worktree' } }, fetch: { last_at: null, last_status: 'unfetched' }
    } as unknown as ManifestRepo;
    await task('a1', { repos: { web: missing } });
    await task('b2');
    for (const id of ['a1', 'b2']) expect((await execute(`demo-${id}`)).code).toBe(0);
    const [record, bare] = [await recordOf('a1'), await recordOf('b2')];
    valid('end-record.schema.json', record);
    expect(record.repos).toEqual([{ name: 'web', path: 'repos/team/web', task_branch: 'task/demo/a1', branch: null, head: null, base_ref_resolved_sha: null, has_unpushed_commits: false }]);
    expect(bare).toMatchObject({ task_id: 'b2', slug: 'demo-b2', repos: [] });
  });

  it('does not fail the command when it cannot be written, which the result shows', async () => {
    await task('a1');
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === 'end-record.json') throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      await rename(from, to);
    });
    expect(await execute('demo-a1')).toMatchObject({ code: 0, data: { mainOperation: 'succeeded', archiveIndex: path.join(archive, 'index.jsonl'), endRecord: null } });
    expect(await fs.readdir(path.join(archive, 'a1'))).toEqual(['context']);
  });

  it('is there as well when the cleanup after it fails', async () => {
    await task('a1');
    await files(path.join(rootPaths(root).tasks, 'task-broken'), { [manifestRelativePath]: 'a: [1\n' });
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith('task-demo-a1.terminating-')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      await rm(target, options);
    });
    const { code, data } = await execute('demo-a1');
    expect([code, data.maintenanceError]).toEqual([0, 'busy']);
    expect(data).toMatchObject({ endRecord: path.join(archive, 'a1', 'end-record.json'), unreadableManifests: [{ name: 'task-broken', code: 'CONFIG_ERROR' }], logDir: expect.any(String) });
  });
});

describe('logDir in the result of end --execute', () => {
  it('is the directory of the record of the run, whose data is what was printed', async () => {
    await task('a1');
    const { data } = await execute('demo-a1');
    expect(path.dirname(data.logDir)).toBe(path.join(archive, 'a1', 'context', 'runs'));
    const logged = JSON.parse(await fs.readFile(path.join(data.logDir, 'command-result.json'), 'utf8'));
    valid('end-result.schema.json', logged);
    expect(logged).toMatchObject({ ok: true, command: 'end', logDir: data.logDir });
    expect(logged.data).toEqual(data);
  });

  it('is the directory of --log-dir, and is not in a dry run', async () => {
    await task('a1');
    const logs = await makeTempDir('betty-end-logs-');
    const run = async (name: string, ...args: string[]) => JSON.parse((await runCli(['--json', '--log-dir', path.join(logs, name), 'end', 'demo-a1', ...args], { root })).stdout).data;
    expect(await run('dry', '--dry-run')).not.toHaveProperty('logDir');
    expect(JSON.parse(await fs.readFile(path.join(logs, 'dry', 'command-result.json'), 'utf8')).data).not.toHaveProperty('logDir');
    expect((await run('real', '--execute', '--reclaim-sync')).logDir).toBe(path.join(logs, 'real'));
    expect(await tree(path.join(archive, 'a1'))).toEqual(['context', 'context/manifest.yaml', 'end-record.json']);
  });

  it('is null, with a warning, when the record cannot be written', async () => {
    await task('a1');
    const appendFile = fs.appendFile.bind(fs);
    vi.spyOn(fs, 'appendFile').mockImplementation(async (file, content) => {
      if (String(file).endsWith(path.join('runs', 'index.jsonl'))) throw new Error('no space');
      await appendFile(file, content);
    });
    const { code, data, stderr } = await execute('demo-a1');
    expect([code, data.logDir]).toEqual([0, null]);
    expect(stderr).toBe('warning: failed to write command log for end: no space');
  });
});

describe('tasks whose manifest cannot be read, when a task ends', () => {
  // The manifest of a child of another task that a newer version wrote, and one that is no YAML. A child of the task that
  // ends is not only named (see broken-children.test.ts).
  async function unreadable(): Promise<void> {
    const child = path.join(await task('b2', { parent: 'x9' }), manifestRelativePath);
    await fs.writeFile(child, (await fs.readFile(child, 'utf8')).replace('schema_version: 3', 'schema_version: 99'));
    await files(path.join(rootPaths(root).tasks, 'task-damaged'), { [manifestRelativePath]: 'a: [1\n' });
    await fs.mkdir(path.join(rootPaths(root).tasks, 'no-task'));
  }
  const expected = {
    unreadableManifests: expect.toSatisfy((list: Array<{ name: string }>) => JSON.stringify([...list].sort((left, right) => left.name.localeCompare(right.name))) === JSON.stringify([
      { name: 'task-damaged', code: 'CONFIG_ERROR' }, { name: 'task-demo-b2', code: 'CONFIG_ERROR', subcode: 'unsupported-file-version' }
    ])),
    unreadableManifestsHint: 'end cannot read the manifests of these tasks, so it does not know whether one of them is a child of this task, which has to end first. `betty ls --json` gives the error and the file of each: repair the manifest, or upgrade Betty when a newer version wrote it.'
  };

  it('are named in the dry run and in the result, and do not block', async () => {
    await task('a1');
    await unreadable();
    const dry = await end('demo-a1');
    expect(dry).toMatchObject({ code: 0, data: { hasBlock: false, ...expected } });
    expect(dry.data).not.toHaveProperty('children');
    expect(await execute('demo-a1')).toMatchObject({ code: 0, data: { mainOperation: 'succeeded', ...expected } });
  });

  it('are not looked for when a child ends, and leave no field when there is none', async () => {
    await task('a1');
    await task('c3', { parent: 'a1' });
    const dry = await end('demo-a1');
    expect(dry.data).toMatchObject({ hasBlock: true, children: [{ id: 'c3' }] });
    for (const field of ['unreadableManifests', 'unreadableManifestsHint']) expect(dry.data).not.toHaveProperty(field);
    await unreadable();
    for (const result of [await end('demo-c3'), await execute('demo-c3')]) {
      expect(result.code).toBe(0);
      for (const field of ['unreadableManifests', 'unreadableManifestsHint']) expect(result.data).not.toHaveProperty(field);
    }
  });

  it('do not fail the command when they cannot be looked for', async () => {
    await task('a1');
    await unreadable();
    const readdir = fs.readdir.bind(fs) as (target: string, options?: unknown) => Promise<unknown>;
    let scans = 0;
    // The name of the task and its children are looked up first.
    vi.spyOn(fs, 'readdir').mockImplementation((async (target: string, options?: unknown) => {
      if (target === rootPaths(root).tasks && new Error().stack!.includes('unreadableManifests')) {
        scans += 1;
        throw new Error('no access');
      }
      return readdir(target, options);
    }) as never);
    const dry = await end('demo-a1');
    expect(dry).toMatchObject({ code: 0, data: { hasBlock: false } });
    expect(dry.data).not.toHaveProperty('unreadableManifests');
    expect((await execute('demo-a1')).code).toBe(0);
    expect(scans).toBe(2);
  });
});
