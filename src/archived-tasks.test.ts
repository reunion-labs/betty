// A selector that finds no active task: whether the error says that the task has ended, and where its files are.
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findArchivedTasks } from './archived-tasks.js';
import { locateTask } from './locate.js';
import { manifestRelativePath, writeManifest } from './manifest.js';
import { resolveTask } from './task-resolver.js';
import { makeTempDir, removeTemporaries, runCli } from './testing/index.js';

let root = '';

beforeEach(async () => {
  root = await makeTempDir('betty-archived-');
  await fs.mkdir(path.join(root, 'tasks'));
  await fs.mkdir(path.join(root, 'archive'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTemporaries();
});

const archiveOf = (id: string) => path.join(root, 'archive', id);
const indexFile = () => path.join(root, 'archive', 'index.jsonl');

async function writeTask(taskRoot: string, id: string, slug: string): Promise<void> {
  await writeManifest(taskRoot, {
    schema_version: 3,
    task: { id, slug, workspace_name: null, created_at: '2026-09-12T00:00:00.000Z' },
    defaults: { freshness_window_seconds: 300 },
    repos: {}
  });
}

function indexLine(id: string, slug: string, endedAt: unknown = '2026-10-01T00:00:00.000Z'): string {
  return JSON.stringify({ endedAt, id, slug, workspaceName: null, createdAt: '2026-09-12T00:00:00.000Z', archiveRoot: `/moved/archive/${id}`, repos: [] });
}

const failure = async (work: Promise<unknown>) => work.then(() => { throw new Error('Expected a rejection'); }, (error) => error);

const resolvers = [
  { name: 'resolveTask', find: (input: string) => resolveTask(root, input), given: (input: string) => ({ input }), hint: 'Pass the full task directory name.' },
  { name: 'locateTask', find: (input: string) => locateTask(root, input), given: (input: string) => ({ selector: input }), hint: 'Pass an exact active task id, slug, or task directory name.' }
];

describe.each(resolvers)('$name', ({ find, given, hint }) => {
  it('says task-not-found, with the message, code, exit code and hint it always had', async () => {
    const error = await failure(find('missing'));
    expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3, message: 'Task not found: missing', hint });
    expect(error.details).toEqual({ ...given('missing'), subcode: 'task-not-found', retryable: false });
  });

  it('says task-ambiguous for a selector that names two tasks', async () => {
    const roots = ['aaaaaaaa', 'bbbbbbbb'].map((id) => path.join(root, 'tasks', `task-demo-${id}`));
    await writeTask(roots[0], 'aaaaaaaa', 'demo');
    await writeTask(roots[1], 'bbbbbbbb', 'demo');
    const error = await failure(find('demo'));
    expect(error).toMatchObject({ code: 'CONFIG_ERROR', exitCode: 3, message: 'Ambiguous task: demo', details: { subcode: 'task-ambiguous', retryable: false } });
    expect([...error.details.matches].sort()).toEqual(roots);
  });

  it.each([
    ['its id', () => 'deadbeef'],
    ['its directory name', () => 'task-demo-deadbeef'],
    ['the path of its former directory', () => path.join(root, 'tasks', 'task-demo-deadbeef')],
    ['that path with a trailing slash', () => `${path.join(root, 'tasks', 'task-demo-deadbeef')}/`]
  ])('says task-archived for an ended task named by %s, without the index', async (_label, selector) => {
    await writeTask(archiveOf('deadbeef'), 'deadbeef', 'demo');
    const read = vi.spyOn(fs, 'readFile');
    const error = await failure(find(selector()));
    expect(error).toMatchObject({
      code: 'CONFIG_ERROR', exitCode: 3, message: `Task not found: ${selector()}`,
      hint: `This task has ended and is no longer active; its files are in ${archiveOf('deadbeef')}. \`betty archive show deadbeef --json\` says what it ended with and finds a file by its former path.`
    });
    expect(error.details).toEqual({
      ...given(selector()), subcode: 'task-archived', retryable: false,
      archived: [{ id: 'deadbeef', slug: 'demo', archiveRoot: archiveOf('deadbeef') }]
    });
    expect(read.mock.calls.map(([file]) => String(file))).not.toContain(indexFile());
  });

  it('finds an ended task by slug in the index, and prefers an active task over it', async () => {
    await fs.mkdir(archiveOf('deadbeef'));
    await fs.writeFile(indexFile(), `${indexLine('deadbeef', 'demo')}\n`);
    const error = await failure(find('demo'));
    expect(error.message).toBe('Task not found: demo');
    expect(error.details).toEqual({
      ...given('demo'), subcode: 'task-archived', retryable: false,
      // The directory under this root, not the path that the line recorded.
      archived: [{ id: 'deadbeef', slug: 'demo', archiveRoot: archiveOf('deadbeef'), endedAt: '2026-10-01T00:00:00.000Z' }]
    });
    await writeTask(path.join(root, 'tasks', 'task-demo-cafebabe'), 'cafebabe', 'demo');
    await expect(find('demo')).resolves.toBeDefined();
  });

  it('looks into the archive of a root that has no tasks directory', async () => {
    await fs.rmdir(path.join(root, 'tasks'));
    await fs.mkdir(archiveOf('deadbeef'));
    for (const selector of ['deadbeef', path.join(root, 'tasks', 'task-demo-deadbeef')]) {
      expect((await failure(find(selector))).details).toMatchObject({ subcode: 'task-archived', archived: [{ id: 'deadbeef' }] });
    }
    expect((await failure(find('missing'))).details).toMatchObject({ subcode: 'task-not-found' });
  });
});

describe('findArchivedTasks', () => {
  it('lists the ended tasks of a slug newest first, at most five, each once', async () => {
    const ids = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
    for (const id of ids) await fs.mkdir(archiveOf(id));
    const day = (index: number) => `2026-10-0${index + 1}T00:00:00.000Z`;
    await fs.writeFile(indexFile(), [...ids.map((id, index) => indexLine(id, 'demo', day(index))), indexLine('a6', 'demo', day(0))].join('\n'));
    expect((await findArchivedTasks(root, 'demo')).map(({ id, endedAt }) => [id, endedAt])).toEqual(
      ['a6', 'a5', 'a4', 'a3', 'a2'].map((id) => [id, day(ids.indexOf(id))])
    );
    const error = await failure(resolveTask(root, 'demo'));
    expect(error.hint).toBe(`The tasks with this slug have ended and are no longer active; the files of the most recent one are in ${archiveOf('a6')}, and details.archived lists the tasks, newest first. \`betty archive show a6 --json\` says what that one ended with and finds a file by its former path.`);
  });

  it('lists a task with several lines once, with the latest end time', async () => {
    for (const id of ['a1', 'a2']) await fs.mkdir(archiveOf(id));
    const [first, second, third] = [1, 2, 3].map((day) => `2026-10-0${day}T00:00:00.000Z`);
    await fs.writeFile(indexFile(), [indexLine('a1', 'demo', second), indexLine('a1', 'demo', third), indexLine('a2', 'demo', first)].join('\n'));
    expect((await findArchivedTasks(root, 'demo')).map(({ id, endedAt }) => [id, endedAt])).toEqual([['a1', third], ['a2', first]]);
  });

  it('finds a slug in the manifests of the archives that have no line, after those that have one', async () => {
    for (const id of ['b1', 'b2', 'b3']) await writeTask(archiveOf(id), id, id === 'b2' ? 'other' : 'demo');
    await fs.mkdir(archiveOf('empty'));
    await fs.writeFile(indexFile(), `${indexLine('b3', 'demo')}\n`);
    expect(await findArchivedTasks(root, 'demo')).toMatchObject([{ id: 'b3', endedAt: '2026-10-01T00:00:00.000Z' }, { id: 'b1', slug: 'demo' }]);
    await fs.rm(indexFile());
    expect((await findArchivedTasks(root, 'other')).map(({ id }) => id)).toEqual(['b2']);
  });

  it('puts a task whose line has no usable end time last, without the field', async () => {
    for (const id of ['a1', 'a2', 'a3']) await fs.mkdir(archiveOf(id));
    await fs.writeFile(indexFile(), [indexLine('a1', 'demo', 'yesterday'), indexLine('a2', 'demo', 7), indexLine('a3', 'demo')].join('\n'));
    expect(await findArchivedTasks(root, 'demo')).toEqual([
      { id: 'a3', slug: 'demo', archiveRoot: archiveOf('a3'), endedAt: '2026-10-01T00:00:00.000Z' },
      { id: 'a1', slug: 'demo', archiveRoot: archiveOf('a1') },
      { id: 'a2', slug: 'demo', archiveRoot: archiveOf('a2') }
    ]);
  });

  it('skips damaged lines, other tasks, deleted archives and ids that are no plain name', async () => {
    await fs.mkdir(archiveOf('good'));
    await fs.mkdir(archiveOf('staged.terminating-1-2'));
    await fs.writeFile(indexFile(), [
      '{"id":"good","slug":"demo"', '', 'null', '"demo"', '{"slug":"demo"}', '{"id":7,"slug":"demo"}',
      // Only the workspace name is the word that was asked for.
      JSON.stringify({ id: 'good', slug: 'other', workspaceName: 'demo' }),
      ...['deleted', '', '.', '..', '../tasks', 'staged.terminating-1-2', 'index.jsonl'].map((id) => indexLine(id, 'demo')),
      indexLine('good', 'demo')
    ].join('\n'));
    expect((await findArchivedTasks(root, 'demo')).map(({ id }) => id)).toEqual(['good']);
  });

  it('parses only the lines that contain the slug', async () => {
    await fs.mkdir(archiveOf('good'));
    await fs.writeFile(indexFile(), [...Array.from({ length: 500 }, (_, index) => indexLine(`id-${index}`, `other-${index}`)), indexLine('good', 'demo')].join('\n'));
    const parse = vi.spyOn(JSON, 'parse');
    expect(await findArchivedTasks(root, 'demo')).toHaveLength(1);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('takes no staging directory, file, special name or path outside tasks/ for an archived task', async () => {
    await fs.mkdir(archiveOf('deadbeef.terminating-1-2'));
    await fs.mkdir(archiveOf('deadbeef'));
    await fs.writeFile(indexFile(), '');
    for (const input of ['deadbeef.terminating-1-2', 'index.jsonl', '.', '..', 'task-', '/', path.join(root, 'elsewhere', 'task-demo-deadbeef'), path.join(root, 'tasks', 'task-demo-deadbeef', 'context')]) {
      expect(await findArchivedTasks(root, input), input).toEqual([]);
    }
  });

  it('compares the slug of a directory name with the archived manifest, and takes no other task with that id', async () => {
    await writeTask(archiveOf('deadbeef'), 'deadbeef', 'fix-login');
    const found = [{ id: 'deadbeef', slug: 'fix-login', archiveRoot: archiveOf('deadbeef') }];
    const tasks = path.join(root, 'tasks');
    for (const name of ['task-fix-login-deadbeef', 'deadbeef']) expect(await findArchivedTasks(root, name), name).toEqual(found);
    expect(await findArchivedTasks(root, path.join(tasks, 'task-fix-login-deadbeef'))).toEqual(found);
    for (const name of ['task-other-deadbeef', 'task-login-deadbeef', 'task-deadbeef', 'task--deadbeef']) {
      expect(await findArchivedTasks(root, name), name).toEqual([]);
      expect(await findArchivedTasks(root, path.join(tasks, name)), name).toEqual([]);
    }
    expect((await failure(resolveTask(root, 'task-other-deadbeef'))).details).toEqual({ input: 'task-other-deadbeef', subcode: 'task-not-found', retryable: false });
    // Nothing to compare with: the id decides, as before.
    await fs.writeFile(path.join(archiveOf('deadbeef'), manifestRelativePath), 'task: [\nrepos: {}\n');
    expect(await findArchivedTasks(root, 'task-other-deadbeef')).toEqual([{ id: 'deadbeef', archiveRoot: archiveOf('deadbeef') }]);
  });

  it('still finds a slug that itself looks like a directory name', async () => {
    // `start "task fix login"` has the slug task-fix-login, and `start` hashes a name without ASCII letters to task-<hash>.
    for (const [id, slug] of [['a1', 'task-fix-login'], ['a2', 'task-1a2b3c4d']]) {
      await fs.mkdir(archiveOf(id!));
      await fs.appendFile(indexFile(), `${indexLine(id!, slug!)}\n`);
      expect(await findArchivedTasks(root, slug!)).toMatchObject([{ id, slug }]);
    }
  });

  it('leaves out the slug of an archive whose manifest cannot be read', async () => {
    await fs.mkdir(path.join(archiveOf('deadbeef'), 'context'), { recursive: true });
    await fs.writeFile(path.join(archiveOf('deadbeef'), manifestRelativePath), 'task: [\nrepos: {}\n');
    expect(await findArchivedTasks(root, 'deadbeef')).toEqual([{ id: 'deadbeef', archiveRoot: archiveOf('deadbeef') }]);
  });

  it('matches the path of a task directory through a symlinked root', async () => {
    const alias = path.join(await makeTempDir('betty-archived-alias-'), 'alias');
    await fs.symlink(root, alias);
    await fs.mkdir(archiveOf('deadbeef'));
    expect(await findArchivedTasks(root, path.join(alias, 'tasks', 'task-demo-deadbeef'))).toMatchObject([{ id: 'deadbeef' }]);
  });
});

describe('an ended task in a real root', () => {
  it('is reported by a command that takes a task, and nothing is written', async () => {
    const started = await runCli(['--root', root, 'init', '--json']);
    expect(started.exitCode).toBe(0);
    const { data } = JSON.parse((await runCli(['--root', root, '--json', 'start', 'demo'])).stdout);
    expect((await runCli(['--root', root, '--json', 'end', data.task.id, '--execute', '--archive-untracked', '--reclaim-sync'])).exitCode).toBe(0);
    const index = await fs.readFile(indexFile(), 'utf8');
    const files = await fs.readdir(archiveOf(data.task.id), { recursive: true });
    for (const selector of ['demo', data.task.id, path.basename(data.taskRoot), data.taskRoot]) {
      const result = await runCli(['--root', root, '--json', 'status', selector]);
      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stderr).error).toMatchObject({
        code: 'CONFIG_ERROR', message: `Task not found: ${selector}`,
        details: { subcode: 'task-archived', retryable: false, archived: [{ id: data.task.id, slug: 'demo', archiveRoot: archiveOf(data.task.id) }] }
      });
    }
    expect(await fs.readFile(indexFile(), 'utf8')).toBe(index);
    expect(await fs.readdir(archiveOf(data.task.id), { recursive: true })).toEqual(files);
  });
});
