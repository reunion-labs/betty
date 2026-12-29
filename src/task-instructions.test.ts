import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { runCli } from './index.js';
import { initRoot } from './init.js';
import { writePersonalPrompt } from './personal-prompt.js';
import { scanRepos } from './registry.js';
import { externalTimeout } from './testing/external-timeout.js';
import { jsonSchemaDirectory, makeSourceRepo, makeTempDir } from './testing/index.js';
import type { Manifest } from './types.js';

// `task.instructions` through the commands. No command writes the field, so every test puts it into the manifest by hand.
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
