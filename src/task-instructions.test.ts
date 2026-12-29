import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { runCli } from './index.js';
import { initRoot } from './init.js';
import { writePersonalPrompt } from './personal-prompt.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { externalTimeout } from './testing/external-timeout.js';
import { jsonSchemaDirectory, makeSourceRepo, makeTempDir } from './testing/index.js';
import type { Manifest } from './types.js';

// `task.instructions` through the commands: put into the manifest by hand, as a change of existing instructions is, and
// at the end of the file by `start --instructions` and `--instructions-file`.
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const file of readdirSync(jsonSchemaDirectory()).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
}
function valid(schema: string, value: unknown): void {
  const validate = ajv.getSchema(`${schema}.schema.json`)!;
  expect(validate(value), `${schema}: ${JSON.stringify(validate.errors, null, 2)}`).toBe(true);
}

const RAW = '\r\n# Só a interface\r\n\r\n1. Сначала `web`\r\n   - Затем `api`\r\n\r\n```sh\r\npnpm test\r\n```\r\n  ';
const TEXT = '# Só a interface\n\n1. Сначала `web`\n   - Затем `api`\n\n```sh\npnpm test\n```';
let root = '';
let taskRoot = '';

async function run(...args: string[]): Promise<any> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  await runCli(['node', 'betty', '--root', root, ...args, '--json'], { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text), setExitCode: () => undefined });
  return JSON.parse(stdout.join('') || stderr.join(''));
}
/** Runs the command, checks its result against its schema and gives the data. */
async function ok(schema: string, ...args: string[]): Promise<any> {
  const envelope = await run(...args);
  expect(envelope, args.join(' ')).toMatchObject({ ok: true });
  valid(schema, envelope);
  return envelope.data;
}
const manifestFile = () => path.join(taskRoot, 'context', 'manifest.yaml');
const manifestTask = async (dir = taskRoot) => (YAML.parse(await fs.readFile(path.join(dir, 'context', 'manifest.yaml'), 'utf8')) as Manifest).task;
const agents = (dir = taskRoot) => fs.readFile(path.join(dir, 'AGENTS.md'), 'utf8');
const sectionOf = (text: string) => text.slice(text.indexOf('\n## Task Instructions\n'), text.indexOf('\n## User Instructions\n'));

beforeEach(async () => {
  const base = await makeTempDir('betty-task-text-');
  root = path.join(base, 'root');
  const config = path.join(base, 'config');
  vi.stubEnv('BETTY_CONFIG_HOME', config);
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await initRoot(root);
  for (const name of ['web', 'api']) await makeSourceRepo(path.join(base, 'sources'), name);
  await scanRepos(root, path.join(base, 'sources'), true);
  await writePersonalPrompt(root, 'Reply in English.');
  taskRoot = (await ok('start-result', 'start', 'demo', '--repo', 'web', '--no-refresh-local')).taskRoot;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Gives the task instructions, as the only hand edit of its manifest. */
async function instruct(value: string | null): Promise<void> {
  const text = await fs.readFile(manifestFile(), 'utf8');
  const edited = text.replace(/^( {2})personal_prompt: .*$/m, (line, indent) => `${line}\n${indent}instructions: ${JSON.stringify(value)}`);
  expect(edited).not.toBe(text);
  await fs.writeFile(manifestFile(), edited);
}

it('has no key in the manifest, and no section, when the task has none', async () => {
  const added = await ok('add-repo-result', 'add-repo', 'demo', '--repo', 'api', '--no-refresh-local');
  const kid = await ok('child-create-result', 'child', 'create', 'demo', 'kid', '--repo', 'web');
  await ok('start-result', 'start', 'demo', '--repo', 'web', '--repo', 'api', '--no-refresh-local');
  await ok('remove-repo-result', 'remove-repo', 'demo', '--repo', 'api');
  await ok('restore-repo-result', 'restore-repo', 'demo', '--repo', 'api');
  await fs.rm(path.join(taskRoot, 'CLAUDE.md'));
  await run('doctor', 'demo', '--repair', '--execute');
  for (const dir of [taskRoot, kid.taskRoot]) {
    // The earlier versions refuse a manifest with a key that they do not know, so not even null may be there.
    expect(await fs.readFile(path.join(dir, 'context', 'manifest.yaml'), 'utf8')).not.toMatch(/instructions/i);
    expect(await agents(dir)).not.toContain('Task Instructions');
  }
  expect(added.task).not.toHaveProperty('instructions');
}, externalTimeout(60_000));

it('is rendered by doctor --repair and kept by every command that renders the task files again', async () => {
  const before = await agents();
  const currentTask = await fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8');
  await instruct(RAW);

  const drifted = await run('doctor', 'demo');
  expect(drifted.error.details).toMatchObject({ operational: true, summary: { drift: 0, repairable: 1, error: 0 }, task: { instructions: RAW } });
  valid('doctor-result', drifted.error.details);
  expect(drifted.error.details.checks.filter((check: any) => !check.ok).map((check: any) => check.check)).toEqual(['file:AGENTS.md']);
  valid('doctor-result', (await run('doctor', 'demo', '--repair', '--execute')).data);
  const rendered = await agents();
  expect(rendered.match(/^## .+$/gm)!.slice(-3)).toEqual(['## Tooling', '## Task Instructions', '## User Instructions']);
  expect(sectionOf(rendered).endsWith(`\n\n${TEXT}\n`)).toBe(true);
  expect(rendered.replace(sectionOf(rendered), '')).toBe(before);
  expect(await fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8')).toBe(currentTask);

  const kept = async (step: string) => {
    expect((await manifestTask()).instructions, step).toBe(RAW);
    expect(sectionOf(await agents()), step).toBe(sectionOf(rendered));
    expect((await run('doctor', 'demo')).ok, step).toBe(true);
  };
  await kept('repair');
  expect(await ok('start-result', 'start', 'demo', '--repo', 'web', '--no-refresh-local')).toMatchObject({ resumed: true, task: { instructions: RAW } });
  await kept('resume');
  for (const [schema, ...args] of [
    ['add-repo-result', 'add-repo', 'demo', '--repo', 'api', '--no-refresh-local'],
    ['remove-repo-result', 'remove-repo', 'demo', '--repo', 'api'],
    ['restore-repo-result', 'restore-repo', 'demo', '--repo', 'api']
  ] as const) {
    expect((await ok(schema, ...args)).task.instructions, args[0]).toBe(RAW);
    await kept(args[0]);
  }
  await fs.appendFile(path.join(taskRoot, 'AGENTS.md'), '\nedited by hand\n');
  await run('doctor', 'demo', '--repair', '--execute');
  await kept('repair of a hand edit');

  // --brief gives the length instead, and what only reads the task gives the text.
  const brief = await ok('start-result', '--brief', 'start', 'demo', '--repo', 'web', '--repo', 'api', '--no-refresh-local');
  expect(brief.task).toMatchObject({ instructionsChars: Array.from(RAW).length, personalPromptChars: 17 });
  expect(brief.task).not.toHaveProperty('instructions');
  expect((await ok('status-result', 'status', 'demo')).task.instructions).toBe(RAW);
  expect((await ok('end-result', 'end', 'demo', '--dry-run')).task.instructions).toBe(RAW);
}, externalTimeout(90_000));

it('belongs to one task: a child task does not get it from its parent', async () => {
  await instruct(TEXT);
  const created = await ok('child-create-result', 'child', 'create', 'demo', 'kid', '--repo', 'web');
  expect(created.task).not.toHaveProperty('instructions');
  expect(await manifestTask(created.taskRoot)).not.toHaveProperty('instructions');
  const text = await agents(created.taskRoot);
  expect(text).not.toContain('## Task Instructions');
  expect(text).toContain('## User Instructions');
}, externalTimeout(60_000));

it('is in the Hook context, and an empty one is the same as none', async () => {
  const config = process.env.BETTY_CONFIG_HOME!;
  await fs.mkdir(config, { recursive: true });
  await fs.writeFile(path.join(config, 'pass.mjs'), '');
  await fs.writeFile(path.join(config, 'hooks.json'), JSON.stringify({ schema_version: 1, hooks: [{ id: 'note', enabled: true, events: ['workspace.repos.added'], script: 'pass.mjs', interpreter: process.execPath }] }));
  await instruct(TEXT);
  expect((await ok('add-repo-result', 'add-repo', 'demo', '--repo', 'api', '--no-refresh-local')).hooks).toMatchObject([{ event: 'workspace.repos.added' }]);
  const { runs } = (await run('hooks', 'wait', '--task', 'demo')).data;
  expect(runs).toHaveLength(1);
  valid('hook-run', runs[0]);
  expect(runs[0].context.task.instructions).toBe(TEXT);

  await fs.writeFile(manifestFile(), (await fs.readFile(manifestFile(), 'utf8')).replace(/^ {2}instructions: \|-\n(?: {4}.*\n|\n)+/m, '  instructions: null\n'));
  expect((await manifestTask()).instructions).toBeNull();
  await run('doctor', 'demo', '--repair', '--execute');
  expect(await agents()).not.toContain('Task Instructions');
  const brief = await run('--brief', 'doctor', 'demo');
  valid('doctor-result', brief.data);
  expect(brief.data.task).toMatchObject({ instructionsChars: 0 });
}, externalTimeout(60_000));

describe('start --instructions', () => {
  const start = (slug: string, ...args: string[]) => run('start', slug, '--repo', 'web', '--no-refresh-local', ...args);
  const bothFiles = async () => [await fs.readFile(manifestFile(), 'utf8'), await agents()];

  it('writes the normalized text of the option or of a file into the manifest and AGENTS.md', async () => {
    const source = path.join(path.dirname(root), 'rules.md');
    await fs.writeFile(source, RAW);
    const plan = await ok('start-result', 'start', 'ruled', '--repo', 'web', '--instructions', RAW, '--dry-run');
    expect(plan).toMatchObject({ dryRun: true, resumed: false, task: { instructions: TEXT } });
    await expect(fs.stat(plan.taskRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const [slug, ...args] of [['by-text', '--instructions', RAW], ['by-file', '--instructions-file', source]] as const) {
      const started = await ok('start-result', 'start', slug, '--repo', 'web', '--no-refresh-local', ...args);
      expect(started, slug).toMatchObject({ resumed: false, task: { instructions: TEXT }, doctor: { health: 'healthy' } });
      expect((await manifestTask(started.taskRoot)).instructions, slug).toBe(TEXT);
      expect(sectionOf(await agents(started.taskRoot)).endsWith(`\n\n${TEXT}\n`), slug).toBe(true);
    }
  }, externalTimeout(60_000));

  it('keeps them when the task is resumed without the option or with the same text, and refuses another one', async () => {
    taskRoot = (await ok('start-result', 'start', 'ruled', '--repo', 'web', '--no-refresh-local', '--instructions', TEXT)).taskRoot;
    const before = await bothFiles();
    for (const args of [[], ['--instructions', RAW], ['--instructions', TEXT, '--dry-run']]) {
      expect((await start('ruled', ...args)).data, args.join(' ')).toMatchObject({ resumed: true, task: { instructions: TEXT } });
      expect(await bothFiles()).toEqual(before);
    }
    const refusal = (message: string, slug: string) => ({
      code: 'VALIDATION_ERROR', message, details: { taskRoot, manifestPath: manifestFile() },
      hint: `start does not change the instructions of an existing task. For a new task, use a new slug. To change those of this task, edit task.instructions in ${manifestFile()}, then run \`betty doctor ${slug} --repair --execute --json\`.`
    });
    for (const args of [[], ['--dry-run']]) {
      expect((await start('ruled', '--instructions', 'Another task.', ...args)).error).toEqual(refusal('Existing task has other instructions.', path.basename(taskRoot)));
      expect(await bothFiles()).toEqual(before);
    }

    // The way that the hint describes.
    await fs.writeFile(manifestFile(), before[0]!.replace(/^ {2}instructions: \|-\n(?: {4}.*\n|\n)+/m, '  instructions: Another task.\n'));
    expect((await run('doctor', path.basename(taskRoot), '--repair', '--execute')).ok).toBe(true);
    expect(sectionOf(await agents())).toContain('\n\nAnother task.\n');
    expect((await start('ruled', '--instructions', 'Another task.')).ok).toBe(true);

    taskRoot = path.join(root, 'tasks', (await run('locate', 'demo')).data.taskName);
    const plain = await bothFiles();
    expect((await start('demo', '--instructions', TEXT)).error).toEqual(refusal('Existing task has no instructions.', path.basename(taskRoot)));
    expect(await bothFiles()).toEqual(plain);
  }, externalTimeout(60_000));

  it('can be run again unchanged after a start that failed halfway', async () => {
    const command = ['--base-ref', 'web=later', '--instructions', RAW];
    const failed = await start('late', ...command);
    expect(failed.error).toMatchObject({ code: 'GIT_CACHE_ERROR' });
    git(['branch', 'later'], path.join(path.dirname(root), 'sources', 'web'));
    expect(await start('late', ...command)).toMatchObject({ ok: true, data: { taskRoot: failed.error.details.taskRoot, resumed: true, task: { instructions: TEXT } } });
  }, externalTimeout(60_000));

  it('refuses both options, a blank text and a file that cannot be read, and creates nothing', async () => {
    const base = path.dirname(root);
    const blank = path.join(base, 'blank.md');
    await fs.writeFile(blank, ' \r\n\t');
    const before = await fs.readdir(path.join(root, 'tasks'));
    const instead = 'to --instructions-file, or use --instructions.';
    for (const [args, error] of [
      [['--instructions', 'a', '--instructions-file', blank], { code: 'VALIDATION_ERROR', message: 'start takes only one of --instructions and --instructions-file.', details: { conflicting: ['--instructions', '--instructions-file'] } }],
      [['--instructions', ''], { code: 'VALIDATION_ERROR', message: 'Task instructions are empty.' }],
      [['--instructions', ' \n '], { code: 'VALIDATION_ERROR', message: 'Task instructions are empty.' }],
      [['--instructions-file', blank], { code: 'VALIDATION_ERROR', message: 'Task instructions are empty.' }],
      [['--instructions-file', ' '], { code: 'VALIDATION_ERROR', message: 'Task instructions source file path is empty.', hint: `Pass a readable UTF-8 Markdown file path ${instead}`, details: { filePath: ' ' } }],
      [['--instructions-file', path.join(base, 'none.md')], { code: 'VALIDATION_ERROR', message: 'Task instructions source file does not exist.', hint: `Pass a readable UTF-8 Markdown file ${instead}`, details: { filePath: path.join(base, 'none.md'), code: 'ENOENT' } }],
      [['--instructions-file', base], { code: 'CONFIG_ERROR', message: 'Task instructions source file could not be read.', hint: 'Fix the file permissions or pass a readable --instructions-file path.', details: { filePath: base, code: 'EISDIR' } }]
    ] as const) {
      expect((await start('refused', ...args)).error, args.join(' ')).toMatchObject(error);
    }
    expect(await fs.readdir(path.join(root, 'tasks'))).toEqual(before);
  });

  it('is no option of child create', async () => {
    expect((await run('child', 'create', 'demo', 'kid', '--repo', 'web', '--instructions', 'x')).error).toMatchObject({ code: 'VALIDATION_ERROR', details: { subcode: 'unknown-option' } });
  });
});
