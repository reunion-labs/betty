// A child task whose manifest cannot be read, but still says which task is its parent, keeps the parent from ending.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initRoot } from './init.js';
import { manifestRelativePath, statesParent } from './manifest.js';
import { git } from './shell.js';
import { externalTimeout } from './testing/external-timeout.js';
import { addRepo, jsonSchemaDirectory, makeSourceRepo, makeTempDir, removeTemporaries, rootPaths, runCli } from './testing/index.js';

const validate = new Ajv2020({ allErrors: true, strict: false }).compile(JSON.parse(fsSync.readFileSync(path.join(jsonSchemaDirectory(), 'end-result.schema.json'), 'utf8')));

const PARENT = '12345678';
let base: string;
let root: string;
let tasks: string;

beforeEach(async () => {
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  base = await makeTempDir('betty-broken-children-');
  root = path.join(base, 'root');
  await initRoot(root);
  ({ tasks } = rootPaths(root));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await removeTemporaries();
});

async function run(...args: string[]): Promise<{ code: number; data: any; error: any }> {
  const result = await runCli(['--json', ...args], { root });
  const envelope = JSON.parse(result.stdout || result.stderr);
  if (args[0] === 'end' && result.exitCode === 0) expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
  return { code: result.exitCode, data: envelope.data, error: envelope.error };
}

// The text of a manifest as `writeManifest` gives it, with the fields of the task in its order.
function manifest(id: string, task: Record<string, unknown> = {}, rest: Record<string, unknown> = {}): string {
  return YAML.stringify({
    schema_version: 3, task: { id, slug: `s-${id}`, workspace_name: null, created_at: '2026-09-12T08:00:00.000Z', personal_prompt: null, ...task },
    defaults: { freshness_window_seconds: 300 }, repos: {}, ...rest
  });
}

async function task(name: string, text: string): Promise<string> {
  const taskRoot = path.join(tasks, name);
  await fs.mkdir(path.join(taskRoot, 'context'), { recursive: true });
  await fs.writeFile(path.join(taskRoot, manifestRelativePath), text);
  return taskRoot;
}

// Everything below tasks/ and archive/ but the logs of the commands.
async function state(): Promise<string[]> {
  const entries: string[] = [];
  for (const directory of ['tasks', 'archive']) {
    for (const name of (await fs.readdir(path.join(root, directory), { recursive: true }).catch(() => [])).sort()) {
      const target = path.join(root, directory, name);
      if (!name.includes(path.join('context', 'runs'))) entries.push(`${target} ${(await fs.lstat(target)).isFile() ? await fs.readFile(target, 'utf8') : ''}`);
    }
  }
  return entries;
}

const child = manifest('c1c1c1c1', { parent_id: PARENT });

describe('statesParent', () => {
  const head = 'schema_version: 3\ntask:\n  id: c1\n';
  const stated = `  parent_id: "${PARENT}"\n`;
  const tail = 'defaults: {}\nrepos: {}\n';
  const prompt = `one\n\nparent_id: ${PARENT}\n\ntwo`;

  it.each<[string, string]>([
    ['a valid manifest', child],
    ['flow style with an error behind it', `task: {id: c1, parent_id: "${PARENT}"}\nrepos: [\n`],
    ['an error behind the task', `${head}${stated}repos: [\n`],
    ['an error behind the task, with the line ends of Windows', `${head}${stated}repos: [\n`.replaceAll('\n', '\r\n')],
    ['a prompt that lost its indentation', `${head}  personal_prompt: |-\n    one\ntwo: x\nthree\n\n# four\n${stated}${tail}`],
    ['a quote that is not closed', `${head}  workspace_name: "x\n${stated}${tail}`],
    ['a quote that is not closed in the line itself', `${head}  parent_id: "${PARENT}\n${tail}`],
    ['the same key twice, one with a comment', `${head}  parent_id: other\n  parent_id: ${PARENT} # the parent\n${tail}`],
    ['the marks of a merge', `${head}<<<<<<< one\n${stated}=======\n  parent_id: other\n>>>>>>> two\n${tail}`]
  ])('finds the parent in %s', (_what, text) => {
    expect(statesParent(text, PARENT)).toBe(true);
    for (const other of ['1234567', '123456789', 'c1', '']) expect(statesParent(text, other), other).toBe(false);
  });

  // YAML makes a number of both, and of the others the same one.
  it.each([['1234e567', '1234e568'], ['00123456', '123456']])('compares an id without quotes as it is written: %s', (id, same) => {
    expect([id, same].map((value) => YAML.parse(value))).toEqual(Array.from({ length: 2 }, () => YAML.parse(id)));
    const text = `${head}  parent_id: ${id}\n${tail}`;
    expect([id, same].map((value) => statesParent(text, value))).toEqual([true, false]);
  });

  it.each<[string, string]>([
    ['an empty file', ''],
    ['a file that is no map', '- one\n'],
    ['a task that is no map', 'task: text\n'],
    ['no parent', manifest('c1')],
    ['a parent that is no text', `${head}  parent_id: ["${PARENT}"]\n${tail}`],
    ['a prompt that says it', manifest('c1', { personal_prompt: prompt })],
    ['a prompt that says it, with an error behind it', `${manifest('c1', { personal_prompt: prompt })}broken: [\n`],
    ['a prompt that says it, folded, with an error behind it', `${manifest('c1', { personal_prompt: `${'long '.repeat(40)}\n${prompt}` })}broken: [\n`],
    ['the prompt of the child of another task, with an error behind it', `${manifest('c1', { personal_prompt: prompt, parent_id: 'other' })}broken: [\n`],
    ['the key elsewhere, with an error behind it', `${head}${tail.replace('repos: {}', `repos:\n  parent_id: "${PARENT}"\n  x: [`)}`],
    ['the key in a comment, with an error behind it', `${head}  # parent_id: "${PARENT}"\nrepos: [\n`],
    // What cannot be found: the line itself is what is wrong. `end` then only names the task.
    ['a line with another indentation', `${head}   parent_id: ${PARENT}\n${tail}`],
    ['a line without its colon', `${head}  parent_id ${PARENT}\n${tail}`]
  ])('does not take %s for a parent', (_what, text) => {
    expect(statesParent(text, PARENT)).toBe(false);
  });
});

describe('end of a task with a child whose manifest cannot be read', () => {
  const broken: Array<[string, string, Record<string, unknown>]> = [
    ['is no YAML', `${child}broken: [\n`, { code: 'CONFIG_ERROR', message: expect.stringContaining('Manifest YAML is invalid'), details: { line: expect.any(Number) } }],
    ['lacks a field', child.replace(/ {2}created_at: .*\n/, ''), { message: 'Manifest schema validation failed.', details: { issues: [{ path: 'task.created_at' }] } }],
    ['has the version of a newer CLI', child.replace('schema_version: 3', 'schema_version: 4'), { hint: expect.stringContaining('`betty update apply --json`'), details: { subcode: 'unsupported-file-version', fileVersion: 4 } }],
    ['has a key that is not known, and lacks a field', child.replace('  id:', '  color: red\n  id:').replace(/ {2}created_at: .*\n/, ''), { details: { subcode: 'unknown-key', unknownKeys: ['task.color'] } }]
  ];

  it.each(broken)('is refused when it %s, and nothing changes', async (_what, text, error) => {
    const readable = await task('task-a-a1a1a1a1', manifest('a1a1a1a1', { parent_id: PARENT }));
    const unreadable = await task('task-c-c1c1c1c1', text);
    await task('task-other-d1d1d1d1', 'a: [1\n');
    const parent = await task(`task-main-${PARENT}`, manifest(PARENT));
    const before = await state();
    const dry = await run('end', PARENT, '--dry-run');
    expect(dry.code).toBe(0);
    expect(dry.data).toMatchObject({
      hasBlock: true, childrenHint: expect.stringContaining(`states this task as its parent: ${unreadable}.`),
      // Not named twice, and the other one is still only named.
      unreadableManifests: [{ name: 'task-other-d1d1d1d1', code: 'CONFIG_ERROR' }]
    });
    expect(dry.data.children).toEqual([
      { id: 'a1a1a1a1', slug: 's-a1a1a1a1', name: path.basename(readable), root: readable },
      { name: path.basename(unreadable), root: unreadable, error: expect.objectContaining({ code: 'CONFIG_ERROR', hint: expect.any(String) }) }
    ]);
    expect(dry.data.children[1].error).toMatchObject(error);
    // It is the entry of `ls`.
    expect(dry.data.children[1]).toEqual((await run('ls')).data.find((entry: any) => entry.root === unreadable));

    const refused = await run('end', PARENT, '--execute', '--archive-untracked', '--archive-unpushed', '--reclaim-sync');
    expect(refused).toMatchObject({ code: 2, error: { code: 'BLOCKING_STATE', message: 'Task has active child tasks.', details: { children: dry.data.children } } });
    expect(refused.error.hint).toBe(`End each child task before its parent; details.children lists them. ${dry.data.childrenHint}`);
    expect(await state()).toEqual(before);

    // Repaired, it is a child like any other, and the parent can end after both.
    await task('task-c-c1c1c1c1', child);
    const repaired = await run('end', PARENT, '--dry-run');
    expect(repaired.data.children.map((entry: any) => entry.id)).toEqual(['a1a1a1a1', 'c1c1c1c1']);
    expect(repaired.data).not.toHaveProperty('childrenHint');
    for (const id of ['a1a1a1a1', 'c1c1c1c1', PARENT]) expect((await run('end', id, '--execute', '--reclaim-sync')).code, id).toBe(0);
    expect(await fs.lstat(parent).catch(() => null)).toBeNull();
  });

  it.each<[string, string]>([
    ['is empty', ''],
    ['is no YAML and names another parent', `${manifest('c1c1c1c1', { parent_id: '87654321' })}broken: [\n`],
    ['is no YAML and has a prompt with the line', `${manifest('c1c1c1c1', { personal_prompt: `one\nparent_id: ${PARENT}\ntwo` })}broken: [\n`]
  ])('is only told about a task whose manifest %s', async (_what, text) => {
    await task('task-c-c1c1c1c1', text);
    await task(`task-main-${PARENT}`, manifest(PARENT));
    const dry = await run('end', PARENT);
    expect(dry.data).toMatchObject({ hasBlock: false, unreadableManifests: [{ name: 'task-c-c1c1c1c1' }] });
    for (const field of ['children', 'childrenHint']) expect(dry.data).not.toHaveProperty(field);
    expect(await run('end', PARENT, '--execute', '--reclaim-sync')).toMatchObject({ code: 0, data: { unreadableManifests: [{ name: 'task-c-c1c1c1c1' }] } });
  });

  it.skipIf(process.getuid?.() === 0)('is only told about a manifest that may not be read at all', async () => {
    const closed = path.join(await task('task-c-c1c1c1c1', child), manifestRelativePath);
    await task(`task-main-${PARENT}`, manifest(PARENT));
    await fs.chmod(closed, 0);
    expect((await run('end', PARENT)).data).toMatchObject({ hasBlock: false, unreadableManifests: [{ name: 'task-c-c1c1c1c1' }] });
  });

  it('is refused under the operation lock as well, when the child came after the first check', async () => {
    await task(`task-main-${PARENT}`, manifest(PARENT));
    const link = fs.link.bind(fs);
    let created: string | undefined;
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      created ??= String(to).includes('/workspace-locks/') ? await task('task-c-c1c1c1c1', `${child}broken: [\n`) : undefined;
      return link(from, to);
    });
    const refused = await run('end', PARENT, '--execute', '--reclaim-sync');
    expect(created).toBeDefined();
    expect(refused).toMatchObject({ code: 2, error: { code: 'BLOCKING_STATE', message: 'Task has active child tasks.', hint: expect.stringContaining(created!), details: { children: [{ root: created, error: { code: 'CONFIG_ERROR' } }], operationId: expect.any(String) } } });
    expect((await fs.readdir(tasks)).sort()).toEqual(['task-c-c1c1c1c1', `task-main-${PARENT}`]);
  });

  it('can end after the commits of a child that cannot be repaired are saved and the child is moved away, as the hint says', async () => {
    const source = await makeSourceRepo(path.join(base, 'sources'), 'web');
    await addRepo(root, 'web', { localPath: source });
    const parent = (await run('start', 'main', '--repo', 'web', '--no-refresh-local')).data.taskRoot as string;
    const kid = (await run('child', 'create', 'main', 'kid', '--repo', 'web')).data.taskRoot as string;
    const checkout = path.join(kid, 'repos', 'web');
    await fs.writeFile(path.join(checkout, 'work.txt'), 'work\n');
    git(['add', '.'], checkout);
    const as = ['-c', 'user.name=t', '-c', 'user.email=t@example.local'];
    git([...as, 'commit', '-m', 'child work'], checkout);
    const head = git(['rev-parse', 'HEAD'], checkout).stdout.trim();
    git(['branch', 'aside'], checkout);
    await fs.writeFile(path.join(checkout, 'work.txt'), 'later\n');
    git([...as, 'stash', 'push', '-q', '-m', 'put away'], checkout);
    await fs.appendFile(path.join(kid, manifestRelativePath), 'broken: [\n');
    const { childrenHint } = (await run('end', 'main')).data;
    const values = { '<checkout>': checkout, '<child-directory>': kid, '<name>': 'web', '<mirror>': '' };
    const commands = [...childrenHint.matchAll(/`git (-[^`]+)`/g)].map((match: RegExpMatchArray) => () => match[1]!.split(' ').map((word) => Object.entries(values).reduce((text, [name, value]) => text.replace(name, value), word)));
    expect(commands).toHaveLength(5);
    // The source has no remote here, so the commit it began with is listed as well.
    expect(git(commands[0]!()).stdout).toMatch(/^[0-9a-f]+ child work\n[0-9a-f]+ init\n$/);
    git(commands[1]!());
    values['<mirror>'] = git(commands[2]!()).stdout.trim();
    const moved = path.join(base, 'saved');
    await fs.rename(kid, moved);
    expect(await run('end', 'main', '--execute', '--reclaim-sync')).toMatchObject({ code: 0, data: { mainOperation: 'succeeded' } });
    expect(await fs.lstat(parent).catch(() => null)).toBeNull();
    // The checkout is no repository any more, which is why the commits had to be saved before.
    expect(git(['status'], path.join(moved, 'repos', 'web'), true).status).not.toBe(0);
    expect(await fs.readFile(path.join(moved, 'repos', 'web', 'work.txt'), 'utf8')).toBe('work\n');
    // What is not of HEAD is in the mirror.
    expect(git(commands[3]!()).stdout).toMatch(/^ *aside$/m);
    expect(git(commands[4]!()).stdout).toMatch(/^[0-9a-f]+ refs\/stash@\{0\}: .*put away\n$/);
    git(['fetch', path.join(moved, 'web.bundle'), 'HEAD:refs/heads/saved'], source);
    expect(git(['rev-parse', 'saved'], source).stdout.trim()).toBe(head);
  }, externalTimeout(60_000));
});
