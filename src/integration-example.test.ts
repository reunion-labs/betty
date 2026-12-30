// examples/integration, run from start to end as its own process against the CLI: what docs/integrating.md promises an
// integration is what this example uses.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { git } from './shell.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeSourceRepo, makeTempDir, writeExecutable } from './testing/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const example = path.join(repoRoot, 'examples/integration');

let base: string;
let config: string;
let env: NodeJS.ProcessEnv;
const run = (command: string, ...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(command, args, { cwd: base, env, encoding: 'utf8', timeout: externalTimeout(50_000) });
  return { status, stdout, stderr };
};
const demoBot = (...args: string[]) => run(process.execPath, path.join(example, 'demo-bot.mjs'), ...args);
const betty = (...args: string[]) => {
  const { status, stdout, stderr } = run('betty', ...args, '--json');
  expect(status, stderr).toBe(0);
  return JSON.parse(stdout).data;
};

beforeEach(async () => {
  base = await makeTempDir('betty-integration-example-');
  config = path.join(base, 'config');
  const bin = path.join(base, 'bin'), sources = path.join(base, 'sources');
  for (const directory of [bin, sources]) await fs.mkdir(directory);
  await writeExecutable(bin, 'betty', `#!/bin/sh\nexec '${process.execPath}' --import '${createRequire(import.meta.url).resolve('tsx')}' '${path.join(repoRoot, 'src/index.ts')}' "$@"\n`);
  env = { ...process.env, PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`, HOME: base,
    BETTY_ROOT: path.join(base, 'root'), BETTY_CONFIG_HOME: config, BETTY_AUTO_UPDATE: '0', BETTY_POOL_AUTOFILL: '0' };
  // A local repository without a remote, whose dependencies are "installed" by a Hook that goes on after `start`.
  const web = await makeSourceRepo(sources, 'web');
  await fs.mkdir(path.join(web, '.betty'));
  await fs.writeFile(path.join(web, 'install.sh'), 'sleep 0.5\necho installed > installed.txt\n');
  await fs.writeFile(path.join(web, '.betty/hooks.json'), JSON.stringify({ schema_version: 1, hooks: [
    { id: 'install', enabled: true, events: ['workspace.create.after'], script: 'install.sh', interpreter: '/bin/sh', mode: 'async', cwd: 'repo' }] }));
  git(['add', '.'], web); git(['commit', '-m', 'hooks'], web);
  betty('init', '--repo-dir', sources);
});

describe('the example integration', () => {
  it('goes through the whole life of a task and leaves the Hooks of another integration alone', { timeout: externalTimeout(60_000) }, async () => {
    // The other one writes down what it sees, before and after the example has come and gone.
    const directory = path.join(config, 'hooks.d'), log = path.join(base, 'other.log');
    await fs.mkdir(path.join(directory, 'other'), { recursive: true });
    await fs.writeFile(path.join(directory, 'other/note.sh'), `echo note >> '${log}'\n`);
    await fs.writeFile(path.join(directory, 'other.json'), JSON.stringify({ schema_version: 1, hooks: [
      { id: 'close-session', enabled: true, events: ['workspace.create.after', 'workspace.destroy.before'], script: 'other/note.sh', interpreter: '/bin/sh' }] }));
    const others = async () => Promise.all(['other.json', 'other/note.sh'].map((file) => fs.readFile(path.join(directory, file), 'utf8')));
    const before = await others();

    const result = demoBot('Fix login', 'web');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const summary = JSON.parse(result.stdout);
    // installed.txt is there because the example waited for the Hook of the repository.
    expect(summary).toEqual({ taskId: expect.stringMatching(/^[a-f0-9]{8}$/), branch: `task/fix-login/${summary.taskId}`, changedFiles: 1, unpushed: 0, hooks: expect.arrayContaining(['install: succeeded', 'close-session: succeeded']),
      endedAt: expect.any(String), session: { taskId: summary.taskId, state: 'closed' } });
    expect(betty('ls')).toEqual([]);
    expect(betty('hooks', 'status', '--task-id', summary.taskId).runs.map((item: any) => [item.hookId, path.basename(item.configPath), item.status]).sort()).toEqual([
      ['close-session', 'demo-bot.json', 'succeeded'], ['close-session', 'other.json', 'succeeded'], ['close-session', 'other.json', 'succeeded'], ['install', 'hooks.json', 'succeeded']]);
    expect((await fs.readdir(directory)).sort()).toEqual(['other', 'other.json']);
    expect(await others()).toEqual(before);
    expect(await fs.readFile(log, 'utf8')).toBe('note\nnote\n');
  });

  it('does not end a task that was there before, and leaves the work in it alone', { timeout: externalTimeout(60_000) }, async () => {
    const { task, taskRoot } = betty('start', 'my work', '--repo', 'web');
    betty('hooks', 'wait', '--task', task.id);
    const checkout: string = betty('status', task.id).repos.web.path;
    await fs.writeFile(path.join(checkout, 'mine.txt'), 'committed\n');
    git(['add', 'mine.txt'], checkout); git(['commit', '-m', 'work that is not pushed'], checkout);
    await fs.writeFile(path.join(checkout, 'new.txt'), 'not committed\n');
    const work = async () => ({ head: git(['rev-parse', 'HEAD'], checkout), status: git(['status', '--porcelain'], checkout),
      files: await Promise.all(['mine.txt', 'new.txt'].map((file) => fs.readFile(path.join(checkout, file), 'utf8'))) });
    const before = await work();

    const refused = demoBot('my work', 'web');
    expect(refused.status).toBe(1);
    expect(refused.stdout).toBe('');
    expect(refused.stderr).toContain(`The task "my work" exists already, in ${taskRoot}, so this example does not end it.`);
    expect(betty('ls')).toMatchObject([{ id: task.id, root: taskRoot }]);
    expect(await work()).toEqual(before);
    expect(await fs.readdir(path.join(taskRoot, 'context'))).not.toContain('demo-bot');
    expect(await fs.readdir(path.join(config, 'hooks.d'))).toEqual([]);

    const other = demoBot('other work', 'web');
    expect(other.status, other.stderr).toBe(0);
    expect(betty('ls')).toMatchObject([{ id: task.id }]);
    expect(await work()).toEqual(before);
  });

  it('does not even move a checkout of such a task that is on another branch', { timeout: externalTimeout(60_000) }, async () => {
    const { task, taskRoot } = betty('start', 'my work', '--repo', 'web');
    betty('hooks', 'wait', '--task', task.id);
    const checkout: string = betty('status', task.id).repos.web.path;
    git(['switch', '-c', 'experiment'], checkout);
    await fs.writeFile(path.join(checkout, 'new.txt'), 'not committed\n');
    const files = async () => (await fs.readdir(taskRoot, { recursive: true })).sort();
    const before = await files();

    expect(demoBot('my work', 'web')).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('The task "my work" exists already, in ') });
    expect(git(['branch', '--show-current'], checkout).stdout).toBe('experiment\n');
    expect(await fs.readFile(path.join(checkout, 'new.txt'), 'utf8')).toBe('not committed\n');
    // Nothing went to quarantine/ of the root, and nothing in the task was written.
    expect(await fs.readdir(path.join(base, 'root/quarantine')).catch(() => [])).toEqual([]);
    expect(await files()).toEqual(before);
  });

  it('does not end a task that somebody else created after its dry run', { timeout: externalTimeout(60_000) }, async () => {
    const bin = path.join(base, 'between');
    await fs.mkdir(bin);
    await writeExecutable(bin, 'betty', `#!/bin/sh\nPATH=\${PATH#*:}\nbetty "$@" || exit\ncase "$*" in *--dry-run*) betty start 'my work' --repo web --json > /dev/null;; esac\n`);
    env.PATH = `${bin}${path.delimiter}${env.PATH}`;
    expect(demoBot('my work', 'web')).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('The task "my work" exists already, in ') });
    env.PATH = env.PATH!.slice(bin.length + 1);
    const [task] = betty('ls');
    expect(task).toMatchObject({ slug: 'my-work' });
    expect(await fs.readdir(path.join(task.root, 'context'))).not.toContain('demo-bot');
    expect(await fs.readdir(path.join(config, 'hooks.d'))).toEqual([]);
  });

  it('removes its Hook file also when a command fails, with the reason of the CLI', { timeout: externalTimeout(60_000) }, async () => {
    const result = demoBot('Fix login', 'unknown');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('betty start: CONFIG_ERROR: Repo "unknown" is not registered');
    expect(await fs.readdir(path.join(config, 'hooks.d'))).toEqual([]);
  });

  it('keeps to what the guide says: only the standard library, no YAML and no search in directories', async () => {
    const files = (await fs.readdir(example)).filter((file) => file.endsWith('.mjs'));
    expect(files).toEqual(['close-session.mjs', 'demo-bot.mjs']);
    for (const file of files) {
      const source = await fs.readFile(path.join(example, file), 'utf8');
      expect([...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]!.split(':')[0])).toEqual(expect.arrayContaining(['node']));
      expect(source).not.toMatch(/from '(?!node:)|import\(|require\(|ya?ml|readdir|opendir|glob/i);
      expect(source.split('\n').length).toBeLessThanOrEqual(80);
    }
  });
});
