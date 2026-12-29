import crypto from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { resetDistribution, setDistribution } from './distribution.js';
import { acquireHookWorkspaceLock, listHookLocks } from './hooks-lock.js';
import { publishHookOperation, readHookOperation, type HookOperation } from './hooks-operation-store.js';
import { hookStore, listHookRuns, newHookId } from './hooks-store.js';
import { runCli } from './index.js';
import { preparePersonalPromptSnapshot, readManifest } from './manifest.js';
import { scanRepos } from './registry.js';
import { taskSurfaceContents } from './templates.js';
import { externalTimeout } from './testing/external-timeout.js';
import { fakeCheckoutProvider, fakePlugin } from './testing/fakes.js';
import { jsonSchemaDirectory, makeSourceRepo, makeTempDir } from './testing/index.js';
import type { Manifest } from './types.js';

const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
for (const file of readdirSync(jsonSchemaDirectory()).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
}
const schema = ajv.getSchema('prompt-sync-result.schema.json')!;

const OLD = 'Reply in English.';
// 27 characters, one of them outside the basic plane.
const NEW = '# Règles\n\n- Сначала тесты 😀';
let base = '';
let root = '';

interface Output { code: number; data: any; error: any; envelope: any }
async function run(...args: string[]): Promise<Output> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let code = 0;
  await runCli(['node', 'betty', '--root', root, ...args, '--json'], { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text), setExitCode: (value) => { code = value; } });
  const envelope = JSON.parse(stdout.join('') || stderr.join(''));
  return { code, data: envelope.data, error: envelope.error, envelope };
}
async function ok(...args: string[]): Promise<any> {
  const { code, data, error } = await run(...args);
  expect(code, JSON.stringify(error)).toBe(0);
  return data;
}
async function sync(...args: string[]): Promise<any> {
  const { code, data, envelope } = await run('prompt', 'sync', ...args);
  expect(code, JSON.stringify(envelope)).toBe(0);
  expect(schema(envelope), JSON.stringify(schema.errors)).toBe(true);
  expect(data.counts).toEqual({ changed: data.changed.length, unchanged: data.unchanged.length, failed: data.failed.length });
  expect(data.dryRun).toBe(!args.includes('--execute'));
  expect(JSON.stringify(envelope)).not.toContain('Règles');
  return data;
}
const setPrompt = (text: string) => ok('prompt', 'set', '--text', text);
const start = async (slug: string, ...args: string[]): Promise<string> => (await ok('start', slug, ...args)).taskRoot;
const file = (taskRoot: string, name: string) => path.join(taskRoot, name);
const read = (taskRoot: string, name: string) => fs.readFile(file(taskRoot, name), 'utf8');
const MANIFEST = 'context/manifest.yaml';
const manifestTask = async (taskRoot: string) => (YAML.parse(await read(taskRoot, MANIFEST)) as Manifest).task;
const names = (taskRoots: string[]) => taskRoots.map((taskRoot) => path.basename(taskRoot)).sort();

/** The content, the modification time and the inode of every file and directory below `directory`. */
async function snapshot(directory: string): Promise<Record<string, string>> {
  const seen: Record<string, string> = {};
  for (const name of ['', ...(await fs.readdir(directory, { recursive: true }))].sort()) {
    const target = path.join(directory, name);
    const stat = await fs.lstat(target, { bigint: true });
    const content = stat.isFile() ? crypto.createHash('sha256').update(await fs.readFile(target)).digest('hex') : '';
    seen[name] = `${stat.mtimeNs} ${stat.ino} ${content}`;
  }
  return seen;
}
const differences = (before: Record<string, string>, after: Record<string, string>) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => before[name] !== after[name]).sort();

beforeEach(async () => {
  base = await makeTempDir('betty-prompt-sync-');
  root = path.join(base, 'root');
  await fs.mkdir(path.join(base, 'config'));
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await ok('init');
  await setPrompt(OLD);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetDistribution();
});

describe('prompt sync', () => {
  it('previews every active task without a write or a lock, then changes only the prompt of the tasks that need it', async () => {
    await makeSourceRepo(path.join(base, 'sources'), 'web');
    await scanRepos(root, path.join(base, 'sources'), true);
    const parent = await start('parent', '--repo', 'web', '--no-refresh-local');
    const child = (await ok('child', 'create', 'parent', 'kid', '--repo', 'web')).taskRoot as string;
    const ruled = await start('ruled', '--instructions', 'Change only `web`.');
    await setPrompt(NEW);
    const current = await start('current');
    // Two directories that are no active task: one that `end` has moved aside, and one without a manifest.
    await fs.cp(ruled, `${ruled}.terminating-1-2`, { recursive: true });
    await fs.mkdir(path.join(root, 'tasks', 'empty'));

    const before = await snapshot(root);
    const preview = await sync();
    expect(differences(before, await snapshot(root))).toEqual([]);
    const expected = async (taskRoot: string) => ({
      name: path.basename(taskRoot), id: (await manifestTask(taskRoot)).id, taskRoot, change: 'replace', previousChars: 17, chars: 27, agentsDrifted: false
    });
    expect(preview).toEqual({
      dryRun: true,
      prompt: { configPath: path.join(root, '.betty', 'personal-prompt.md'), configured: true, chars: 27 },
      changed: [await expected(child), await expected(parent), await expected(ruled)],
      unchanged: names([current]),
      failed: [],
      counts: { changed: 3, unchanged: 1, failed: 0 },
      notice: expect.stringContaining('already running')
    });
    expect(await sync('--all')).toEqual(preview);

    const manifests = new Map(await Promise.all([parent, child, ruled].map(async (taskRoot) => [taskRoot, await read(taskRoot, MANIFEST)] as const)));
    expect(await sync('--all', '--execute')).toEqual({ ...preview, dryRun: false });
    const written = [parent, child, ruled].flatMap((taskRoot) => ['', '/AGENTS.md', '/context', '/context/manifest.yaml'].map((name) => `tasks/${path.basename(taskRoot)}${name}`));
    // Every other generated file, current-task.md, context/runs and the task that was current are as they were.
    expect(differences(before, await snapshot(root)).filter((name) => name.startsWith('tasks/'))).toEqual(written.sort());
    for (const [taskRoot, text] of manifests) {
      expect((await manifestTask(taskRoot)).personal_prompt).toBe(NEW);
      expect((await read(taskRoot, MANIFEST)).replace(/personal_prompt: \|-\n(?: {4}.*\n|\n)+/, `personal_prompt: ${OLD}\n`)).toBe(text);
      expect(await read(taskRoot, 'AGENTS.md')).toBe(taskSurfaceContents(taskRoot, await readManifest(taskRoot))['AGENTS.md']);
      expect(await ok('doctor', path.basename(taskRoot))).toMatchObject({ health: 'healthy' });
    }
    expect((await manifestTask(ruled)).instructions).toBe('Change only `web`.');
    expect(await read(ruled, 'AGENTS.md')).toMatch(/## Task Instructions\n\n.+\n\nChange only `web`\.\n\n## User Instructions\n\n.+\n\n# Règles\n/);
    expect(await listHookLocks(root)).toEqual([]);

    const after = await snapshot(root);
    const again = await sync('--all', '--execute');
    expect(again).toMatchObject({ changed: [], unchanged: names([child, current, parent, ruled]), failed: [] });
    expect(again).not.toHaveProperty('notice');
    expect(differences(after, await snapshot(root))).toEqual([]);
  }, externalTimeout(60_000));

  it('removes the section once the prompt is cleared, and adds it to a task that had none', async () => {
    const task = await start('demo');
    await ok('prompt', 'clear');
    expect(await sync('demo')).toMatchObject({ prompt: { configured: false, chars: 0 }, changed: [{ change: 'remove', previousChars: 17, chars: 0 }] });
    await sync('demo', '--execute');
    expect(await read(task, 'AGENTS.md')).not.toContain('## User Instructions');
    expect(await read(task, MANIFEST)).toContain('\n  personal_prompt: null\n');
    expect(await ok('doctor', 'demo')).toMatchObject({ health: 'healthy' });

    // A manifest of a version that did not have the field yet.
    await fs.writeFile(file(task, MANIFEST), (await read(task, MANIFEST)).replace('  personal_prompt: null\n', ''));
    expect(await sync('--all', '--execute')).toMatchObject({ changed: [], unchanged: names([task]) });
    await setPrompt(NEW);
    expect(await sync('--all', '--execute')).toMatchObject({ changed: [{ change: 'add', previousChars: 0, chars: 27, agentsDrifted: false }] });
    expect((await manifestTask(task)).personal_prompt).toBe(NEW);
    expect(await ok('doctor', 'demo')).toMatchObject({ health: 'healthy' });
  });

  it('says when AGENTS.md was not what the manifest renders, and leaves it alone when the prompt is current', async () => {
    const [edited, missing, plain] = [await start('edited'), await start('missing'), await start('plain')];
    await fs.appendFile(file(edited, 'AGENTS.md'), '\nedited by hand\n');
    await fs.rm(file(missing, 'AGENTS.md'));
    const before = await snapshot(root);
    expect(await sync('--all', '--execute')).toMatchObject({ changed: [], unchanged: names([edited, missing, plain]) });
    expect(differences(before, await snapshot(root))).toEqual([]);

    await setPrompt(NEW);
    const drifted = [[path.basename(edited), true], [path.basename(missing), true], [path.basename(plain), false]];
    for (const args of [[], ['--execute']]) {
      expect((await sync('--all', ...args)).changed.map((task: any) => [task.name, task.agentsDrifted])).toEqual(drifted);
    }
    expect(await read(edited, 'AGENTS.md')).not.toContain('edited by hand');
  });

  it('keeps the comments, the quoting and the order of a manifest that somebody edited by hand', async () => {
    const task = await start('demo');
    const byHand = (await read(task, MANIFEST))
      .replace(/^/, '# The manifest of the demo.\n')
      .replace(`  personal_prompt: ${OLD}\n`, `  personal_prompt: ${OLD}\n  # Agreed on Monday.\n  instructions: "\\r\\n# Só isto\\r\\n" # do not reformat\n`);
    await fs.writeFile(file(task, MANIFEST), byHand);
    await setPrompt('One line.');
    await sync('demo', '--execute');
    expect(await read(task, MANIFEST)).toBe(byHand.replace(OLD, 'One line.'));
    // Only what is behind the old prompt goes with it.
    await fs.writeFile(file(task, MANIFEST), byHand.replace(OLD, `${OLD} # Mine.`));
    await sync('demo', '--execute');
    expect(await read(task, MANIFEST)).toBe(byHand.replace(OLD, 'One line.'));
  });

  it('takes tasks as other commands do, each once, and changes nothing when one of them is no active task of the root', async () => {
    const [first, second] = [await start('first'), await start('second')];
    await ok('start', 'gone');
    await ok('end', 'gone', '--execute', '--reclaim-sync');
    await fs.symlink(second, path.join(base, 'link'));
    const home = root;
    root = path.join(base, 'other');
    await ok('init');
    const foreign = await start('foreign');
    root = home;
    await setPrompt(NEW);
    await fs.symlink(foreign, path.join(root, 'tasks', 'task-linked'));

    const { id } = await manifestTask(first);
    expect((await sync(path.basename(second), 'first', id, first, path.join(base, 'link'))).changed.map((task: any) => task.name)).toEqual([path.basename(second), path.basename(first)]);

    const before = await snapshot(root);
    for (const [input, code, details] of [
      ['nope', 'CONFIG_ERROR', { subcode: 'task-not-found' }],
      ['gone', 'CONFIG_ERROR', { subcode: 'task-archived' }],
      [' ', 'CONFIG_ERROR', {}],
      [foreign, 'VALIDATION_ERROR', { taskRoot: foreign, tasksDir: path.join(root, 'tasks') }],
      ['task-linked', 'VALIDATION_ERROR', { taskRoot: path.join(root, 'tasks', 'task-linked') }]
    ] as const) {
      expect((await run('prompt', 'sync', 'first', input, '--execute')).error, input).toMatchObject({ code, details });
    }
    expect((await run('prompt', 'sync', 'first', '--all')).error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'prompt sync takes either tasks or --all.', details: { tasks: ['first'] } });
    expect((await run('prompt', 'sync', '--execute')).error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'prompt sync --execute requires tasks or --all.', hint: expect.stringContaining('`betty prompt sync --json`') });
    expect(differences(before, await snapshot(root))).toEqual([]);

    expect((await sync('first', '--execute')).changed.map((task: any) => task.name)).toEqual([path.basename(first)]);
    expect((await manifestTask(second)).personal_prompt).toBe(OLD);
  });

  it('works in a root without tasks', async () => {
    await fs.rm(path.join(root, 'tasks'), { recursive: true });
    expect(await sync('--all', '--execute')).toMatchObject({ changed: [], unchanged: [], failed: [] });
  });
});

describe('a task that prompt sync cannot change', () => {
  it('is a result with its error and does not keep the others from their prompt', async () => {
    const [broken, busy, fine, unwritable] = [await start('broken'), await start('busy'), await start('fine'), await start('unwritable')];
    await setPrompt(NEW);
    await fs.writeFile(file(broken, MANIFEST), 'task: [1\n');
    await fs.rm(file(unwritable, 'AGENTS.md'));
    await fs.mkdir(file(unwritable, 'AGENTS.md'));
    const release = await acquireHookWorkspaceLock(root, 'operation:busy', busy);
    const before = await snapshot(busy);

    // A preview takes no lock, so it does not know who holds one.
    expect(await sync()).toMatchObject({ counts: { changed: 3, failed: 1 }, failed: [{ name: path.basename(broken) }] });
    const result = await sync('--all', '--execute');
    expect(result).toMatchObject({
      changed: [{ name: path.basename(fine) }],
      failed: [
        { name: path.basename(broken), taskRoot: broken, error: { code: 'CONFIG_ERROR', hint: expect.any(String), details: { filePath: file(broken, MANIFEST), line: expect.any(Number) } } },
        { name: path.basename(busy), taskRoot: busy, error: { code: 'BLOCKING_STATE', details: { subcode: 'lock-held', retryable: true, taskId: 'operation:busy' } } },
        { name: path.basename(unwritable), taskRoot: unwritable, error: { code: 'UNEXPECTED_ERROR', message: expect.stringContaining('EISDIR') } }
      ]
    });
    expect(differences(before, await snapshot(busy))).toEqual([]);
    // The manifest goes last, so the task that could not be written is not taken for a current one.
    expect((await manifestTask(unwritable)).personal_prompt).toBe(OLD);
    // A task that is named by its directory is found although its manifest cannot be read.
    expect(await sync(path.basename(broken))).toMatchObject({ failed: [{ name: path.basename(broken) }] });

    await release();
    await fs.rmdir(file(unwritable, 'AGENTS.md'));
    expect(await sync('busy', 'unwritable', '--execute')).toMatchObject({ counts: { changed: 2, unchanged: 0, failed: 0 } });
    expect(await listHookLocks(root)).toEqual([]);
  });

  it('keeps all its files when the manifest cannot take the new prompt', async () => {
    const task = await start('demo');
    // Without the anchor, the other value names nothing.
    const byHand = (await read(task, MANIFEST)).replace(`  personal_prompt: ${OLD}\n`, `  personal_prompt: &rules ${OLD}\n  instructions: *rules\n`);
    await fs.writeFile(file(task, MANIFEST), byHand);
    expect((await manifestTask(task)).instructions).toBe(OLD);
    await setPrompt(NEW);
    const before = await snapshot(task);
    expect(await sync('demo', '--execute')).toMatchObject({ changed: [], failed: [{ error: { message: expect.stringContaining('rules') } }] });
    expect(differences(before, await snapshot(task))).toEqual([]);
  });

  it('is kept by an interrupted operation until that is resolved, unless it has run no Hook', async () => {
    const task = await start('demo');
    await setPrompt(NEW);
    const operation: HookOperation = {
      schemaVersion: 1, id: newHookId(), kind: 'add-repo', taskRoot: task, manifest: await readManifest(task), input: {}, status: 'running', phase: 'mutation',
      events: { 'workspace.repos.added': newHookId() }, result: null, failure: null, pid: 2 ** 30, createdAt: new Date().toISOString(), updatedAt: ''
    };
    await publishHookOperation(root, operation);
    expect(await sync('demo', '--execute')).toMatchObject({
      failed: [{ error: { code: 'BLOCKING_STATE', message: 'A lifecycle operation still owns this workspace.', details: { operationId: operation.id, status: 'unknown', subcode: 'lock-held', retryable: false } } }]
    });
    expect((await manifestTask(task)).personal_prompt).toBe(OLD);

    // `start`, `add-repo` and `end` take over such an operation in the same way.
    await publishHookOperation(root, { ...operation, events: {} });
    expect(await sync('demo', '--execute')).toMatchObject({ counts: { changed: 1, failed: 0 } });
    expect((await readHookOperation(root, operation.id)).status).toBe('abandoned');
  });

  it('is one whose checkout type no loaded plugin provides, because its lines in AGENTS.md would be lost', async () => {
    const task = await start('demo');
    await setPrompt(NEW);
    const manifest = await readManifest(task);
    const provider = fakeCheckoutProvider();
    const repo = {
      source: { canonical: 'x', value: 'x', type: 'git_url', preference: 'git-url-first', git_url: 'https://example.test/x.git', local_path: null }, cache: '/tmp/x.git', path: 'repos/x', base_ref: 'main',
      base_ref_resolved_sha: null, task_branch: 'task/demo/1', read_only: false, runtime: { checkout: { type: 'fake' }, materialization: { type: 'fake' }, fake: { selectors: ['a'] } }, fetch: { last_at: null, last_status: 'unknown' }
    };
    await fs.writeFile(file(task, MANIFEST), YAML.stringify({ ...manifest, repos: { x: repo } }));
    expect((await sync('demo')).failed).toMatchObject([{ name: path.basename(task), error: { code: 'CONFIG_ERROR', details: { checkoutType: 'fake' } } }]);
    setDistribution({ plugins: [fakePlugin('p', { checkoutProviders: [provider] })] });
    expect(await sync('demo')).toMatchObject({ failed: [], changed: [{ name: path.basename(task) }] });
  });
});

describe('a task that something else works on', () => {
  it('is changed while an asynchronous Hook of it still runs', async () => {
    const [config, gate] = [path.join(base, 'config'), path.join(base, 'gate')];
    await fs.writeFile(path.join(config, 'wait.mjs'), "import fs from 'node:fs';\nwhile (!fs.existsSync(process.argv[2])) await new Promise((resolve) => setTimeout(resolve, 20));\n");
    await fs.writeFile(path.join(config, 'hooks.json'), JSON.stringify({
      schema_version: 1, hooks: [{ id: 'install', enabled: true, events: ['workspace.create.after'], script: 'wait.mjs', interpreter: process.execPath, args: [gate], mode: 'async' }]
    }));
    try {
      const task = await start('demo');
      await setPrompt(NEW);
      expect(await sync('demo', '--execute')).toMatchObject({ counts: { changed: 1, failed: 0 } });
      expect((await listHookRuns(root)).map((run) => run.status)).toEqual([expect.stringMatching(/^(queued|running)$/)]);
      expect(await ok('doctor', path.basename(task))).toMatchObject({ health: 'healthy' });
    } finally {
      await fs.writeFile(gate, '');
    }
    expect((await ok('hooks', 'wait', '--task', 'demo')).runs).toMatchObject([{ status: 'succeeded' }]);
  }, externalTimeout(30_000));

  it('is judged again under the lock, by what the manifest says then', async () => {
    const task = await start('demo');
    await setPrompt(NEW);
    const link = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      // Another sync was faster.
      await (await preparePersonalPromptSnapshot(task, NEW))();
      await link(from, to);
    });
    expect(await sync('demo', '--execute')).toMatchObject({ changed: [], unchanged: names([task]) });
    expect(await read(task, 'AGENTS.md')).toContain(OLD);
  });

  it('is finished by the same command when a sync was cut off between AGENTS.md and the manifest', async () => {
    const task = await start('demo');
    await setPrompt(NEW);
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === file(task, MANIFEST)) {
        expect(await read(task, 'AGENTS.md')).toContain(NEW);
        throw Object.assign(new Error('cut off'), { code: 'EIO' });
      }
      await rename(from, to);
    });
    expect(await sync('demo', '--execute')).toMatchObject({ failed: [{ error: { code: 'UNEXPECTED_ERROR', message: 'cut off' } }] });
    spy.mockRestore();
    expect((await manifestTask(task)).personal_prompt).toBe(OLD);
    // What the first try wrote is no drift.
    expect(await sync('demo', '--execute')).toMatchObject({ changed: [{ change: 'replace', agentsDrifted: false }] });
    expect(await ok('doctor', 'demo')).toMatchObject({ health: 'healthy' });
    expect((await fs.readdir(path.join(task, 'context'))).sort()).toEqual(['current-task.md', 'manifest.yaml', 'notes', 'runs']);
  });

  it('needs doctor --repair when the prompt is set back after a sync was cut off', async () => {
    const task = await start('demo');
    await setPrompt(NEW);
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === file(task, MANIFEST)) throw Object.assign(new Error('cut off'), { code: 'EIO' });
      await rename(from, to);
    });
    expect(await sync('demo', '--execute')).toMatchObject({ failed: [{ error: { message: 'cut off' } }] });
    spy.mockRestore();
    await setPrompt(OLD);
    expect(await sync('demo', '--execute')).toMatchObject({ changed: [], unchanged: names([task]) });
    expect(await read(task, 'AGENTS.md')).toContain(NEW);
    await ok('doctor', 'demo', '--repair', '--execute');
    expect(await read(task, 'AGENTS.md')).toContain(OLD);
    expect(await read(task, 'AGENTS.md')).not.toContain(NEW);
  });

  it('gets no command log and no Hook event', async () => {
    const task = await start('demo');
    const runs = await snapshot(path.join(task, 'context', 'runs'));
    await setPrompt(NEW);
    await sync('demo', '--execute');
    expect(await snapshot(path.join(task, 'context', 'runs'))).toEqual(runs);
    expect(await fs.readdir(path.join(hookStore(root), 'operations'))).toHaveLength(1);
  });
});
