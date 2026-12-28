// The options of `ls`: --match, --parent, --limit and --fields, alone and together, and the listing without them.
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initRoot } from './init.js';
import { manifestRelativePath, writeManifest } from './manifest.js';
import { LIST_FIELDS } from './task-list.js';
import type { Manifest, ManifestRepo } from './types.js';
import { addBusinessRepo, addRepo, jsonSchemaDirectory, makeSourceRepo, makeTempDir, removeTemporaries, rootPaths, runCli } from './testing/index.js';
import { externalTimeout } from './testing/external-timeout.js';

const schema = JSON.parse(await fs.readFile(path.join(jsonSchemaDirectory(), 'list-result.schema.json'), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: false }).addSchema(schema, 'list');
const validPlain = ajv.getSchema('list')!;
const validFields = ajv.getSchema('list#/$defs/selectedFieldsResult')!;

let root = '';
let tasksDir = '';

beforeEach(async () => {
  root = await makeTempDir('betty-ls-options-');
  await initRoot(root);
  tasksDir = rootPaths(root).tasks;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTemporaries();
});

type Entry = Record<string, any>;

async function ls(...args: string[]): Promise<Entry[]> {
  const result = await runCli(['--json', 'ls', ...args], { root });
  expect(result.exitCode, result.stderr).toBe(0);
  const envelope = JSON.parse(result.stdout);
  const validate = args.includes('--fields') ? validFields : validPlain;
  expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
  return envelope.data;
}

async function failure(...args: string[]): Promise<{ exitCode: number; error: Entry }> {
  const result = await runCli(['--json', 'ls', ...args], { root });
  expect(result.stdout).toBe('');
  return { exitCode: result.exitCode, error: JSON.parse(result.stderr).error };
}

const names = (entries: Entry[]) => entries.map((entry) => entry.name);
const slugs = (entries: Entry[]) => entries.map((entry) => entry.slug ?? entry.name).sort();

interface TaskInput { workspaceName?: string; createdAt?: string; parent?: string; repos?: Record<string, ManifestRepo> }

async function task(id: string, slug: string, input: TaskInput = {}): Promise<string> {
  const taskRoot = path.join(tasksDir, `task-${slug}-${id}`);
  const manifest: Manifest = {
    schema_version: 3,
    task: {
      id, slug, workspace_name: input.workspaceName ?? null, created_at: input.createdAt ?? '2026-09-12T08:00:00.000Z',
      ...(input.parent ? { parent_id: input.parent } : {})
    },
    defaults: { freshness_window_seconds: 300 },
    repos: input.repos ?? {}
  };
  await writeManifest(taskRoot, manifest);
  return taskRoot;
}

async function unreadable(name: string): Promise<string> {
  const taskRoot = path.join(tasksDir, name);
  await fs.mkdir(path.join(taskRoot, 'context'), { recursive: true });
  await fs.writeFile(path.join(taskRoot, manifestRelativePath), 'a: [1\n');
  return taskRoot;
}

function repo(name: string, extra: { businesses?: string[]; readOnly?: boolean; baseRef?: string; checkout?: Record<string, unknown> } = {}): ManifestRepo {
  return {
    source: { canonical: `git@example.local:team/${name}.git`, value: `git@example.local:team/${name}.git`, type: 'git_url', preference: 'git-url-first', git_url: `git@example.local:team/${name}.git`, local_path: null },
    cache: `/cache/${name}.git`, path: `repos/team/${name}`, base_ref: extra.baseRef ?? 'main', base_ref_resolved_sha: null, task_branch: 'task/demo/a1', read_only: extra.readOnly ?? false,
    runtime: { checkout: extra.checkout ?? { type: 'full' }, materialization: { type: extra.checkout ? 'custom' : 'worktree' }, ...(extra.businesses ? { businesses: extra.businesses } : {}) },
    fetch: { last_at: null, last_status: 'unfetched' }
  };
}

describe('ls without options', () => {
  it('prints byte for byte what it always did: every task in the order of the directory, with these fields in this order', async () => {
    await task('a1', 'demo', { workspaceName: 'Demo space', repos: { web: repo('web', { businesses: ['shop'] }) } });
    await task('b2', 'kid', { parent: 'a1', createdAt: '2026-09-13T08:00:00.000Z' });
    await unreadable('task-broken-c3');
    const expected: Record<string, unknown> = {
      'task-demo-a1': {
        name: 'task-demo-a1', id: 'a1', slug: 'demo', workspaceName: 'Demo space', workspaceFile: 'Demo space.code-workspace',
        workspacePath: path.join(tasksDir, 'task-demo-a1', 'Demo space.code-workspace'), root: path.join(tasksDir, 'task-demo-a1'), createdAt: '2026-09-12T08:00:00.000Z', repoCount: 1
      },
      'task-kid-b2': {
        name: 'task-kid-b2', id: 'b2', slug: 'kid', workspaceName: null, workspaceFile: 'kid.code-workspace',
        workspacePath: path.join(tasksDir, 'task-kid-b2', 'kid.code-workspace'), root: path.join(tasksDir, 'task-kid-b2'), createdAt: '2026-09-13T08:00:00.000Z', repoCount: 0, parentId: 'a1'
      }
    };
    const json = await runCli(['--json', 'ls'], { root });
    const listed = JSON.parse(json.stdout).data as Entry[];
    const broken = listed.find((entry) => entry.name === 'task-broken-c3')!;
    expect(Object.keys(broken)).toEqual(['name', 'root', 'error']);
    expected['task-broken-c3'] = broken;
    const data = (await fs.readdir(tasksDir)).map((name) => expected[name]);
    expect(data).not.toContain(undefined);
    expect(json).toEqual({ exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, command: 'ls', data }, null, 2) });
    expect(await runCli(['ls'], { root })).toEqual({ exitCode: 0, stderr: '', stdout: JSON.stringify(data, null, 2) });
    expect(validPlain(JSON.parse(json.stdout))).toBe(true);
  });
});

describe('ls --match', () => {
  it('finds the text in the directory name, the slug or the workspace name, in any case', async () => {
    await task('a1', 'fix-login', { workspaceName: 'Checkout Page' });
    await task('b2', 'other', { workspaceName: 'Ünïcode Näme' });
    await unreadable('task-Broken-c3');
    // A directory renamed by hand: only the manifest has the slug.
    await fs.rename(path.join(tasksDir, 'task-other-b2'), path.join(tasksDir, 'moved'));
    expect(slugs(await ls('--match', 'LOGIN'))).toEqual(['fix-login']);
    expect(slugs(await ls('--match', 'checkout p'))).toEqual(['fix-login']);
    expect(slugs(await ls('--match', 'Other'))).toEqual(['other']);
    expect(slugs(await ls('--match', 'MOVED'))).toEqual(['other']);
    expect(slugs(await ls('--match', 'ÜNÏCODE'))).toEqual(['other']);
    // Of a task whose manifest cannot be read, only the directory name is known.
    expect((await ls('--match', 'broken'))[0]).toMatchObject({ name: 'task-Broken-c3', error: { code: 'CONFIG_ERROR' } });
    expect(await ls('--match', 'nothing')).toEqual([]);
  });

  it('keeps the order of the directory, and takes a text, not a pattern', async () => {
    for (const [id, slug] of [['a1', 'one'], ['b2', 'two'], ['c3', 'one-more']]) await task(id!, slug!);
    expect(names(await ls('--match', 'one'))).toEqual((await fs.readdir(tasksDir)).filter((name) => name.includes('one')));
    expect(await ls('--match', '.*')).toEqual([]);
  });

  it('refuses an empty text', async () => {
    expect(await failure('--match', '')).toMatchObject({ exitCode: 1, error: { code: 'VALIDATION_ERROR', message: 'Invalid --match value.' } });
  });
});

describe('ls --parent', () => {
  beforeEach(async () => {
    await task('a1', 'main');
    await task('b2', 'kid-one', { parent: 'a1' });
    await task('c3', 'kid-two', { parent: 'a1' });
    await task('d4', 'alone');
    // Left by a parent that has ended: its manifest could not be read at that time.
    await task('e5', 'orphan', { parent: 'f6' });
    await unreadable('task-broken-a1');
  });

  it('lists the direct children of a task named by id, slug or directory name', async () => {
    for (const parent of ['a1', 'main', 'task-main-a1', ' a1 ']) expect(slugs(await ls('--parent', parent)), parent).toEqual(['kid-one', 'kid-two']);
    expect((await ls('--parent', 'a1')).every((entry) => entry.parentId === 'a1')).toBe(true);
  });

  it('finds a child that an ended task left by the id of that task', async () => {
    expect(slugs(await ls('--parent', 'f6'))).toEqual(['orphan']);
  });

  it('is empty for an active task without children, also when another filter leaves none', async () => {
    expect(await ls('--parent', 'alone')).toEqual([]);
    expect(await ls('--parent', 'a1', '--match', 'nothing')).toEqual([]);
    // The ended parent does have a child, so this is no unknown task.
    expect(await ls('--parent', 'f6', '--match', 'nothing')).toEqual([]);
  });

  it('fails for a task that is not known, and says when it has ended', async () => {
    const unknown = await failure('--parent', 'nope');
    expect(unknown).toMatchObject({ exitCode: 3, error: { code: 'CONFIG_ERROR', message: 'Task not found: nope', details: { subcode: 'task-not-found', retryable: false } } });
    // No loose match: `mai` names no task.
    expect((await failure('--parent', 'mai')).error.details.subcode).toBe('task-not-found');
    await writeManifest(path.join(rootPaths(root).archive, 'f7'), {
      schema_version: 3, task: { id: 'f7', slug: 'gone', workspace_name: null, created_at: '2026-09-12T08:00:00.000Z' }, defaults: { freshness_window_seconds: 300 }, repos: {}
    });
    expect((await failure('--parent', 'task-gone-f7')).error.details).toMatchObject({ subcode: 'task-archived', archived: [{ id: 'f7', slug: 'gone' }] });
    expect((await failure('--parent', '')).error).toMatchObject({ code: 'CONFIG_ERROR', message: 'Task argument is required.' });
  });

  it('leaves out a child whose manifest cannot be read, which the listing without it shows', async () => {
    await fs.writeFile(path.join(tasksDir, 'task-kid-one-b2', manifestRelativePath), 'a: [1\n');
    expect(slugs(await ls('--parent', 'a1'))).toEqual(['kid-two']);
    expect((await ls()).find((entry) => entry.name === 'task-kid-one-b2')).toMatchObject({ error: { code: 'CONFIG_ERROR' } });
  });

  // An empty list would say that the task has no children, though they are in the root of the task.
  it('fails for the path of a task, and for any name of a task in another agent root', async () => {
    const own = path.join(tasksDir, 'task-main-a1');
    const here = { root, tasksDir };
    root = await makeTempDir('betty-ls-elsewhere-');
    await initRoot(root);
    tasksDir = rootPaths(root).tasks;
    const elsewhere = await task('x1', 'far');
    await task('y2', 'far-kid', { parent: 'x1' });
    expect(slugs(await ls('--parent', 'far'))).toEqual(['far-kid']);
    ({ root, tasksDir } = here);
    vi.spyOn(process, 'cwd').mockReturnValue(elsewhere);
    for (const parent of [elsewhere, `${elsewhere}/`, '.', 'x1', 'far', path.basename(elsewhere), own]) {
      expect(await failure('--parent', parent), parent).toMatchObject({
        exitCode: 3,
        error: { code: 'CONFIG_ERROR', message: `Task not found: ${parent}`, hint: 'Pass an exact active task id, slug, or task directory name.', details: { subcode: 'task-not-found', retryable: false } }
      });
    }
  });

  it('fails like status for the directory name of a task whose manifest cannot be read', async () => {
    expect((await failure('--parent', 'task-broken-a1')).error).toMatchObject({ code: 'CONFIG_ERROR', message: expect.stringContaining('YAML is invalid') });
  });
});

describe('ls --parent with tasks that end', () => {
  it('lists the children until they have ended, and says of the parent that it has ended once it could', async () => {
    const source = await makeSourceRepo(await makeTempDir('betty-ls-family-'), 'web');
    await addRepo(root, 'web', { localPath: source });
    const run = async (...args: string[]) => {
      const result = await runCli(['--json', ...args], { root });
      return { code: result.exitCode, ...JSON.parse(result.stdout || result.stderr) };
    };
    const { id, slug } = (await run('start', 'main', '--repo', 'web', '--no-refresh-local')).data.task;
    expect((await run('child', 'create', 'main', 'kid', '--repo', 'web')).code).toBe(0);
    const [main] = await ls('--match', 'main');
    for (const parent of [id, slug, main!.name]) expect(slugs(await ls('--parent', parent)), parent).toEqual(['kid']);
    expect(await run('end', 'main', '--execute')).toMatchObject({ code: 2, error: { code: 'BLOCKING_STATE' } });
    expect((await run('end', 'kid', '--execute', '--reclaim-sync')).code).toBe(0);
    expect(await ls('--parent', id)).toEqual([]);
    expect((await run('end', 'main', '--execute', '--reclaim-sync')).code).toBe(0);
    for (const parent of [id, slug, main!.name]) {
      expect(await failure('--parent', parent), parent).toMatchObject({ exitCode: 3, error: { code: 'CONFIG_ERROR', details: { subcode: 'task-archived', archived: [{ id, slug }] } } });
    }
  }, externalTimeout(60_000));
});

describe('ls --limit', () => {
  it('lists the newest tasks first, equal times by directory name, odd times and unreadable manifests last', async () => {
    await task('a1', 'old', { createdAt: '2026-01-01T00:00:00.000Z' });
    await task('b2', 'new', { createdAt: '2026-03-01T00:00:00.000Z' });
    await task('d4', 'same', { createdAt: '2026-02-01T00:00:00.000Z' });
    // The same moment in another notation.
    await task('c3', 'same', { createdAt: '2026-02-01T01:00:00+01:00' });
    await task('e5', 'odd', { createdAt: 'yesterday' });
    await unreadable('task-z-broken');
    await unreadable('task-a-broken');
    const order = ['task-new-b2', 'task-same-c3', 'task-same-d4', 'task-old-a1', 'task-odd-e5', 'task-a-broken', 'task-z-broken'];
    for (const limit of [1, 2, 3, 6, 7, 50]) expect(names(await ls('--limit', String(limit))), String(limit)).toEqual(order.slice(0, limit));
  });

  it.each(['0', '-1', '1.5', 'all', ''])('refuses %j', async (value) => {
    expect(await failure('--limit', value)).toMatchObject({ exitCode: 1, error: { code: 'VALIDATION_ERROR', message: 'Invalid --limit value.', details: { value } } });
  });
});

describe('ls --fields', () => {
  it('prints the named fields in the named order, each with the value of the plain listing', async () => {
    await task('a1', 'main', { workspaceName: 'Main' });
    await task('b2', 'kid', { parent: 'a1' });
    const plain = Object.fromEntries((await ls()).map((entry) => [entry.id, entry]));
    for (const entry of await ls('--fields', 'slug, id,name')) {
      expect(Object.keys(entry)).toEqual(['slug', 'id', 'name']);
      expect(entry).toEqual({ slug: plain[entry.id]!.slug, id: entry.id, name: plain[entry.id]!.name });
    }
    const all = await ls('--fields', LIST_FIELDS.join(','));
    for (const { repos: _repos, businesses: _businesses, realPath: _realPath, lastActivityAt: _lastActivityAt, ...entry } of all) expect(entry).toEqual(plain[entry.id]);
    // parentId is absent for a task without a parent, as in the plain listing.
    expect(await ls('--match', 'main', '--fields', 'id,parentId')).toEqual([{ id: 'a1' }]);
    expect(await ls('--match', 'kid', '--fields', 'parentId,id,id')).toEqual([{ parentId: 'a1', id: 'b2' }]);
  });

  it('reads the repos and the businesses from the manifest', async () => {
    await task('a1', 'main', { repos: {
      web: repo('web', { businesses: ['shop', 'blog'], baseRef: 'release/1' }),
      api: repo('api', { businesses: ['shop'], readOnly: true }),
      // A checkout type whose plugin is not loaded.
      app: repo('app', { checkout: { type: 'custom', selection: ['x'] } })
    } });
    await task('b2', 'bare');
    const [main] = await ls('--match', 'main', '--fields', 'repos,businesses');
    expect(main).toEqual({
      repos: [
        { name: 'web', path: 'repos/team/web', taskBranch: 'task/demo/a1', baseRef: 'release/1', checkout: { type: 'full' }, readOnly: false },
        { name: 'api', path: 'repos/team/api', taskBranch: 'task/demo/a1', baseRef: 'main', checkout: { type: 'full' }, readOnly: true },
        { name: 'app', path: 'repos/team/app', taskBranch: 'task/demo/a1', baseRef: 'main', checkout: { type: 'custom' }, readOnly: false }
      ],
      businesses: ['shop', 'blog']
    });
    expect(await ls('--match', 'bare', '--fields', 'repos,businesses')).toEqual([{ repos: [], businesses: [] }]);
  });

  it('resolves symbolic links in realPath only', async () => {
    const taskRoot = await task('a1', 'main');
    const alias = path.join(await makeTempDir('betty-ls-alias-'), 'alias');
    await fs.symlink(root, alias);
    const result = await runCli(['--json', 'ls', '--fields', 'root,realPath'], { root: alias });
    expect(JSON.parse(result.stdout).data).toEqual([{ root: path.join(alias, 'tasks', 'task-main-a1'), realPath: await fs.realpath(taskRoot) }]);
  });

  it('leaves the entry of a task whose manifest cannot be read whole', async () => {
    await task('a1', 'main');
    await unreadable('task-broken-c3');
    const plain = (await ls()).find((entry) => entry.error)!;
    const listed = await ls('--fields', 'slug,lastActivityAt');
    expect(listed).toContainEqual(plain);
    expect(listed).toHaveLength(2);
  });

  it('refuses unknown and empty names and lists the valid ones', async () => {
    for (const [value, unknown] of [['id,nme,Slug', ['nme', 'Slug']], ['id,', ['']], ['', ['']], ['error', ['error']]] as const) {
      expect(await failure('--fields', value)).toMatchObject({ exitCode: 1, error: { code: 'VALIDATION_ERROR', message: 'Unknown ls field.', details: { unknown, fields: [...LIST_FIELDS] } } });
    }
  });

  it('reports a field that cannot be read like a manifest that cannot, and leaves out a task that ends meanwhile', async () => {
    const [broken, ending] = [await task('a1', 'main'), await task('b2', 'ending')];
    await task('c3', 'fine');
    const realpath = fs.realpath.bind(fs);
    vi.spyOn(fs, 'realpath').mockImplementation((async (target: string) => {
      if (target === broken) throw new Error('no access');
      if (target === ending) await fs.rename(ending, `${ending}.terminating-1-x`);
      return realpath(target);
    }) as never);
    const listed = await ls('--fields', 'name,realPath');
    expect(names(listed).sort()).toEqual(['task-fine-c3', 'task-main-a1']);
    expect(listed.find((entry) => entry.name === 'task-main-a1')).toEqual({ name: 'task-main-a1', root: broken, error: { code: 'UNEXPECTED_ERROR', message: 'no access' } });
  });

  it('has a schema for the selected fields that does not loosen the one of the plain listing', async () => {
    const envelope = (entry: Entry) => ({ ok: true, command: 'ls', data: [entry] });
    const failed = { name: 'task-b-2', root: '/r2', error: { code: 'CONFIG_ERROR', message: 'm' } };
    expect([validPlain(envelope({ name: 'task-a-1', id: '1' })), validFields(envelope({ name: 'task-a-1', id: '1' }))]).toEqual([false, true]);
    expect([validPlain(envelope(failed)), validFields(envelope(failed))]).toEqual([true, true]);
    expect([validPlain(envelope({ ...failed, id: '2' })), validFields(envelope({ ...failed, id: '2' }))]).toEqual([false, false]);
    expect(validFields(envelope({ idle: true }))).toBe(false);
    const extra = LIST_FIELDS.slice(LIST_FIELDS.indexOf('repos'));
    expect(extra).toEqual(['repos', 'businesses', 'realPath', 'lastActivityAt']);
    expect(Object.keys(schema.$defs.selectedFieldsResult.properties.data.items.oneOf[0].properties)).toEqual([...LIST_FIELDS]);
    expect(Object.keys(schema.properties.data.items.oneOf[0].properties)).toEqual(LIST_FIELDS.filter((field) => !extra.includes(field)));

    // What the plain listing prints passes with both, and with any of the other four fields only with the one for them.
    await task('a1', 'main', { repos: { web: repo('web', { businesses: ['shop'] }) } });
    await task('b2', 'kid', { parent: 'a1' });
    const [plain, all] = [await ls('--limit', '9'), await ls('--limit', '9', '--fields', LIST_FIELDS.join(','))];
    expect([validPlain({ ok: true, command: 'ls', data: plain }), validFields({ ok: true, command: 'ls', data: plain })]).toEqual([true, true]);
    for (const [index, entry] of plain.entries()) {
      for (const field of extra) {
        const more = envelope({ ...entry, [field]: all[index]![field] });
        expect([validPlain(more), validFields(more)], field).toEqual([false, true]);
      }
    }
  });

  it('has a schema for the selected fields that can be taken out of its file with the definitions', async () => {
    const selected = schema.$defs.selectedFieldsResult;
    // Alone, it says what is missing. A reference to its own place in the file would lead back to itself without end.
    expect(() => new Ajv2020({ strict: false }).compile(selected)).toThrow(/can't resolve reference #\/\$defs\//);
    const alone = new Ajv2020({ strict: false }).compile({ ...selected, $defs: schema.$defs });
    await task('a1', 'main', { repos: { web: repo('web') } });
    await unreadable('task-broken-c3');
    for (const fields of ['parentId', 'id,repos', LIST_FIELDS.join(',')]) {
      expect(alone({ ok: true, command: 'ls', data: await ls('--fields', fields) }), JSON.stringify(alone.errors)).toBe(true);
    }
    expect(alone({ ok: true, command: 'ls', data: [{ id: 1 }] })).toBe(false);
    const references = [...JSON.stringify(schema).matchAll(/"\$ref":"([^"]*)"/g)].map((match) => match[1]!);
    expect(new Set(references)).toEqual(new Set([...LIST_FIELDS, 'unreadableTask'].map((name) => `#/$defs/${name}`)));
  });
});

describe('lastActivityAt', () => {
  const activity = async (match = 'main') => (await ls('--match', match, '--fields', 'lastActivityAt'))[0]!.lastActivityAt;
  const file = async (taskRoot: string, name: string, time: string) => {
    const target = path.join(taskRoot, 'context', name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, 'x');
    await fs.utimes(target, new Date(time), new Date(time));
  };

  it('is the newest of the creation, current-task.md and the files directly in notes/', async () => {
    const taskRoot = await task('a1', 'main', { createdAt: '2026-01-01T00:00:00Z' });
    expect(await activity()).toBe('2026-01-01T00:00:00.000Z');
    await file(taskRoot, 'current-task.md', '2025-12-01T00:00:00.000Z');
    expect(await activity()).toBe('2026-01-01T00:00:00.000Z');
    await file(taskRoot, 'current-task.md', '2026-01-02T00:00:00.000Z');
    expect(await activity()).toBe('2026-01-02T00:00:00.000Z');
    await file(taskRoot, 'notes/log.md', '2026-01-03T00:00:00.000Z');
    await file(taskRoot, 'notes/older.md', '2025-01-03T00:00:00.000Z');
    expect(await activity()).toBe('2026-01-03T00:00:00.000Z');
    // Neither a directory in notes/ and what is in it, nor any other file of the task.
    await file(taskRoot, 'notes/deep/new.md', '2026-02-01T00:00:00.000Z');
    await file(taskRoot, 'runs/index.jsonl', '2026-02-01T00:00:00.000Z');
    await file(taskRoot, 'result.md', '2026-02-01T00:00:00.000Z');
    await file(taskRoot, 'child-results/task-kid-b2/result.md', '2026-02-01T00:00:00.000Z');
    // Nor the work of a child task.
    await file(await task('b2', 'kid', { parent: 'a1' }), 'notes/log.md', '2026-02-01T00:00:00.000Z');
    // A link to nothing has no time.
    await fs.symlink('nowhere', path.join(taskRoot, 'context', 'notes', 'dangling.md'));
    expect(await activity()).toBe('2026-01-03T00:00:00.000Z');
  });

  it('goes by the files when the creation time is no date, and is null when nothing has a time', async () => {
    const taskRoot = await task('a1', 'main', { createdAt: 'yesterday' });
    expect(await activity()).toBeNull();
    await file(taskRoot, 'current-task.md', '2026-01-02T00:00:00.000Z');
    expect(await activity()).toBe('2026-01-02T00:00:00.000Z');
  });

  it('is null, not an older time, when the notes cannot be looked at', async () => {
    const taskRoot = await task('a1', 'main');
    await fs.symlink('notes', path.join(taskRoot, 'context', 'notes'));
    expect(await activity()).toBeNull();
  });

  it('is read only when it is named', async () => {
    const taskRoot = await task('a1', 'main');
    await file(taskRoot, 'notes/log.md', '2026-01-03T00:00:00.000Z');
    const readdir = vi.spyOn(fs, 'readdir');
    const notes = path.join(taskRoot, 'context', 'notes');
    await ls('--fields', 'name,repos,businesses,realPath');
    await ls();
    expect(readdir.mock.calls.map(([target]) => String(target))).not.toContain(notes);
    await activity();
    expect(readdir.mock.calls.map(([target]) => String(target))).toContain(notes);
  });

  it('is not changed by commands that only read the task, or that plan', async () => {
    const source = await makeSourceRepo(await makeTempDir('betty-ls-source-'), 'web');
    await addRepo(root, 'web', { localPath: source });
    await addBusinessRepo(root, 'shop', 'web', { type: 'full' });
    const started = await runCli(['--json', 'start', 'main', '--business-repo', 'shop/web', '--no-refresh-local'], { root });
    expect(started.exitCode, started.stderr).toBe(0);
    const { taskRoot, task: { id } } = JSON.parse(started.stdout).data;
    const context = path.join(taskRoot, 'context');
    const watched = [path.join(context, 'manifest.yaml'), path.join(context, 'current-task.md'), ...(await fs.readdir(path.join(context, 'notes'))).map((name) => path.join(context, 'notes', name))];
    const old = new Date('2020-01-01T00:00:00.000Z');
    for (const target of watched) await fs.utimes(target, old, old);
    const before = await activity();
    for (const command of [
      ['ls'], ['status', 'main'], ['doctor', 'main'], ['doctor', 'main', '--repair', '--dry-run'], ['locate', 'main'], ['cache', 'inspect'],
      ['hooks', 'status', '--task', 'main'], ['hooks', 'wait', '--task', 'main'], ['hooks', 'plan', 'main', '--event', 'workspace.create.after'],
      ['start', 'main', '--business-repo', 'shop/web', '--dry-run'], ['add-repo', 'main', '--business-repo', 'shop/web', '--dry-run'],
      ['remove-repo', 'main', '--repo', 'web', '--dry-run'], ['end', 'main', '--dry-run'], ['gc', '--dry-run']
    ]) {
      const result = await runCli(['--json', ...command], { root });
      expect(result.exitCode, `${command.join(' ')}: ${result.stderr}`).toBe(0);
      for (const target of watched) expect((await fs.stat(target)).mtime, `${command.join(' ')}: ${target}`).toEqual(old);
    }
    expect(await activity()).toBe(before);
    // The names have the shape they have in `start`, for the task, and in `status`, for each repo.
    const status = JSON.parse((await runCli(['--json', 'status', 'main'], { root })).stdout).data;
    expect(await ls('--fields', 'id,businesses')).toEqual([{ id, businesses: ['shop'] }]);
    expect([JSON.parse(started.stdout).data.businesses, status.repos.web.businesses]).toEqual([['shop'], ['shop']]);
  }, externalTimeout(60_000));
});

describe('the options of ls together', () => {
  it('filter first, then cut, then select the fields', async () => {
    await task('a1', 'main', { createdAt: '2026-01-09T00:00:00.000Z' });
    for (const [id, slug, day] of [['b2', 'fix-one', 1], ['c3', 'fix-two', 3], ['d4', 'fix-three', 2], ['e5', 'docs', 5]] as const) await task(id, slug, { parent: 'a1', createdAt: `2026-01-0${day}T00:00:00.000Z` });
    await task('f6', 'fix-elsewhere', { createdAt: '2026-01-08T00:00:00.000Z' });
    await unreadable('task-fix-broken');
    // docs is newer than the two, and fix-elsewhere is no child: neither takes a place in the limit.
    expect(await ls('--fields', 'slug', '--limit', '2', '--match', 'FIX', '--parent', 'main')).toEqual([{ slug: 'fix-two' }, { slug: 'fix-three' }]);
    // An unreadable task matches by its directory name, comes last and stays whole.
    const listed = await ls('--match', 'fix', '--limit', '9', '--fields', 'id');
    expect(listed.slice(0, 4)).toEqual([{ id: 'f6' }, { id: 'c3' }, { id: 'd4' }, { id: 'b2' }]);
    expect(listed[4]).toMatchObject({ name: 'task-fix-broken', error: { code: 'CONFIG_ERROR' } });
  });

  it('are refused before anything is listed', async () => {
    const readdir = vi.spyOn(fs, 'readdir');
    await failure('--fields', 'nope');
    await failure('--limit', '0');
    expect(readdir.mock.calls.map(([target]) => String(target))).not.toContain(tasksDir);
  });
});
