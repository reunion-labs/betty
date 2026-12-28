// `ls` reports a task whose manifest cannot be read as an entry of its own, with the error, and still lists the others.
import fs from 'node:fs/promises';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliError } from './errors.js';
import { initRoot } from './init.js';
import { manifestRelativePath, readManifest } from './manifest.js';
import { listTasks } from './task.js';
import { listSelectedTasks } from './task-list.js';
import { makeTempDir, removeTemporaries, rootPaths, runCli } from './testing/index.js';

const schema = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'json-schemas', 'list-result.schema.json'), 'utf8'));
const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);

let root = '';
let tasksDir = '';

beforeEach(async () => {
  root = await makeTempDir('betty-ls-unreadable-');
  await initRoot(root);
  tasksDir = rootPaths(root).tasks;
});

afterEach(removeTemporaries);

async function ls(...flags: string[]): Promise<{ exitCode: number; stdout: string; stderr: string; data: Array<Record<string, any>> }> {
  const result = await runCli(['ls', ...flags], { root });
  const printed = result.stdout ? JSON.parse(result.stdout) : null;
  return { ...result, data: flags.includes('--json') ? printed?.data : printed };
}

async function startGood(slug: string): Promise<string> {
  const started = await runCli(['start', slug, '--json'], { root });
  expect(started.exitCode).toBe(0);
  return JSON.parse(started.stdout).data.taskRoot;
}

// Task directories that are tasks (they have context/manifest.yaml) but whose manifest cannot be read.
async function makeBroken(): Promise<{ yaml: string; schema: string; directory: string }> {
  const yaml = path.join(tasksDir, 'task-broken-yaml-11111111');
  const schema = path.join(tasksDir, 'task-broken-schema-22222222');
  const directory = path.join(tasksDir, 'task-broken-dir-33333333');
  for (const dir of [yaml, schema]) {
    await fs.mkdir(path.join(dir, 'context'), { recursive: true });
  }
  await fs.writeFile(path.join(yaml, manifestRelativePath), 'a: [1\n');
  await fs.writeFile(path.join(schema, manifestRelativePath), 'schema_version: 3\n');
  await fs.mkdir(path.join(directory, manifestRelativePath), { recursive: true });
  return { yaml, schema, directory };
}

describe('ls with a task whose manifest cannot be read', () => {
  it('exits 0, lists the readable tasks as before and each unreadable one as { name, root, error } in its place', async () => {
    await startGood('good-one');
    await startGood('good-two');
    const before = await ls('--json');
    expect(before.exitCode).toBe(0);
    expect(before.data).toHaveLength(2);

    const broken = await makeBroken();
    const after = await ls('--json');
    expect(after.exitCode).toBe(0);
    expect(after.stderr).toBe('');
    expect(JSON.parse(after.stdout)).toMatchObject({ ok: true, command: 'ls' });

    // The position of each entry is the one its directory has in the scan, and the readable ones are unchanged.
    const scanned = (await fs.readdir(tasksDir)).filter((name) => name.startsWith('task-'));
    expect(after.data.map((entry) => entry.name)).toEqual(scanned);
    expect(after.data.filter((entry) => !entry.error)).toEqual(before.data.slice().sort((a, b) => scanned.indexOf(a.name) - scanned.indexOf(b.name)));

    expect(validate(JSON.parse(after.stdout)), JSON.stringify(validate.errors)).toBe(true);
    const byName = Object.fromEntries(after.data.map((entry) => [entry.name, entry]));
    for (const [name, taskRoot] of [['task-broken-yaml-11111111', broken.yaml], ['task-broken-schema-22222222', broken.schema], ['task-broken-dir-33333333', broken.directory.replace(/\/context\/manifest\.yaml$/, '')]] as const) {
      const entry = byName[name];
      // Only the directory's own facts and the error: none of the fields that come from the manifest.
      expect(Object.keys(entry).sort()).toEqual(['error', 'name', 'root']);
      expect(entry.root).toBe(path.join(tasksDir, name));
      expect(taskRoot.startsWith(entry.root)).toBe(true);
      const failure = await readManifest(entry.root).then(() => null, (error: CliError) => error);
      expect(entry.error).toEqual(JSON.parse(JSON.stringify({ code: failure?.code, message: failure?.message, hint: failure?.hint, details: failure?.details })));
      expect(entry.error.code).toBe('CONFIG_ERROR');
    }
    const manifestFile = (name: string): string => path.join(tasksDir, name, manifestRelativePath);
    expect(byName['task-broken-yaml-11111111'].error).toMatchObject({
      message: expect.stringContaining('YAML is invalid'),
      details: { filePath: manifestFile('task-broken-yaml-11111111'), line: 2, column: expect.any(Number), reason: expect.any(String) }
    });
    expect(byName['task-broken-schema-22222222'].error.details).toMatchObject({ filePath: manifestFile('task-broken-schema-22222222'), issues: expect.any(Array) });
    expect(byName['task-broken-dir-33333333'].error.details).toMatchObject({ filePath: manifestFile('task-broken-dir-33333333'), code: 'EISDIR' });
    for (const name of Object.keys(byName).filter((key) => key.startsWith('task-broken'))) {
      expect(byName[name].error.hint).toEqual(expect.any(String));
    }
  });

  it('has a schema of two shapes that keeps them apart', () => {
    const readable = { name: 'task-a-1', id: '1', slug: 'a', workspaceName: null, workspaceFile: 'a.code-workspace', workspacePath: '/r/a.code-workspace', root: '/r', createdAt: 'now', repoCount: 0 };
    const unreadable = { name: 'task-b-2', root: '/r2', error: { code: 'CONFIG_ERROR', message: 'm', hint: 'h', details: { filePath: '/f' } } };
    const envelope = (data: unknown[]): unknown => ({ ok: true, command: 'ls', data });
    expect(validate(envelope([readable, unreadable]))).toBe(true);
    expect(validate(envelope([{ ...readable, error: unreadable.error }]))).toBe(false);
    expect(validate(envelope([{ ...unreadable, id: '2' }]))).toBe(false);
    expect(validate(envelope([{ name: 'task-b-2', root: '/r2' }]))).toBe(false);
  });

  it('prints the same array without --json, and --brief leaves the list as it is', async () => {
    await startGood('good-one');
    await makeBroken();
    const json = await ls('--json');
    const plain = await ls();
    expect(plain.exitCode).toBe(0);
    expect(plain.data).toEqual(json.data);
    const brief = await ls('--json', '--brief');
    expect(brief.exitCode).toBe(0);
    expect(brief.data).toEqual(json.data);
  });

  it('is unchanged when no task is unreadable, and the exported listTasks still fails on the first unreadable manifest', async () => {
    await startGood('good-one');
    const listed = await listTasks(root);
    expect(await listSelectedTasks(root)).toEqual(listed);
    expect((await ls('--json')).data).toEqual(JSON.parse(JSON.stringify(listed)));

    await makeBroken();
    await expect(listTasks(root)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
  });

  it('skips sentinels and directories without a manifest, as before', async () => {
    await startGood('good-one');
    await fs.mkdir(path.join(tasksDir, 'task-no-manifest-44444444', 'context'), { recursive: true });
    await fs.mkdir(path.join(tasksDir, 'task-gone-55555555.terminating-1-abc', 'context'), { recursive: true });
    await fs.writeFile(path.join(tasksDir, 'task-gone-55555555.terminating-1-abc', manifestRelativePath), 'a: [1\n');
    await fs.writeFile(path.join(tasksDir, 'plain-file'), 'x');
    expect((await ls('--json')).data.map((entry) => entry.slug)).toEqual(['good-one']);
  });

  it('lists a manifest that reads and validates but whose slug leaves no file name as a CONFIG_ERROR entry that names the manifest, without any mock', async () => {
    const goodRoot = await startGood('good-one');
    const oddRoot = await startGood('odd-one');
    // The manifest schema only asks for a non-empty slug; "..." sanitizes to nothing, so workspaceFileName throws a plain Error.
    const manifestPath = path.join(oddRoot, manifestRelativePath);
    await fs.writeFile(manifestPath, (await fs.readFile(manifestPath, 'utf8')).replace(/slug: .*/, 'slug: "..."'));
    expect((await readManifest(oddRoot)).task.slug).toBe('...');
    await expect(listTasks(root)).rejects.toMatchObject({ code: 'CONFIG_ERROR', details: { filePath: manifestPath, slug: '...' } });
    const listed = await ls('--json');
    expect(listed.exitCode).toBe(0);
    expect(listed.stderr).toBe('');
    expect(validate(JSON.parse(listed.stdout)), JSON.stringify(validate.errors)).toBe(true);
    const odd = listed.data.find((entry) => entry.root === oddRoot);
    expect(Object.keys(odd ?? {}).sort()).toEqual(['error', 'name', 'root']);
    expect(odd?.error).toMatchObject({ code: 'CONFIG_ERROR', message: 'Manifest slug leaves no workspace file name: "...".', hint: expect.stringContaining('task.slug'), details: { filePath: manifestPath, slug: '...' } });
    expect(listed.data.find((entry) => entry.root === goodRoot)).toMatchObject({ slug: 'good-one', repoCount: 0 });
  });

  it('writes nothing into the task directories it lists, readable or not', async () => {
    await startGood('good-one');
    await makeBroken();
    const tree = async (): Promise<string[]> => (await fs.readdir(tasksDir, { recursive: true })).sort();
    const before = await tree();
    expect((await ls('--json')).exitCode).toBe(0);
    expect((await ls()).exitCode).toBe(0);
    expect(await tree()).toEqual(before);
  });

  it('leaves status and doctor on the unreadable task as they were: the exact directory name resolves and the command fails with CONFIG_ERROR', async () => {
    await makeBroken();
    const manifestPath = path.join(tasksDir, 'task-broken-yaml-11111111', manifestRelativePath);
    const status = await runCli(['status', 'task-broken-yaml-11111111', '--json'], { root });
    expect(status.exitCode).toBe(3);
    expect(JSON.parse(status.stderr)).toMatchObject({ ok: false, command: 'status', error: { code: 'CONFIG_ERROR', details: { filePath: manifestPath } } });
    const doctor = await runCli(['doctor', 'task-broken-yaml-11111111', '--json'], { root });
    expect(doctor.exitCode).toBe(1);
    expect(JSON.parse(doctor.stderr)).toMatchObject({ ok: false, command: 'doctor', error: { code: 'VALIDATION_ERROR', details: { checks: [{ check: 'file:context/manifest.yaml', state: 'error' }] } } });
  });
});
