// references/json-shapes.md of the bundled Skill: its tables against the published schemas and against what the commands
// print, and its jq filters.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { externalTimeout } from './testing/external-timeout.js';
import { jsonSchemaDirectory, makeSourceRepo, makeTempDir, removeTemporaries, runCli } from './testing/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const reference = await fs.readFile(path.join(repoRoot, 'skills/betty/references/json-shapes.md'), 'utf8');

interface Row { command: string; schema: string; always: string[]; sometimes: string[] }

const names = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
// The rows of the tables in one part of the file.
function rows(from: string, to: string): Row[] {
  const part = reference.slice(reference.indexOf(from), reference.indexOf(to));
  return part.split('\n').filter((line) => line.startsWith('| `')).map((line) => {
    const [command, schema, always, sometimes] = line.split('|').slice(1, 5);
    return { command: names(command!)[0]!, schema: names(schema!)[0] ?? '', always: names(always!), sometimes: names(sometimes!) };
  });
}
const arrays = rows('## Results that are arrays', '## Results that are objects');
const objects = rows('## Results that are objects', '## Filters');

// The fields that a schema has for `data`, or for an item of it. The branches of a schema that has several are the dry
// run and the real one, which `dryRun` tells apart, or the ways a real run can end.
async function schemaFields(row: Row): Promise<{ required: string[]; all: string[] }> {
  const schema = JSON.parse(await fs.readFile(path.join(jsonSchemaDirectory(), `${row.schema}.schema.json`), 'utf8'));
  const resolve = (node: any): any => {
    while (typeof node?.$ref === 'string' && node.$ref.startsWith('#/')) node = node.$ref.slice(2).split('/').reduce((value: any, key: string) => value[key], schema);
    return node;
  };
  let data = resolve(schema.properties?.data ?? schema);
  if (data.type === 'array') data = resolve(data.items);
  const branches = ((data.oneOf ?? [data]) as unknown[]).map(resolve);
  const dry = (branch: any) => branch.properties.dryRun?.const === true || branch.properties.sentinels !== undefined;
  // `ls` has a second kind of item, which the text describes.
  const chosen = branches.length === 1 ? branches : branches.filter((branch) => branch.properties.error === undefined && dry(branch) === row.command.endsWith('--dry-run'));
  expect(chosen.length, row.command).toBeGreaterThan(0);
  // `brief` is described once for all, and `subdirectory` is only in the `configs` of `hooks inspect`.
  const all = [...new Set(chosen.flatMap((branch) => Object.keys(branch.properties)))].filter((field) => field !== 'brief' && field !== 'subdirectory');
  return { all, required: all.filter((field) => chosen.every((branch) => (branch.required ?? []).includes(field))) };
}

let root: string;
let bin: string;
let demo: string;
let changed: any;
const printed = new Map<string, any[]>();

// Runs a command and keeps its data for the row of the tables.
async function show(row: string, ...args: string[]): Promise<any> {
  const result = await runCli(['--json', ...args], { root });
  expect(result.exitCode, `${args.join(' ')}: ${result.stderr}`).toBe(0);
  const { data } = JSON.parse(result.stdout);
  printed.set(row, [...(printed.get(row) ?? []), data]);
  return data;
}

beforeAll(async () => {
  const base = await makeTempDir('betty-json-shapes-');
  root = path.join(base, 'root');
  const config = path.join(base, 'config');
  vi.stubEnv('BETTY_CONFIG_HOME', config);
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await fs.mkdir(path.join(config, 'scripts'), { recursive: true });
  await fs.writeFile(path.join(config, 'scripts', 'exit.sh'), 'exit "$1"\n');
  const hook = (id: string, status: string) => ({ id, enabled: true, events: ['workspace.create.after'], script: 'scripts/exit.sh', interpreter: '/bin/sh', args: [status] });
  await fs.writeFile(path.join(config, 'hooks.json'), JSON.stringify({ schema_version: 1, hooks: [hook('good', '0'), hook('bad', '3')] }));
  const sources = path.join(base, 'sources');
  await fs.mkdir(sources);
  for (const name of ['web', 'api']) await makeSourceRepo(sources, name);

  await show('init', 'init', '--repo-dir', sources);
  await show('repo ls', 'repo', 'ls');
  await show('repo show', 'repo', 'show', 'web');
  await show('repo add', 'repo', 'add', 'extra', '--local-path', path.join(sources, 'web'));
  await show('repo scan', 'repo', 'scan', sources);
  await show('repo scan', 'repo', 'scan', sources, '--write');
  await show('repo pull', 'repo', 'pull', 'web');
  await show('business add', 'business', 'add', 'shop', '--repo', 'web', '--checkout', 'full');
  await show('business ls', 'business', 'ls');
  await show('business show', 'business', 'show', 'shop');
  await show('config show', 'config', 'show');
  await show('prompt show', 'prompt', 'show');
  await show('plugins list', 'plugins', 'list');
  await show('start --dry-run', 'start', 'demo', '--repo', 'web', '--no-refresh-local', '--dry-run');
  demo = (await show('start', 'start', 'demo', '--repo', 'web', '--no-refresh-local')).taskRoot;
  await show('add-repo --dry-run', 'add-repo', 'demo', '--repo', 'api', '--no-refresh-local', '--dry-run');
  await show('add-repo', 'add-repo', 'demo', '--repo', 'api', '--no-refresh-local');
  await show('child create --dry-run', 'child', 'create', 'demo', 'kid', '--repo', 'web', '--dry-run');
  const kid = (await show('child create', 'child', 'create', 'demo', 'kid', '--repo', 'web')).taskRoot;
  await fs.writeFile(path.join(kid, 'context', 'result.md'), 'done\n');
  await show('child status', 'child', 'status', 'kid');
  await show('child return', 'child', 'return', 'kid', '--path', 'result.md');
  await show('locate', 'locate', 'demo');
  await show('hooks plan', 'hooks', 'plan', 'demo', '--event', 'workspace.create.after');
  await show('hooks inspect', 'hooks', 'inspect', path.join(sources, 'web'));
  // One with a configuration in its root and one in a subdirectory.
  const hooked = path.join(base, 'hooked');
  for (const directory of ['', 'sub']) {
    await fs.mkdir(path.join(hooked, directory, '.betty'), { recursive: true });
    await fs.writeFile(path.join(hooked, directory, '.betty', 'hooks.json'), JSON.stringify({ schema_version: 1, hooks: [] }));
  }
  await show('hooks inspect', 'hooks', 'inspect', hooked);
  await show('hooks inspect', 'hooks', 'inspect');
  await show('hooks locks', 'hooks', 'locks');
  await show('hooks prune', 'hooks', 'prune');
  await show('hooks status --task', 'hooks', 'status', '--task', 'demo');
  await show('hooks status --task', 'hooks', 'status', '--task', 'demo', '--limit', '1');
  await show('hooks status --task-id', 'hooks', 'status', '--task-id', path.basename(demo).slice('task-demo-'.length));
  await show('hooks status --task-id', 'hooks', 'status', '--task-id', 'demo');
  await show('hooks wait --task', 'hooks', 'wait', '--task', 'demo');
  await show('remove-repo --dry-run', 'remove-repo', 'demo', '--repo', 'api', '--dry-run');
  await show('remove-repo', 'remove-repo', 'demo', '--repo', 'api');
  await show('restore-repo --dry-run', 'restore-repo', 'demo', '--repo', 'api', '--dry-run');
  await show('restore-repo', 'restore-repo', 'demo', '--repo', 'api');
  await show('doctor', 'doctor');
  await show('doctor <task>', 'doctor', 'demo');
  await show('doctor <task>', 'doctor', 'demo', '--repair', '--dry-run');
  await show('status', 'status', 'demo');
  await show('prompt sync', 'prompt', 'sync');
  await runCli(['prompt', 'set', '--text', 'Reply in English.'], { root });
  await show('prompt sync', 'prompt', 'sync', 'demo', '--execute');
  await show('cache inspect', 'cache', 'inspect');
  await show('cache gc', 'cache', 'gc');
  await show('pool set', 'pool', 'set', 'api', '--depth', '1', '--max-size', '1g', '--no-fill');
  await show('pool status', 'pool', 'status');
  await show('pool fill', 'pool', 'fill', 'api');
  await show('pool prune', 'pool', 'prune');
  await show('gc --dry-run', 'gc', '--dry-run');
  await show('gc', 'gc');
  await show('ls', 'ls');
  await show('end --dry-run', 'end', 'demo');
  const last = (await show('start', 'start', 'last')).taskRoot;
  const { archiveRoot } = await show('end --execute', 'end', 'last', '--execute', '--reclaim-sync');
  await show('archive ls', 'archive', 'ls');
  await show('archive ls', 'archive', 'ls', '--size');
  await show('archive show', 'archive', 'show', 'last');
  await show('archive prune', 'archive', 'prune', archiveRoot);
  await show('archive prune', 'archive', 'prune', archiveRoot, '--execute');
  await show('hooks status --task-id', 'hooks', 'status', '--task-id', path.basename(last).slice('task-last-'.length));
  await show('hooks status --task-id', 'hooks', 'status', '--task-id', 'last');

  // For the filters: changed files, a failing check, a task whose manifest cannot be read, and betty as a command.
  await fs.appendFile(path.join(demo, 'repos', 'web', 'README.md'), 'changed\n');
  await fs.writeFile(path.join(demo, 'repos', 'web', 'new.txt'), 'new\n');
  changed = await show('status', 'status', 'demo');
  await fs.rm(path.join(demo, 'CLAUDE.md'));
  await fs.mkdir(path.join(root, 'tasks', 'task-broken', 'context'), { recursive: true });
  await fs.writeFile(path.join(root, 'tasks', 'task-broken', 'context', 'manifest.yaml'), 'a: [1\n');
  bin = path.join(base, 'bin');
  await fs.mkdir(bin);
  const tsx = createRequire(import.meta.url).resolve('tsx');
  await fs.writeFile(path.join(bin, 'betty'), `#!/bin/sh\nexec '${process.execPath}' --import '${tsx}' '${path.join(repoRoot, 'src/index.ts')}' --no-auto-update --root '${root}' "$@"\n`, { mode: 0o755 });
}, externalTimeout(120_000));

afterAll(async () => {
  vi.unstubAllEnvs();
  await removeTemporaries();
});

describe('the tables', () => {
  it('have every row once', () => {
    expect(arrays.map((row) => row.command)).toEqual(['ls', 'repo ls', 'business ls', 'cache inspect']);
    expect(objects.length).toBeGreaterThan(35);
    const commands = [...arrays, ...objects].map((row) => row.command);
    expect(new Set(commands).size).toBe(commands.length);
    // Every command that ran has a row, and every row ran.
    expect([...printed.keys()].sort()).toEqual([...commands].sort());
  });

  it.each([...arrays, ...objects].filter((row) => row.schema !== '').map((row) => [row.command, row] as const))('name the fields that the schema of %s has', async (_command, row) => {
    const { required, all } = await schemaFields(row);
    // doctor-result puts its report together from a definition; what it prints is compared below.
    if (row.command === 'doctor <task>') return expect([...row.sometimes].sort()).toEqual([...all].sort());
    expect([...row.always, ...row.sometimes].sort()).toEqual([...all].sort());
    // A field can be optional in a schema only for the results of earlier versions.
    expect(row.always).toEqual(expect.arrayContaining(required));
  });

  it.each([...arrays, ...objects].map((row) => [row.command, row] as const))('name the fields that %s prints', (_command, row) => {
    for (const data of printed.get(row.command)!) {
      expect(Array.isArray(data), row.command).toBe(arrays.includes(row));
      const items = Array.isArray(data) ? data : [data];
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        expect(Object.keys(item)).toEqual(expect.arrayContaining(row.always));
        expect([...row.always, ...row.sometimes]).toEqual(expect.arrayContaining(Object.keys(item)));
      }
    }
  });
});

it('describes the nested shapes that a guess gets wrong', () => {
  const [start] = printed.get('start')!;
  const [status] = printed.get('status')!;
  const [ended] = printed.get('end --dry-run')!;
  const listed = printed.get('hooks status --task')!;
  expect(start.repos).toEqual(['web']);
  expect(Object.keys(status.repos)).toEqual(['web', 'api']);
  expect(status.repos.web.delivery).toEqual({ commits: 0, unpushed: 0 });
  const compared = printed.get('child status')![0].repos.web;
  expect(Object.keys(compared)).toEqual(['baseSha', 'child', 'parent', 'ahead', 'behind', 'canFastForward', 'unpushed']);
  for (const side of ['child', 'parent']) expect(Object.keys(compared[side])).toEqual(['branch', 'head', 'hasUncommittedChanges']);
  expect(printed.get('child create')![0].repos[0]).toEqual({ repo: 'web', path: 'repos/web', parentBranch: expect.any(String), baseSha: expect.any(String), taskBranch: expect.any(String) });
  expect(start.hooks.map((entry: any) => entry.event)).toContain('workspace.create.after');
  expect(Object.keys(start.hooks.at(-1).runs[0])).toEqual(['id', 'hookId', 'repo', 'status', 'mode', 'error', 'exitCode', 'stdoutPath', 'stderrPath', 'retryOf']);
  expect(status.hooks).toMatchObject({ counts: { succeeded: 1, failed: 1 }, truncated: false, readiness: 'unverified' });
  expect(Object.keys(ended.hooks)).toEqual(['before', 'after', 'failure']);
  expect(ended.children[0].root).toEqual(expect.any(String));
  expect(Object.keys(ended.plan.web)).toEqual(['block', 'archive', 'delete', 'unpushed', 'errors']);
  expect(Object.keys(ended.contextSize)).toEqual(['bytes', 'files', 'largest', 'unreadable', 'truncated']);
  expect(listed.map((data) => 'total' in data)).toEqual([false, true]);
  const [byId, bySlug, endedById, endedBySlug] = printed.get('hooks status --task-id')!;
  expect(byId.runs).toHaveLength(2);
  expect(bySlug).toMatchObject({ runs: [], resolvedTaskId: status.task.id, warning: expect.stringContaining('--task-id takes the manifest id') });
  // The task had ended when it was asked for by its slug.
  expect(endedById.runs.length).toBeGreaterThan(0);
  expect(endedBySlug).toEqual({ runs: [], readiness: 'unverified' });
  expect(changed.repos.web.dirty).toEqual([' M README.md', '?? new.txt']);
  const [none, both, user] = printed.get('hooks inspect')!;
  expect(none).toEqual({ configPath: null, hooks: [], configs: [] });
  expect(both.configs.map((config: any) => config.subdirectory)).toEqual([undefined, 'sub']);
  expect(user.configs).toEqual([{ configPath: user.configPath, digest: user.digest, hooks: user.hooks, resources: user.resources }]);
  expect(user).toMatchObject({ integrationsDir: path.join(path.dirname(user.configPath), 'hooks.d'), skipped: [] });
  const checks = printed.get('doctor <task>')![0].checks;
  for (const field of ['check', 'ok', 'state', 'category']) expect(checks.every((check: object) => field in check)).toBe(true);
});

const jq = spawnSync('jq', ['--version']).status === 0;
describe.skipIf(!jq)('the filters', () => {
  const filters = [...reference.slice(reference.indexOf('## Filters')).matchAll(/^# (.+)\n(betty .+)$/gm)].map((match) => [match[1]!, match[2]!] as const);
  const execute = (line: string) => {
    const result = spawnSync('sh', ['-c', line.replaceAll('<task>', 'demo').replaceAll('<text>', 'DEM')], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    expect(result.stderr, line).toBe('');
    return result.stdout.trimEnd().split('\n');
  };
  const expected: Record<string, () => unknown[]> = {
    'The ID, slug and directory of every task that can be read': () => ['demo', 'kid'].map((slug) => expect.stringMatching(new RegExp(`^[0-9a-f]{8}\\t${slug}\\t/.+task-${slug}-`))),
    'The tasks with a text in their name, without reading the whole list': () => [`demo\t${demo}`],
    'The slugs of the five newest tasks, the newest first': () => ['kid', 'demo'],
    'The child tasks of a task': () => ['kid'],
    'The repositories of every task with their task branch': () => [
      expect.stringMatching(/^demo\tapi\ttask\/demo\//), expect.stringMatching(/^demo\tweb\ttask\/demo\//), expect.stringMatching(/^kid\tweb\ttask\/kid\//)
    ],
    'The tasks whose manifest cannot be read, with the file to fix': () => [JSON.stringify({ name: 'task-broken', code: 'CONFIG_ERROR', file: path.join(root, 'tasks', 'task-broken', 'context', 'manifest.yaml') })],
    'Each repository of a task: the branch checked out now and the number of changed files': () => [expect.stringMatching(/^api\ttask\/demo\/.+\t0$/), expect.stringMatching(/^web\ttask\/demo\/.+\t2$/)],
    'How many Hook runs of a task are in each status; error is null unless the runs are not known': () => [expect.stringMatching(/^\{"counts":\{("succeeded":1,"failed":1|"failed":1,"succeeded":1)\},"error":null\}$/)],
    'The Hook runs of a task that did not succeed, with the log to read': () => [expect.stringMatching(/^bad\tglobal\tfailed\t\/.+stderr\.log$/)],
    'The checks of doctor that did not pass, whether the command failed or not': () => [
      '{"check":"dirty","repo":"web","state":"drift"}', '{"check":"file:CLAUDE.md","repo":null,"state":"repairable"}'
    ],
    'What the end of a task would meet: always one line': () => [expect.stringMatching(/^\{"hasBlock":true,"blocked":\["web"\],"contextBytes":\d+,"unreadable":\["task-broken"\]\}$/)],
    'Which failure it was: the error code and the subcode, "-" when there is none': () => ['CONFIG_ERROR\ttask-not-found']
  };

  it('are all covered here', () => {
    expect(filters.map(([comment]) => comment)).toEqual(Object.keys(expected));
  });

  it.each(filters)('%s', (comment, line) => {
    const lines = execute(comment.startsWith('Which failure') ? line.replace('<task>', 'nope') : line);
    // The order of `ls` is that of the directory, except with --limit. An ID that comes first is random.
    const withoutId = (text: string) => text.replace(/^[0-9a-f]{8}\t/, '');
    expect(comment.includes('newest') ? lines : [...lines].sort((left, right) => (withoutId(left) < withoutId(right) ? -1 : 1))).toEqual(expected[comment]!());
  });

  it('start with one that shows a shape', () => {
    const [line] = /^betty <command> --json \| jq .+$/m.exec(reference)!;
    expect(execute(line.replace('<command>', 'locate demo')).join('')).toMatch(/^"object"\[ {2}"agentRoot",/);
    expect(execute(line.replace('<command>', 'ls')).join('')).toMatch(/^"array"\[/);
  });
});
