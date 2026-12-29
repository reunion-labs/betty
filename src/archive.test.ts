// `archive ls` and `archive show`: archives that `end` made, those of earlier versions, and what is no archive.
import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { listArchives } from './archive-list.js';
import { archiveMeter } from './archive-store.js';
import { showArchive } from './archive-show.js';
import { manifestRelativePath, readManifest, writeManifest } from './manifest.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { externalTimeout } from './testing/external-timeout.js';
import { jsonSchemaDirectory, makeSourceRepo, makeTempDir, runCli } from './testing/index.js';

const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
for (const file of readdirSync(jsonSchemaDirectory()).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
}

let base = '';
let root = '';
const archiveOf = (id: string) => path.join(root, 'archive', id);
const indexFile = () => path.join(root, 'archive', 'index.jsonl');

async function run(...args: string[]): Promise<{ code: number; data: any; error: any }> {
  const { stdout, stderr, exitCode } = await runCli(['--json', ...args], { root });
  const envelope = JSON.parse(stdout || stderr);
  const schema = { 'archive ls': 'archive-list-result', 'archive show': 'archive-show-result' }[envelope.command as string];
  if (exitCode === 0 && schema) {
    const validate = ajv.getSchema(`${schema}.schema.json`)!;
    expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
  }
  return { code: exitCode, data: envelope.data, error: envelope.error };
}
async function ok(...args: string[]): Promise<any> {
  const { code, data, error } = await run(...args);
  expect(code, JSON.stringify(error)).toBe(0);
  return data;
}
async function put(directory: string, files: Record<string, string>): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), text);
  }
}
const day = (number: number) => `2026-10-${String(number).padStart(2, '0')}T00:00:00.000Z`;
/** An archive as a version up to 0.3.0 left it, with an index line when it has an end time. */
async function oldArchive(id: string, slug: string, endedAt: string | null, repos: string[] = [], workspaceName: string | null = null): Promise<void> {
  const repo = (name: string) => ({
    source: { canonical: 'x', value: 'x', type: 'git_url' as const, preference: 'git-url-first' as const, git_url: 'https://example.test/x.git', local_path: null }, cache: '/c', path: `repos/team/${name}`, base_ref: 'main',
    base_ref_resolved_sha: 'b'.repeat(40), task_branch: `task/${slug}/${id}`, read_only: false, runtime: { checkout: { type: 'full' }, materialization: { type: 'worktree' as const } }, fetch: { last_at: null, last_status: 'unknown' }
  });
  await writeManifest(archiveOf(id), {
    schema_version: 3, task: { id, slug, workspace_name: workspaceName, created_at: day(1) }, defaults: { freshness_window_seconds: 300 }, repos: Object.fromEntries(repos.map((name) => [name, repo(name)]))
  });
  if (endedAt) {
    await fs.appendFile(indexFile(), `${JSON.stringify({ endedAt, id, slug, workspaceName, createdAt: day(1), archiveRoot: `/old/root/archive/${id}`, repos })}\n`);
  }
}
const ids = (data: any) => data.archives.map((archive: any) => archive.id);

beforeEach(async () => {
  base = await makeTempDir('betty-archive-');
  root = path.join(base, 'root');
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await ok('init');
  await fs.mkdir(path.join(root, 'archive'), { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A task with one repo that ended with something in every place where `end` puts files. */
async function endedTask() {
  await makeSourceRepo(path.join(base, 'sources'), 'web');
  await scanRepos(root, path.join(base, 'sources'), true);
  const { taskRoot, task } = await ok('start', 'demo', '--repo', 'web', '--no-refresh-local', '--workspace-name', 'Demo Space');
  const repoPath = Object.values((await readManifest(taskRoot)).repos)[0]!.path;
  await put(taskRoot, { 'context/notes/plan.md': 'plan\n', 'drafts/idea.md': 'idea\n', [`${repoPath}/.env.local`]: 'A=1\n', [`${repoPath}/new.txt`]: 'new\n' });
  git(['commit', '--allow-empty', '-m', 'local only'], path.join(taskRoot, repoPath));
  const head = git(['rev-parse', 'HEAD'], path.join(taskRoot, repoPath)).stdout.trim();
  await ok('end', 'demo', '--execute', '--archive-untracked', '--archive-unpushed', '--reclaim-sync');
  return { id: task.id as string, taskRoot: taskRoot as string, repoPath, head };
}

describe('archive ls', () => {
  it('lists the archives by their directories, with what the index and the end record add', async () => {
    const { id, taskRoot } = await endedTask();
    await oldArchive('aaaaaaaa', 'fix-login', day(3), ['api'], 'Login');
    await oldArchive('bbbbbbbb', 'no-index', null, ['api', 'web']);
    await oldArchive('cccccccc', 'broken', day(5), ['web']);
    await fs.writeFile(path.join(archiveOf('cccccccc'), manifestRelativePath), 'task: [\n');
    await oldArchive('dddddddd', 'lost', null);
    await fs.writeFile(path.join(archiveOf('dddddddd'), manifestRelativePath), 'task: [\n');
    await fs.mkdir(path.join(root, 'archive', 'by-hand', 'context'), { recursive: true });
    await fs.mkdir(archiveOf('aaaaaaaa.terminating-1-2'));
    await fs.symlink('/nowhere', path.join(root, 'archive', 'dangling'));
    await fs.appendFile(indexFile(), `{"id":"aaaa\nnull\n7\n{"id":7}\n${JSON.stringify({ endedAt: day(9), id: 'deleted', slug: 'gone' })}\n`);

    const data = await ok('archive', 'ls');
    expect(data).toMatchObject({ total: 5, ignored: ['by-hand'] });
    expect(data).not.toHaveProperty('truncated');
    expect(ids(data)).toEqual([id, 'cccccccc', 'aaaaaaaa', 'bbbbbbbb', 'dddddddd']);
    const [demo, broken, login, unindexed, lost] = data.archives;
    expect(demo).toEqual({
      id, slug: 'demo', workspaceName: 'Demo Space', createdAt: expect.any(String), endedAt: expect.any(String), archiveRoot: archiveOf(id), taskRoot, taskName: `task-demo-${id}`,
      repos: ['web'], protected: ['unpushed', 'protected-untracked', 'task-files']
    });
    expect(login).toEqual({
      id: 'aaaaaaaa', slug: 'fix-login', workspaceName: 'Login', createdAt: day(1), endedAt: day(3), archiveRoot: archiveOf('aaaaaaaa'), taskRoot: null, taskName: 'task-fix-login-aaaaaaaa', repos: ['api'], protected: []
    });
    expect(unindexed).toMatchObject({ slug: 'no-index', endedAt: null, taskRoot: null, repos: ['api', 'web'] });
    // What a manifest that cannot be read does not say comes from the index, or is null.
    expect(broken).toMatchObject({ slug: 'broken', endedAt: day(5), createdAt: day(1), repos: ['web'], error: { code: 'CONFIG_ERROR', hint: expect.any(String), details: { filePath: path.join(archiveOf('cccccccc'), manifestRelativePath) } } });
    expect(lost).toMatchObject({ slug: null, workspaceName: null, createdAt: null, endedAt: null, taskName: null, repos: null, error: { code: 'CONFIG_ERROR' } });
  }, externalTimeout(30_000));

  it('narrows, orders and cuts the list', async () => {
    await oldArchive('aaaaaaaa', 'fix-login', day(3), ['api']);
    await oldArchive('bbbbbbbb', 'fix-logout', day(4), ['api', 'web']);
    await oldArchive('cccccccc', 'other', day(5), ['web'], 'Login page');
    await put(archiveOf('aaaaaaaa'), { 'context/big.txt': 'x'.repeat(5000) });
    for (const [args, expected] of [
      [['--match', 'LOGIN'], ['cccccccc', 'aaaaaaaa']], [['--match', 'bbbb'], ['bbbbbbbb']], [['--match', 'task-other-'], ['cccccccc']], [['--match', 'none'], []],
      [['--repo', 'web'], ['cccccccc', 'bbbbbbbb']], [['--repo', 'web', '--match', 'fix'], ['bbbbbbbb']], [['--sort', 'ended'], ['cccccccc', 'bbbbbbbb', 'aaaaaaaa']]
    ] as const) {
      const data = await ok('archive', 'ls', ...args);
      expect([ids(data), data.total], args.join(' ')).toEqual([expected, expected.length]);
    }
    expect(await ok('archive', 'ls', '--limit', '1')).toMatchObject({ total: 3, archives: [{ id: 'cccccccc' }] });

    const bySize = await ok('archive', 'ls', '--sort', 'size', '--limit', '2');
    expect(bySize).toMatchObject({ total: 3, truncated: false, archives: [{ id: 'aaaaaaaa', size: { files: 2, unreadable: [], truncated: false } }, { size: { files: 1 } }] });
    expect(bySize.archives[0].size.bytes).toBeGreaterThan(5000);
    expect((await ok('archive', 'ls', '--size', '--match', 'other')).archives[0].size).toEqual({ bytes: (await fs.stat(path.join(archiveOf('cccccccc'), manifestRelativePath))).size, files: 1, unreadable: [], truncated: false });

    expect((await run('archive', 'ls', '--sort', 'name')).error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Invalid --sort value.' });
    expect((await run('archive', 'ls', '--limit', '0')).error).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect((await run('archive', 'ls', '--match', '')).error).toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('measures only what it shows, and stops at the limits of each archive and of all together', async () => {
    for (const [index, id] of ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'].entries()) await oldArchive(id, 'demo', day(index + 1));
    const measured: string[] = [];
    let time = 0;
    const now = () => time;
    const meter = archiveMeter({ now, maxMs: 10, maxTotalMs: 25 });
    for (const id of ['aaaaaaaa', 'bbbbbbbb', 'cccccccc']) {
      measured.push(`${meter(archiveOf(id)).truncated}`);
      time += 13;
    }
    expect(measured).toEqual(['false', 'false', 'true']);
    expect(await listArchives(root, { size: true, limit: 1, sizeLimits: { maxTotalMs: 0 } })).toMatchObject({ total: 3, truncated: true, archives: [{ id: 'cccccccc', size: { bytes: 0, files: 0, truncated: true } }] });
    expect(await listArchives(root, { sort: 'size', sizeLimits: { maxEntries: 1 } })).toMatchObject({ truncated: true });
    // Something else in the place of the archive.
    expect(archiveMeter()(indexFile())).toMatchObject({ files: 0, unreadable: ['.'] });
  });

  it('reads a manifest as a whole when the index cannot stand in for it', async () => {
    await oldArchive('aaaaaaaa', 'demo', day(1), ['web']);
    const file = path.join(archiveOf('aaaaaaaa'), manifestRelativePath);
    const text = await fs.readFile(file, 'utf8');
    // Cut off before `repos:`.
    await fs.writeFile(file, text.slice(0, text.indexOf('repos:')));
    expect((await ok('archive', 'ls')).archives[0]).toMatchObject({ slug: 'demo', repos: ['web'], error: { code: 'CONFIG_ERROR' } });
    // Another thing in its place cannot be read either, and a file where context/ should be leaves no manifest at all.
    await fs.rm(file);
    await fs.mkdir(file);
    await put(root, { 'archive/odd/context': 'a file' });
    expect(await ok('archive', 'ls')).toMatchObject({ archives: [{ slug: 'demo', error: { code: 'CONFIG_ERROR' } }], ignored: ['odd'] });
    await fs.rmdir(file);
    // Damage below is only found by a command that reads it all.
    await fs.writeFile(file, text.replace('read_only: false', 'read_only: maybe'));
    expect((await ok('archive', 'ls')).archives[0]).not.toHaveProperty('error');
    expect(await ok('archive', 'show', 'aaaaaaaa')).toMatchObject({ slug: 'demo', repos: [{ name: 'web', taskBranch: null }], error: { code: 'CONFIG_ERROR' } });
  });

  it('counts as protected what it cannot look into, and not what is empty', async () => {
    await oldArchive('aaaaaaaa', 'demo', day(1));
    const dir = archiveOf('aaaaaaaa');
    await fs.mkdir(path.join(dir, 'unpushed'));
    await fs.mkdir(path.join(dir, 'protected-untracked/web/empty'), { recursive: true });
    await put(dir, { 'context/restore-points/web/20260101T000000000Z-aaaaaaaa/restore-point.json': '{}' });
    expect((await ok('archive', 'ls')).archives[0].protected).toEqual(['restore-points']);
    await fs.writeFile(path.join(dir, 'task-files'), 'a file in its place');
    const readdir = fs.readdir.bind(fs);
    vi.spyOn(fs, 'readdir').mockImplementation((async (target: string, options: any) => {
      if (target === path.join(dir, 'unpushed')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return readdir(target, options);
    }) as never);
    expect((await listArchives(root)).archives[0]!.protected).toEqual(['unpushed', 'task-files', 'restore-points']);
  });

  it('works without archive/, and fails when that cannot be read', async () => {
    await fs.rm(path.join(root, 'archive'), { recursive: true });
    expect(await ok('archive', 'ls')).toEqual({ total: 0, archives: [], ignored: [] });
    expect((await run('archive', 'show', 'demo')).error).toMatchObject({ details: { subcode: 'task-not-found' } });
    await fs.writeFile(path.join(root, 'archive'), 'not a directory');
    expect((await run('archive', 'ls')).error).toMatchObject({ code: 'UNEXPECTED_ERROR', message: expect.stringContaining('ENOTDIR') });
  });
});

describe('archive show', () => {
  it('finds an ended task by every name it had, and the files of old links', async () => {
    const { id, taskRoot, repoPath, head } = await endedTask();
    const dir = archiveOf(id);
    const shown = await ok('archive', 'show', id);
    const { baseSha } = shown.repos[0];
    expect(shown).toEqual({
      id, slug: 'demo', workspaceName: 'Demo Space', createdAt: expect.any(String), endedAt: expect.any(String), archiveRoot: dir, taskRoot, taskName: `task-demo-${id}`,
      protected: ['unpushed', 'protected-untracked', 'task-files'], parentId: null,
      repos: [{ name: 'web', path: repoPath, taskBranch: `task/demo/${id}`, branch: `task/demo/${id}`, head, baseSha: expect.stringMatching(/^[0-9a-f]{40}$/), hasUnpushedCommits: true }],
      paths: { context: path.join(dir, 'context'), currentTask: path.join(dir, 'context/current-task.md'), manifest: path.join(dir, manifestRelativePath), agents: path.join(dir, 'AGENTS.md'), endRecord: path.join(dir, 'end-record.json') },
      bundles: [path.join(dir, 'unpushed', 'web.bundle')], size: { bytes: expect.any(Number), files: expect.any(Number), largest: expect.any(Array), unreadable: [], truncated: false }, file: null
    });
    expect(baseSha).not.toBe(head);
    expect(shown.size.largest.map((entry: any) => entry.path)).toContain('context');

    for (const input of [`task-demo-${id}`, taskRoot, `${taskRoot}/`, dir, 'demo', ` ${id} `]) {
      expect(await ok('archive', 'show', input), input).toEqual(shown);
    }
    for (const [file, archived] of [
      ['context/notes/plan.md', 'context/notes/plan.md'], ['context', 'context'], ['AGENTS.md', 'AGENTS.md'], ['.cursor/rules', '.cursor/rules'], ['demo.code-workspace', null],
      ['Demo Space.code-workspace', 'Demo Space.code-workspace'], ['drafts/idea.md', 'task-files/drafts/idea.md'], ['drafts', 'task-files/drafts'],
      [`${repoPath}/.env.local`, 'protected-untracked/web/.env.local'], [`${repoPath}/new.txt`, 'protected-untracked/web/new.txt'], [repoPath, 'protected-untracked/web'],
      [`${repoPath}/README.md`, null], ['context/notes/none.md', null], ['repos/other/x', null], ['context/../drafts/idea.md', 'task-files/drafts/idea.md']
    ] as const) {
      const { file: found, ...rest } = await ok('archive', 'show', `${taskRoot}/${file}`);
      expect(found, file).toEqual({ path: path.normalize(file), archivedPath: archived === null ? null : path.join(dir, archived) });
      expect({ ...rest, file: null }).toEqual(shown);
    }
    expect((await ok('archive', 'show', path.join(dir, 'task-files/drafts/idea.md'))).file).toEqual({ path: 'task-files/drafts/idea.md', archivedPath: path.join(dir, 'task-files/drafts/idea.md') });
  }, externalTimeout(60_000));

  it('finds a task by its former path after the root has moved, through a link or not', async () => {
    const { id, taskRoot } = await endedTask();
    await oldArchive('aaaaaaaa', 'fix-login', day(3));
    const before = root;
    const alias = path.join(base, 'alias');
    await fs.symlink(base, alias);
    root = path.join(base, 'moved');
    await fs.rename(before, root);
    for (const former of [taskRoot, path.join(alias, path.relative(base, taskRoot))]) {
      expect(await ok('archive', 'show', `${former}/context/notes/plan.md`), former).toMatchObject({ id, taskRoot, archiveRoot: archiveOf(id), file: { archivedPath: path.join(archiveOf(id), 'context/notes/plan.md') } });
    }
    expect((await ok('archive', 'show', path.join(before, 'archive', id, 'AGENTS.md'))).file).toEqual({ path: 'AGENTS.md', archivedPath: path.join(archiveOf(id), 'AGENTS.md') });
    // A line without taskRoot has the archive directory, which was next to tasks/.
    expect(await ok('archive', 'show', '/old/root/tasks/task-fix-login-aaaaaaaa')).toMatchObject({ id: 'aaaaaaaa', taskRoot: null, file: null });
    for (const other of [`${taskRoot}-2`, path.dirname(taskRoot), '/old/root/tasks/task-other-aaaaaaaa', '/old/root/archive/bbbbbbbb']) {
      expect((await run('archive', 'show', other)).error, other).toMatchObject({ details: { subcode: 'task-not-found' } });
    }
  }, externalTimeout(30_000));

  it('takes what it can from the index and the end record when the manifest does not say it', async () => {
    await oldArchive('aaaaaaaa', 'demo', null, ['web']);
    const dir = archiveOf('aaaaaaaa');
    expect((await ok('archive', 'show', 'aaaaaaaa')).repos).toEqual([{ name: 'web', path: 'repos/team/web', taskBranch: 'task/demo/aaaaaaaa', branch: null, head: null, baseSha: 'b'.repeat(40), hasUnpushedCommits: null }]);
    const record = { schema_version: 1, task_id: 'aaaaaaaa', slug: 'demo', ended_at: day(8), repos: [{ name: 'web', path: 'repos/team/web', task_branch: 'task/demo/aaaaaaaa', branch: '', head: 'c'.repeat(40), base_ref_resolved_sha: null, has_unpushed_commits: false }, null, { path: 7 }, { name: 'later' }] };
    await put(dir, { 'end-record.json': JSON.stringify(record), [manifestRelativePath]: 'task: [\n', 'protected-untracked/web/a.txt': 'a' });
    expect(await ok('archive', 'show', `${root}/tasks/task-demo-aaaaaaaa/repos/team/web/a.txt`)).toMatchObject({
      slug: 'demo', endedAt: day(8), parentId: null, repos: [{ name: 'web', branch: null, head: 'c'.repeat(40), baseSha: null, hasUnpushedCommits: false }, { name: 'later', path: null, hasUnpushedCommits: null }],
      paths: { currentTask: null, agents: null, endRecord: path.join(dir, 'end-record.json') }, bundles: [], file: { archivedPath: path.join(dir, 'protected-untracked/web/a.txt') }, error: { code: 'CONFIG_ERROR' }
    });
    for (const damaged of ['{', 'null', '{"repos":{}}']) {
      await fs.writeFile(path.join(dir, 'end-record.json'), damaged);
      expect((await ok('archive', 'show', 'aaaaaaaa')), damaged).toMatchObject({ slug: null, endedAt: null });
    }
    await fs.rm(path.join(dir, 'end-record.json'));
    expect(await ok('archive', 'show', `${root}/tasks/task-any-aaaaaaaa/repos/team/web/a.txt`)).toMatchObject({ repos: null, file: { archivedPath: null } });
  });

  it('gives the parent of a child task', async () => {
    await oldArchive('aaaaaaaa', 'kid', day(1));
    const file = path.join(archiveOf('aaaaaaaa'), manifestRelativePath);
    const manifest = YAML.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, YAML.stringify({ ...manifest, task: { ...manifest.task, parent_id: 'bbbbbbbb' } }));
    expect(await ok('archive', 'show', 'kid')).toMatchObject({ parentId: 'bbbbbbbb', slug: 'kid' });
  });

  it('asks for the id when several tasks had the slug, with and without an index line', async () => {
    await oldArchive('aaaaaaaa', 'demo', day(3));
    await oldArchive('bbbbbbbb', 'demo', null);
    await oldArchive('cccccccc', 'demo', day(4));
    const { error, code } = await run('archive', 'show', 'demo');
    expect(code).toBe(3);
    expect(error).toMatchObject({
      code: 'CONFIG_ERROR', message: 'Ambiguous archived task: demo', hint: expect.stringContaining('`betty archive ls --match demo --json`'),
      details: { subcode: 'task-ambiguous', retryable: false, archived: [{ id: 'cccccccc', endedAt: day(4) }, { id: 'aaaaaaaa', endedAt: day(3) }, { id: 'bbbbbbbb', slug: 'demo' }] }
    });
  });

  it('says of a name without an archive whether the task is active, has lost its archive, or is not known', async () => {
    const active = await ok('start', 'busy');
    await fs.appendFile(indexFile(), `${JSON.stringify({ endedAt: day(2), id: 'deadbeef', slug: 'gone', archiveRoot: '/old/root/archive/deadbeef' })}\n${JSON.stringify({ endedAt: 'x', id: 'cafebabe', slug: 'older' })}\n`);
    const failure = async (input: string) => (await run('archive', 'show', input)).error;
    for (const input of ['busy', active.taskRoot, active.task.id]) {
      expect(await failure(input), input).toMatchObject({
        code: 'CONFIG_ERROR', message: `Archived task not found: ${input}`, hint: `This task has not ended: \`betty status ${path.basename(active.taskRoot)} --json\` shows it.`,
        details: { subcode: 'task-not-found', taskRoot: active.taskRoot }
      });
    }
    for (const input of ['gone', 'deadbeef', 'task-gone-deadbeef', path.join(root, 'tasks/task-gone-deadbeef/context/x.md'), path.join(root, 'archive/deadbeef'), '/old/root/tasks/task-gone-deadbeef']) {
      expect(await failure(input), input).toMatchObject({
        hint: `The task has ended at ${day(2)} and is in archive/index.jsonl, but its archive has been deleted since: there is no directory archive/deadbeef any more.`,
        details: { subcode: 'task-not-found', deleted: [{ id: 'deadbeef', slug: 'gone', endedAt: day(2) }] }
      });
    }
    expect((await failure('older')).hint).toContain('The task has ended and is in archive/index.jsonl');
    expect(await failure('nothing')).toMatchObject({ hint: expect.stringContaining('`betty archive ls --match <text> --json`'), details: { input: 'nothing', subcode: 'task-not-found' } });
    expect(await failure('  ')).toMatchObject({ code: 'CONFIG_ERROR', message: 'Task argument is required.' });
    await expect(showArchive(root, 'nothing')).rejects.toMatchObject({ exitCode: 3 });
  });
});
