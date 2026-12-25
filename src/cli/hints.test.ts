import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProgram, runCli as runCliEntrypoint } from '../index.js';
import { initRoot } from '../init.js';
import {
  addBusinessRepo, git, makeSourceRepo, makeTempDir, resetTestDistribution, runCli, startTask, useFakeCheckoutProvider, writeRegistry
} from '../testing/index.js';

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Parses `argv` with every action replaced by a no-op: the error Commander raises, or null when it parses. Help (a
 * command group alone) ends the process in Commander, which is caught here as an error `exit <code>`.
 */
async function parseOnly(argv: string[]): Promise<unknown> {
  const program = createProgram({ stdout: () => undefined, stderr: () => undefined, setExitCode: () => undefined });
  const stub = (command: Command): void => {
    if (command.commands.length === 0) command.action(() => undefined);
    command.commands.forEach(stub);
  };
  stub(program);
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  const write = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  try {
    return await program.parseAsync(['node', 'chora', ...argv], { from: 'node' }).then(() => null, (error: unknown) => error);
  } finally {
    exit.mockRestore();
    write.mockRestore();
  }
}

/** The commands in backticks of a hint that start with the CLI name, as argument lists. */
function hintedCommands(hint: string): string[][] {
  return [...hint.matchAll(/`chora ([^`]+)`/g)].map((match) => match[1]!.split(/\s+/));
}

async function sourceFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'test-support') files.push(...await sourceFiles(file));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      files.push(file);
    }
  }
  return files;
}

// Interpolations that stand for options, not for one argument: the selection flags of repos (`--repo <name>`,
// `--business-repo <business>/<name>`). `${finish}` in add-repo's doctor hint is those of the unfinished repos; in the
// hints of failing doctor checks, `${missingFlags}` is those of the missing checkouts and `${allRepos}` those of every
// repo of the task. `${removeFlags}` in add-repo's doctor hint and `${missingFlags}` in remove-repo's are the `--repo <name>`
// flags of the repos it names. Excess arguments are a usage error, so reading one as a single argument would fail the parse.
const OPTION_INTERPOLATIONS: Record<string, string> = { finish: '--repo value', missingFlags: '--repo value', allRepos: '--repo value', removeFlags: '--repo value' };

// Names of a command in prose, whose sentence gives the arguments; they are not commands to copy.
const PROSE_MENTIONS = [
  { file: 'templates.ts', command: 'prompt' },
  { file: 'templates.ts', command: 'start' },
  { file: 'templates.ts', command: 'end' },
  { file: 'child.ts', command: 'child create' }
];

afterEach(() => {
  resetTestDistribution();
  vi.unstubAllEnvs();
});

describe('commands in hints', () => {
  it('every command a message or hint of the core prints in backticks parses', async () => {
    const found: Array<{ file: string; command: string; argv: string[] }> = [];
    for (const file of await sourceFiles(src)) {
      const text = await fs.readFile(file, 'utf8');
      // A command inside a template literal: \`${cliName()} ...\`.
      for (const match of text.matchAll(/\\`\$\{cliName\(\)\} ((?:[^`\\]|\\[^`])*)\\`/g)) {
        const command = match[1]!;
        // An interpolation after a space stands for one argument (a task, a repo); one glued to a word is a suffix
        // (` --project`) that may be empty. A placeholder such as <repo> is one argument, and `...` stands for more.
        const argv = command
          .replace(/\$\{(\w+)\}/g, (whole, name: string) => OPTION_INTERPOLATIONS[name] ?? whole)
          .replace(/(^|\s)\$\{[^}]*\}/g, '$1value')
          .replace(/\$\{[^}]*\}/g, '')
          .replace(/<[^>]+>/g, 'value')
          .split(/\s+/)
          .filter((word) => word !== '' && word !== '...');
        found.push({ file: path.relative(src, file), command, argv });
      }
    }
    // The scan itself works: it finds the hints of remove-repo, restore-repo, doctor and the generated AGENTS.md.
    expect(found.length).toBeGreaterThan(20);
    for (const mention of PROSE_MENTIONS) {
      expect(found.filter((entry) => entry.file === mention.file && entry.argv.join(' ') === mention.command)).not.toEqual([]);
    }
    for (const name of Object.keys(OPTION_INTERPOLATIONS)) {
      expect(found.filter((entry) => entry.command.includes(`\${${name}}`))).not.toEqual([]);
    }
    const failures: Array<{ file: string; command: string; error: string }> = [];
    for (const entry of found) {
      if (PROSE_MENTIONS.some((mention) => mention.file === entry.file && mention.command === entry.argv.join(' '))) continue;
      const error = await parseOnly(entry.argv);
      if (error !== null) failures.push({ file: entry.file, command: entry.command, error: String((error as Error).message) });
    }
    expect(failures).toEqual([]);
  });

  it('parseOnly reports a command that misses an argument', async () => {
    expect(await parseOnly(['restore-repo', '--repo', 'a'])).toMatchObject({ details: { commanderCode: 'commander.missingArgument' } });
    expect(await parseOnly(['restore-repo', 'task', '--repo', 'a'])).toBeNull();
    expect(await parseOnly(['prompt'])).toMatchObject({ message: 'exit 1' });
  });

  it('a doctor whose only failing checks are repairable names the repair of that task, and the commands parse', async () => {
    const root = await makeTempDir('chora-hints-');
    await initRoot(root);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const run = async (...args: string[]) => {
      stdout.length = 0;
      stderr.length = 0;
      let exitCode = 0;
      await runCliEntrypoint(['node', 'chora', '--no-auto-update', '--root', root, '--json', ...args], {
        stdout: (value) => stdout.push(value), stderr: (value) => stderr.push(value), stdin: Readable.from(['']), setExitCode: (value) => { exitCode = value; }
      });
      return exitCode;
    };
    expect(await run('start', 'hinted')).toBe(0);
    const taskRoot = JSON.parse(stdout.join('\n')).data.taskRoot as string;
    const task = path.basename(taskRoot);
    await fs.appendFile(path.join(taskRoot, 'AGENTS.md'), '\nlocal edit\n');
    expect(await run('doctor', task)).toBe(1);
    const repairable = JSON.parse(stderr.join('\n')).error;
    expect(repairable.details.summary).toMatchObject({ drift: 0, repairable: 1, error: 0 });
    expect(repairable.hint).toBe(`Every failing check is repairable: preview with \`chora doctor ${task} --repair --dry-run --json\`, then run \`chora doctor ${task} --repair --execute --json\`.`);
    const commands = hintedCommands(repairable.hint);
    expect(commands).toHaveLength(2);
    for (const argv of commands) expect(await parseOnly(argv)).toBeNull();
    expect(await run('doctor', task, '--repair', '--execute')).toBe(0);
    // A check that the repair does not fix (a missing current-task.md is an error) keeps the general hint.
    await fs.rm(path.join(taskRoot, 'context', 'current-task.md'));
    expect(await run('doctor', task)).toBe(1);
    const other = JSON.parse(stderr.join('\n')).error;
    expect(other.details.summary).toMatchObject({ repairable: 0, error: 1 });
    expect(other.hint).toBe('Inspect the checks and repair the task before continuing.');
  });

  it('a doctor with only drift says the workspace is usable, drift next to a repair names the repair, and an execute that leaves drift says so too', async () => {
    const base = await makeTempDir('chora-hints-drift-');
    const root = path.join(base, 'root');
    vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
    await initRoot(root);
    const source = await makeSourceRepo(path.join(base, 'sources'), 'app');
    await writeRegistry(root, { repos: { app: { local_path: source, source_preference: 'local-first', base_ref: 'main', read_only: false } } });
    const started = await startTask(root, 'drift', ['app'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const task = path.basename(taskRoot);
    await fs.writeFile(path.join(taskRoot, 'repos', 'app', 'work.txt'), 'in progress\n');
    const usable =
      'The workspace is usable: every failing check is drift (such as uncommitted changes, another branch, a base commit that HEAD no longer contains, or a source checkout whose origin is not the registered remote), which no repair changes and work can continue with. Do not discard work to clear it.';

    const drift = await runCli(['--json', 'doctor', task], { root });
    expect(drift.exitCode).toBe(1);
    const driftError = JSON.parse(drift.stderr).error;
    expect(driftError.details).toMatchObject({ ok: false, operational: true, summary: { drift: 1, repairable: 0, error: 0 } });
    expect(driftError.hint).toBe(usable);

    await fs.appendFile(path.join(taskRoot, 'AGENTS.md'), '\nlocal edit\n');
    const mixed = await runCli(['--json', 'doctor', task], { root });
    expect(mixed.exitCode).toBe(1);
    const mixedError = JSON.parse(mixed.stderr).error;
    expect(mixedError.details.summary).toMatchObject({ drift: 1, repairable: 1, error: 0 });
    expect(mixedError.hint).toBe(
      `The workspace is usable. Fix the repairable checks: preview with \`chora doctor ${task} --repair --dry-run --json\`, then run \`chora doctor ${task} --repair --execute --json\`. The other failing checks are drift (such as uncommitted changes, another branch, a base commit that HEAD no longer contains, or a source checkout whose origin is not the registered remote), which no repair changes; do not discard work to clear them.`
    );
    const commands = hintedCommands(mixedError.hint);
    expect(commands).toHaveLength(2);
    for (const argv of commands) expect(await parseOnly(argv)).toBeNull();

    const executed = await runCli(['--json', 'doctor', task, '--repair', '--execute'], { root });
    expect(executed.exitCode).toBe(1);
    const executedError = JSON.parse(executed.stderr).error;
    expect(executedError.details.repair.actions).toEqual([expect.objectContaining({ check: 'file:AGENTS.md', status: 'applied' })]);
    expect(executedError.details.summary).toMatchObject({ drift: 1, repairable: 0, error: 0 });
    expect(executedError.hint).toBe(usable);
  });

  it('a repairable check that brings no repair action keeps the general hint, because the repair would not fix it', async () => {
    // A plugin's doctor check may say `repairable`, but the repair only applies the core's own actions, so
    // `--repair --execute` would leave this check failing.
    let selected = true;
    useFakeCheckoutProvider({
      doctorChecks: ({ repoName }) => [{ check: { repo: repoName, check: 'fake-selection' }, ok: selected, failureState: 'repairable', category: 'fake-materialization' }]
    });
    const base = await makeTempDir('chora-hints-plugin-');
    const root = path.join(base, 'root');
    vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
    await initRoot(root);
    const source = await makeSourceRepo(path.join(base, 'sources'), 'app');
    const remote = path.join(base, 'sources', 'app.git');
    git(['clone', '--quiet', '--bare', source, remote]);
    await writeRegistry(root, { repos: { app: { local_path: source, git_url: remote, source_preference: 'git-url-first', base_ref: 'main', read_only: false } } });
    await addBusinessRepo(root, 'webapp', 'app', { type: 'fake', selectors: ['pkg-a'] });
    const started = await startTask(root, 'plugin-check', [], {}, { deps: 'off', refreshLocal: false, businessRepoPairs: ['webapp/app'] });
    const task = path.basename(started.taskRoot as string);
    selected = false;
    const result = await runCli(['--json', 'doctor', task], { root });
    expect(result.exitCode).toBe(1);
    const error = JSON.parse(result.stderr).error;
    expect(error.details.summary).toMatchObject({ drift: 0, repairable: 1, error: 0 });
    expect(error.details.checks.find((check: { check: string }) => check.check === 'fake-selection')).not.toHaveProperty('repairAction');
    expect(error.hint).toBe('Inspect the checks and repair the task before continuing.');
  });
});
