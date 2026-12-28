import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProgram, runCli as runCliEntrypoint } from '../index.js';
import { pluginsConfigPath, setPluginRegistry } from '../plugins.js';
import { makeTempDir } from '../testing/index.js';
import { UsageError } from './usage-error.js';

async function runCli(args: string[]): Promise<{ stdout: string[]; stderr: string[]; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await runCliEntrypoint(['node', 'betty', '--no-auto-update', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => { exitCode = value; }
  });
  return { stdout, stderr, exitCode };
}

afterEach(() => {
  setPluginRegistry({ records: [], plugins: [] });
  vi.restoreAllMocks();
});

describe('usage errors', () => {
  it.each([
    [['ls', '--bogus'], 'ls', "unknown option '--bogus'", 'commander.unknownOption', 'betty ls --help', { subcode: 'unknown-option', retryable: false }],
    [['end', 'demo', '--dryrun'], 'end', "unknown option '--dryrun'\n(Did you mean --dry-run?)", 'commander.unknownOption', 'betty end --help', { subcode: 'unknown-option', retryable: false, suggestions: ['--dry-run'] }],
    [['--bogus'], 'betty', "unknown option '--bogus'", 'commander.unknownOption', 'betty --help', { subcode: 'unknown-option', retryable: false }],
    [['frobnicate'], 'betty', "unknown command 'frobnicate'", 'commander.unknownCommand', 'betty --help', { subcode: 'unknown-command', retryable: false }],
    [['lss'], 'betty', "unknown command 'lss'\n(Did you mean ls?)", 'commander.unknownCommand', 'betty --help', { subcode: 'unknown-command', retryable: false, suggestions: ['ls'] }],
    [['hooks', 'plock'], 'hooks', "unknown command 'plock'\n(Did you mean one of locks, unlock?)", 'commander.unknownCommand', 'betty hooks --help', { subcode: 'unknown-command', retryable: false, suggestions: ['locks', 'unlock'] }],
    [['hooks', 'complete', 'x'], 'hooks', "unknown command 'complete'", 'commander.unknownCommand', 'betty hooks --help', { subcode: 'unknown-command', retryable: false }],
    // The caller's own text is no suggestion, even when it looks like the line Commander adds.
    [['ls', "--zzzzzz'\n(Did you mean rm?)"], 'ls', "unknown option '--zzzzzz'\n(Did you mean rm?)'", 'commander.unknownOption', 'betty ls --help', { subcode: 'unknown-option', retryable: false }],
    [['status'], 'status', "missing required argument 'task'", 'commander.missingArgument', 'betty status --help'],
    [['child', 'create', 'parent'], 'child create', "missing required argument 'slug'", 'commander.missingArgument', 'betty child create --help'],
    [['hooks', 'wait', 'run', '--timeout'], 'hooks wait', "option '--timeout <seconds>' argument missing", 'commander.optionMissingArgument', 'betty hooks wait --help'],
    [['status', 'demo', '--root'], 'betty', "option '--root <path>' argument missing", 'commander.optionMissingArgument', 'betty --help'],
    [['hooks', 'plan', 'demo'], 'hooks plan', "required option '--event <event>' not specified", 'commander.missingMandatoryOptionValue', 'betty hooks plan --help'],
    // An excess positional argument: `start fix-login api-service` (no --repo) used to create a repository-free task.
    [['start', 'fix-login', 'api-service'], 'start', "too many arguments for 'start'. Expected 1 argument but got 2.", 'commander.excessArguments', 'betty start --help'],
    [['end', 'demo', 'execute'], 'end', "too many arguments for 'end'. Expected 1 argument but got 2.", 'commander.excessArguments', 'betty end --help'],
    [['ls', 'demo'], 'ls', "too many arguments for 'ls'. Expected 0 arguments but got 1.", 'commander.excessArguments', 'betty ls --help'],
    [['config', 'set', 'checkout-workers', '4', '8'], 'config set', "too many arguments for 'set'. Expected 2 arguments but got 3.", 'commander.excessArguments', 'betty config set --help'],
    [['hooks', 'status', 'run-a', 'run-b'], 'hooks status', "too many arguments for 'status'. Expected 1 argument but got 2.", 'commander.excessArguments', 'betty hooks status --help'],
    // An operand after `--` counts, and so does one more than a command with two arguments takes.
    [['status', '--', 'demo', 'extra'], 'status', "too many arguments for 'status'. Expected 1 argument but got 2.", 'commander.excessArguments', 'betty status --help'],
    [['child', 'create', 'parent', 'kid', 'extra'], 'child create', "too many arguments for 'create'. Expected 2 arguments but got 3.", 'commander.excessArguments', 'betty child create --help'],
    // `add-repo <task> api` (without --repo) used to fail with a misleading CONFIG_ERROR, `doctor <task> repair` ran a plain doctor.
    [['add-repo', 'demo', 'api'], 'add-repo', "too many arguments for 'add-repo'. Expected 1 argument but got 2.", 'commander.excessArguments', 'betty add-repo --help'],
    [['doctor', 'demo', 'repair'], 'doctor', "too many arguments for 'doctor'. Expected 1 argument but got 2.", 'commander.excessArguments', 'betty doctor --help']
  ] as Array<[string[], string, string, string, string, Record<string, unknown>?]>)('reports %j under --json as one VALIDATION_ERROR envelope on stderr, exit 1', async (args, command, message, commanderCode, help, added = {}) => {
    const root = await makeTempDir('betty-usage-');
    // --json goes first: `--root` at the end has no value in one case.
    const result = await runCli(['--json', '--root', root, ...args]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr).toHaveLength(1);
    expect(JSON.parse(result.stderr[0])).toEqual({
      ok: false,
      command,
      error: { code: 'VALIDATION_ERROR', message, hint: `Run \`${help}\` for usage.`, details: { commanderCode, ...added } }
    });
    // Nothing is created in the root: the command never ran.
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('keeps the text of Commander without --json, through the runtime, exit 1', async () => {
    const root = await makeTempDir('betty-usage-');
    expect(await runCli(['--root', root, 'status'])).toEqual({ stdout: [], stderr: ["error: missing required argument 'task'"], exitCode: 1 });
    expect(await runCli(['--root', root, 'end', 'demo', '--dryrun'])).toEqual({
      stdout: [], stderr: ["error: unknown option '--dryrun'\n(Did you mean --dry-run?)"], exitCode: 1
    });
    expect(await runCli(['--root', root, 'start', 'fix-login', 'api-service'])).toEqual({
      stdout: [], stderr: ["error: too many arguments for 'start'. Expected 1 argument but got 2."], exitCode: 1
    });
    // A `--json` after `--` is an operand, not the global option: the error stays Commander's line.
    expect(await runCli(['--root', root, 'status', 'demo', '--', '--json'])).toEqual({
      stdout: [], stderr: ["error: too many arguments for 'status'. Expected 1 argument but got 2."], exitCode: 1
    });
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('leaves variadic and optional arguments, operands after `--` and the removed deps commands as they were', async () => {
    const root = await makeTempDir('betty-usage-');
    const notUsageError = async (args: string[]) => {
      const result = await runCli(['--root', root, '--json', ...args]);
      const envelope = JSON.parse([...result.stdout, ...result.stderr].join('\n')) as { error?: { details?: { commanderCode?: string } } };
      expect(envelope.error?.details?.commanderCode, JSON.stringify(args)).toBeUndefined();
      return envelope;
    };
    // Variadic arguments take any number of operands.
    await notUsageError(['repo', 'pull', 'repo-a', 'repo-b', 'repo-c']);
    await notUsageError(['pool', 'status', 'repo-a', 'repo-b', 'repo-c']);
    // An optional argument takes one operand, and none.
    await notUsageError(['hooks', 'status', 'run-a']);
    await notUsageError(['hooks', 'status']);
    // The remote locate probe passes its selector after `--`: one operand.
    await notUsageError(['locate', '--', 'demo']);
    // A removed command still says it was removed, whatever it is given.
    expect(await notUsageError(['deps', 'status', 'demo', 'extra'])).toMatchObject({ ok: false, error: { code: 'DEPS_REMOVED' } });
    expect(await notUsageError(['deps', 'run', 'demo', 'repo-a', 'repo-b'])).toMatchObject({ ok: false, error: { code: 'DEPS_REMOVED' } });
  });

  it('takes --json from anywhere before `--`, as every command does', async () => {
    const root = await makeTempDir('betty-usage-');
    const result = await runCli(['--root', root, 'ls', '--bogus', '--json']);
    expect(JSON.parse(result.stderr.join('\n'))).toMatchObject({ command: 'ls', error: { details: { commanderCode: 'commander.unknownOption' } } });
  });

  it('writes the envelope to an explicit --log-dir, and nothing into the root', async () => {
    const root = await makeTempDir('betty-usage-');
    const logDir = path.join(await makeTempDir('betty-usage-log-'), 'logs');
    const result = await runCli(['--root', root, '--log-dir', logDir, 'hooks', 'plan', 'demo']);
    expect(result.stderr).toEqual(["error: required option '--event <event>' not specified"]);
    const logged = JSON.parse(await fs.readFile(path.join(logDir, 'command-result.json'), 'utf8'));
    expect(logged).toEqual({
      ok: false,
      command: 'hooks plan',
      error: {
        code: 'VALIDATION_ERROR',
        message: "required option '--event <event>' not specified",
        hint: 'Run `betty hooks plan --help` for usage.',
        details: { commanderCode: 'commander.missingMandatoryOptionValue' }
      },
      loggedAt: expect.any(String),
      logDir,
      version: expect.any(String)
    });
    expect(logged).not.toHaveProperty('startedAt');
    expect(logged).not.toHaveProperty('durationMs');
    expect(await fs.readdir(root)).toEqual([]);
  });

  it('stays a usage error while a plugin failed to load: Commander parses before the plugin gate', async () => {
    const root = await makeTempDir('betty-usage-');
    await fs.mkdir(path.dirname(pluginsConfigPath(root)), { recursive: true });
    await fs.writeFile(pluginsConfigPath(root), YAML.stringify({ schema_version: 1, plugins: [{ module: path.join(root, 'missing.mjs') }] }));
    const usage = await runCli(['--root', root, '--json', 'status']);
    expect(usage.exitCode).toBe(1);
    expect(JSON.parse(usage.stderr.join('\n'))).toMatchObject({ command: 'status', error: { code: 'VALIDATION_ERROR', details: { commanderCode: 'commander.missingArgument' } } });
    const gated = await runCli(['--root', root, '--json', 'status', 'demo']);
    expect(gated.exitCode).toBe(3);
    expect(JSON.parse(gated.stderr.join('\n')).error.code).toBe('CONFIG_ERROR');
    // An operand more than a command takes is found by the parse too, also a `--help` after `--` (not a help request).
    for (const args of [['ls', 'extra'], ['ls', '--', '--help'], ['ls', '--', '-h']]) {
      const excess = await runCli(['--root', root, '--json', ...args]);
      expect(excess.exitCode, JSON.stringify(args)).toBe(1);
      expect(JSON.parse(excess.stderr.join('\n'))).toEqual({
        ok: false,
        command: 'ls',
        error: { code: 'VALIDATION_ERROR', message: "too many arguments for 'ls'. Expected 0 arguments but got 1.", hint: 'Run `betty ls --help` for usage.', details: { commanderCode: 'commander.excessArguments' } }
      });
    }
  });

  it('leaves help and --version to Commander, which ends the process', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    const written = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    const root = await makeTempDir('betty-usage-');
    // A group without a subcommand prints its help to stderr and exits 1.
    await expect(runCli(['--root', root, '--json', 'hooks'])).rejects.toThrow('exit 1');
    expect(written.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain('Usage: betty hooks');
    await expect(runCli(['--root', root, '--json', 'hooks', '--help'])).rejects.toThrow('exit 0');
    await expect(runCli(['--root', root, '--json', '--version'])).rejects.toThrow('exit 0');
    expect(exit.mock.calls).toEqual([[1], [0], [0]]);
  });

  it('rejects the parse of a program built with createProgram instead of ending the process', async () => {
    const stderr: string[] = [];
    const program = createProgram({ stdout: () => undefined, stderr: (value) => stderr.push(value), setExitCode: () => undefined });
    const parsed = program.parseAsync(['node', 'betty', 'status'], { from: 'node' });
    await expect(parsed).rejects.toBeInstanceOf(UsageError);
    await expect(parsed).rejects.toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1, command: 'status', details: { commanderCode: 'commander.missingArgument' } });
    expect(stderr).toEqual(["error: missing required argument 'task'"]);
  });
});
