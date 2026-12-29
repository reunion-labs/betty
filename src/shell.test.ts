import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandFailure, git, lastOutput, MAX_FAILURE_OUTPUT_BYTES, run, runBounded, runLogged, spawnDetached, type RunOptions } from './shell.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeTempDir } from './testing/index.js';

let caller = '';
let target = '';

async function repoWithCommit(directory: string, subject: string): Promise<string> {
  await fs.mkdir(directory, { recursive: true });
  git(['init', '-q', '-b', 'main'], directory);
  await fs.writeFile(path.join(directory, `${subject}.txt`), `${subject}\n`);
  git(['add', '.'], directory);
  git(['commit', '-q', '-m', subject], directory);
  return fs.realpath(directory);
}

beforeEach(async () => {
  const base = await makeTempDir('betty-shell-env-');
  caller = await repoWithCommit(path.join(base, 'caller'), 'caller');
  target = await repoWithCommit(path.join(base, 'target'), 'target');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the result of a command', () => {
  it('says when a command gave no answer, and keeps bytes that are not UTF-8 when asked to', () => {
    const options = { allowFailure: true };
    expect(run('sh', ['-c', 'exit 3'], options)).toEqual({ stdout: '', stderr: '', status: 3 });
    expect(run('sh', ['-c', 'kill -9 $$'], options)).toEqual({ stdout: '', stderr: '', status: 1, unanswered: true });
    expect(run('no-such-command', [], options)).toMatchObject({ status: 1, stderr: expect.stringContaining('ENOENT'), unanswered: true });
    const print = ['-c', "printf 'a\\377\\303\\251'"];
    expect(run('sh', print).stdout).toBe('a\uFFFD\u00e9');
    expect(Buffer.from(run('sh', print, { encoding: 'latin1' }).stdout, 'latin1')).toEqual(Buffer.from([0x61, 0xff, 0xc3, 0xa9]));
  });
});

// Git exports these to hooks and aliases, so a CLI started from a pre-commit hook
// or `rebase --exec` inherits them, pointing at the repository that ran the hook.
describe('the environment of git calls', () => {
  it('drops the repository variables a caller inherited', () => {
    vi.stubEnv('GIT_DIR', path.join(caller, '.git'));
    vi.stubEnv('GIT_WORK_TREE', caller);
    vi.stubEnv('GIT_COMMON_DIR', path.join(caller, '.git'));
    vi.stubEnv('GIT_OBJECT_DIRECTORY', path.join(caller, '.git', 'objects'));
    vi.stubEnv('GIT_PREFIX', 'sub/');
    expect(git(['log', '-1', '--format=%s'], target).stdout.trim()).toBe('target');
    expect(git(['rev-parse', '--show-toplevel'], target).stdout.trim()).toBe(target);
    expect(run('git', ['log', '-1', '--format=%s'], { cwd: target }).stdout.trim()).toBe('target');
  });

  it('reads the index of the repository it runs in, not an inherited GIT_INDEX_FILE', () => {
    // A pre-commit hook exports the index of the commit being made.
    vi.stubEnv('GIT_INDEX_FILE', path.join(caller, '.git', 'index'));
    expect(git(['status', '--porcelain'], target).stdout).toBe('');
    expect(git(['ls-files'], target).stdout.trim()).toBe('target.txt');
  });

  it('keeps a repository variable the caller passes', () => {
    vi.stubEnv('GIT_DIR', path.join(target, '.git'));
    expect(run('git', ['log', '-1', '--format=%s'], { cwd: target, env: { GIT_DIR: path.join(caller, '.git') } }).stdout.trim()).toBe('caller');
  });

  it('keeps the configuration, identity and other variables, and the environment of other commands', () => {
    vi.stubEnv('GIT_DIR', path.join(caller, '.git'));
    vi.stubEnv('GIT_AUTHOR_NAME', 'Inherited Author');
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'betty.inherited');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'kept');
    expect(git(['var', 'GIT_AUTHOR_IDENT'], target).stdout).toContain('Inherited Author');
    expect(git(['config', '--get', 'betty.inherited'], target).stdout.trim()).toBe('kept');
    expect(run(process.execPath, ['-e', 'console.log(process.env.GIT_DIR)']).stdout.trim()).toBe(path.join(caller, '.git'));
    expect(process.env.GIT_DIR).toBe(path.join(caller, '.git'));
  });
});

// The documented list (docs/cli-contract.md): the location variables of `git rev-parse --local-env-vars`.
const REPOSITORY_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_GRAFT_FILE',
  'GIT_SHALLOW_FILE',
  'GIT_PREFIX'
];
// Variables that must still reach Git: configuration, identity, ssh, prompts, tracing, and the other
// `--local-env-vars` entries that change config, refs or object lookup but do not locate a repository.
const PASSED_THROUGH = [
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_NAMESPACE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_AUTHOR_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_SSH_COMMAND',
  'GIT_TERMINAL_PROMPT',
  'GIT_TRACE2_EVENT'
];
const DUMP_FILE_VARIABLE = 'SHELL_TEST_ENV_DUMP';

// Puts a `git` first on PATH that prints the environment it was started with (or writes it to the file named
// by SHELL_TEST_ENV_DUMP, for the detached runner whose output nobody reads), so a test sees exactly the
// environment a runner gives Git. Returns the directory, which also holds the same script as `git.exe` (the
// name Git has on Windows) and under a name that is not Git's.
async function installEnvironmentDumpingGit(): Promise<string> {
  const bin = await makeTempDir('betty-shell-env-bin-');
  const script = `#!/bin/sh
if [ -n "\${${DUMP_FILE_VARIABLE}:-}" ]; then env > "\$${DUMP_FILE_VARIABLE}.tmp" && mv "\$${DUMP_FILE_VARIABLE}.tmp" "\$${DUMP_FILE_VARIABLE}"; else env; fi
`;
  for (const name of ['git', 'git.exe', 'not-git']) {
    await fs.writeFile(path.join(bin, name), script, { mode: 0o755 });
  }
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);
  return bin;
}

function parseEnvironment(output: string): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const line of output.split('\n')) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) {
      environment[match[1]] = match[2];
    }
  }
  return environment;
}

async function waitForFile(file: string): Promise<string> {
  const deadline = Date.now() + externalTimeout(10_000);
  for (;;) {
    const content = await fs.readFile(file, 'utf8').catch(() => null);
    if (content !== null) {
      return content;
    }
    if (Date.now() > deadline) {
      throw new Error(`the detached child never wrote ${file}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// What every runner hands `command`: run, git, runLogged, runBounded and spawnDetached.
async function environmentsOf(command: string, options: RunOptions = {}): Promise<Record<string, Record<string, string>>> {
  const logs = await makeTempDir('betty-shell-env-logs-');
  const dump = path.join(logs, 'detached.env');
  const environments: Record<string, Record<string, string>> = {
    run: parseEnvironment(run(command, [], options).stdout),
    runLogged: parseEnvironment(
      (await runLogged(command, [], { ...options, stdoutFile: path.join(logs, 'out.log'), stderrFile: path.join(logs, 'err.log') })).stdout
    ),
    runBounded: parseEnvironment((await runBounded(command, [], { ...options, timeoutMs: externalTimeout(10_000) })).stdout)
  };
  if (command === 'git' && !options.env) {
    environments.git = parseEnvironment(git([]).stdout);
  }
  spawnDetached(command, [], { ...options, env: { ...options.env, [DUMP_FILE_VARIABLE]: dump } });
  environments.spawnDetached = parseEnvironment(await waitForFile(dump));
  return environments;
}

describe('the environment every runner gives a child', () => {
  function stubAll(names: string[], prefix: string): void {
    for (const name of names) {
      vi.stubEnv(name, `${prefix}-${name}`);
    }
  }

  it('leaves out exactly the repository variables for git, on every runner', async () => {
    await installEnvironmentDumpingGit();
    stubAll(REPOSITORY_VARIABLES, 'inherited');
    stubAll(PASSED_THROUGH, 'inherited');
    const environments = await environmentsOf('git');
    expect(Object.keys(environments).sort()).toEqual(['git', 'run', 'runBounded', 'runLogged', 'spawnDetached']);
    for (const [runner, environment] of Object.entries(environments)) {
      const repositoryNames = Object.keys(environment).filter((name) => REPOSITORY_VARIABLES.includes(name));
      expect({ runner, repositoryNames }).toEqual({ runner, repositoryNames: [] });
      for (const name of PASSED_THROUGH) {
        expect({ runner, name, value: environment[name] }).toEqual({ runner, name, value: `inherited-${name}` });
      }
      // Ordinary variables are inherited as before.
      expect({ runner, path: environment.PATH }).toEqual({ runner, path: process.env.PATH });
    }
    // The caller's own environment is not changed.
    for (const name of REPOSITORY_VARIABLES) {
      expect(process.env[name]).toBe(`inherited-${name}`);
    }
  }, externalTimeout(30_000));

  it('leaves out the repository variables for git started by its path, on every runner', async () => {
    // A plugin may run the absolute path resolveExecutable returns.
    const bin = await installEnvironmentDumpingGit();
    stubAll(REPOSITORY_VARIABLES, 'inherited');
    for (const command of [path.join(bin, 'git'), path.join(bin, 'git.exe')]) {
      const environments = await environmentsOf(command);
      expect(Object.keys(environments).sort()).toEqual(['run', 'runBounded', 'runLogged', 'spawnDetached']);
      for (const [runner, environment] of Object.entries(environments)) {
        const repositoryNames = Object.keys(environment).filter((name) => REPOSITORY_VARIABLES.includes(name));
        expect({ command, runner, repositoryNames }).toEqual({ command, runner, repositoryNames: [] });
        expect({ command, runner, path: environment.PATH }).toEqual({ command, runner, path: process.env.PATH });
      }
    }
  }, externalTimeout(30_000));

  it('keeps every repository variable the call passes in its env, on every runner', async () => {
    await installEnvironmentDumpingGit();
    stubAll(REPOSITORY_VARIABLES, 'inherited');
    const passed = Object.fromEntries(REPOSITORY_VARIABLES.map((name) => [name, `passed-${name}`]));
    const environments = await environmentsOf('git', { env: passed });
    expect(Object.keys(environments).sort()).toEqual(['run', 'runBounded', 'runLogged', 'spawnDetached']);
    for (const [runner, environment] of Object.entries(environments)) {
      for (const name of REPOSITORY_VARIABLES) {
        expect({ runner, name, value: environment[name] }).toEqual({ runner, name, value: `passed-${name}` });
      }
    }
  }, externalTimeout(30_000));

  it('passes the repository variables to any other command, on every runner', async () => {
    const bin = await installEnvironmentDumpingGit();
    stubAll(REPOSITORY_VARIABLES, 'inherited');
    for (const command of ['not-git', path.join(bin, 'not-git')]) {
      const environments = await environmentsOf(command);
      for (const [runner, environment] of Object.entries(environments)) {
        for (const name of REPOSITORY_VARIABLES) {
          expect({ command, runner, name, value: environment[name] }).toEqual({ command, runner, name, value: `inherited-${name}` });
        }
      }
    }
  }, externalTimeout(30_000));
});

// The error of a failed command: one shape for run, runLogged and the Git helpers, a bounded size, and a short
// sentence before what Git printed for the failures an agent meets most.
describe('commandFailure', () => {
  const failed = (stderr: string, overrides: Record<string, unknown> = {}) => ({ stdout: '', stderr, status: 128, ...overrides });

  it('describes the command, its directory and status, and keeps the output as the hint', () => {
    const error = commandFailure('git', ['fetch', 'origin'], '/some/dir', failed('fatal: boom\n', { stdout: 'out\n' }));
    expect(error).toMatchObject({
      code: 'GIT_CACHE_ERROR',
      exitCode: 4,
      message: 'git fetch origin failed',
      hint: 'fatal: boom',
      details: { command: 'git', args: ['fetch', 'origin'], cwd: '/some/dir', status: 128, stdout: 'out\n', stderr: 'fatal: boom\n', timedOut: false }
    });
    expect(error.details).not.toHaveProperty('stderrTruncated');
    expect(error.details).not.toHaveProperty('outputLimitExceeded');
    expect(commandFailure('git', ['status'], undefined, failed('', { stdout: 'only stdout\n' })).hint).toBe('only stdout');
    expect(commandFailure('git', ['status'], undefined, failed('')).hint).toBe('');
    expect(commandFailure('git', ['status'], undefined, failed('x', { timedOut: true, outputLimitExceeded: true })).details).toMatchObject({ timedOut: true, outputLimitExceeded: true });
  });

  it('keeps the last 16 KiB of each stream, flags the cut, and puts the same tail in the hint', () => {
    const stderr = `${'a'.repeat(40_000)}END-OF-STDERR`;
    const stdout = `${'b'.repeat(20_000)}END-OF-STDOUT`;
    const error = commandFailure('git', ['log'], undefined, failed(stderr, { stdout }));
    const details = error.details as { stderr: string; stdout: string; stderrTruncated?: boolean; stdoutTruncated?: boolean };
    expect(Buffer.byteLength(details.stderr)).toBe(MAX_FAILURE_OUTPUT_BYTES);
    expect(details.stderr.endsWith('END-OF-STDERR')).toBe(true);
    expect(details.stderrTruncated).toBe(true);
    expect(details.stdoutTruncated).toBe(true);
    expect(Buffer.byteLength(details.stdout)).toBe(MAX_FAILURE_OUTPUT_BYTES);
    expect(error.hint).toBe(details.stderr.trim());
    // Output that fits is not touched and not flagged; the hint falls back to a cut stdout.
    const small = commandFailure('git', ['log'], undefined, failed('', { stdout }));
    expect(small.hint).toBe((small.details as { stdout: string }).stdout.trim());
    expect(small.details).not.toHaveProperty('stderrTruncated');
  });

  it('starts the kept tail on a character boundary', () => {
    // 10000 three-byte characters: the cut at 16384 bytes from the end falls inside a character.
    const kept = lastOutput('€'.repeat(10_000));
    expect(kept.truncated).toBe(true);
    expect(kept.text).not.toContain('\uFFFD');
    expect(kept.text).toBe('€'.repeat(kept.text.length));
    expect(Buffer.byteLength(kept.text)).toBeLessThanOrEqual(MAX_FAILURE_OUTPUT_BYTES);
    expect(Buffer.byteLength(kept.text)).toBeGreaterThan(MAX_FAILURE_OUTPUT_BYTES - 3);
    expect(lastOutput('short')).toEqual({ text: 'short', truncated: false });
  });

  it('is what run and runLogged throw, and caps a command that prints a lot', async () => {
    const script = "process.stderr.write('e'.repeat(50000) + 'TAIL'); process.exit(3);";
    let thrown: any;
    try {
      run(process.execPath, ['-e', script]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { status: 3, stderrTruncated: true, timedOut: false } });
    expect(thrown.details.stderr.endsWith('TAIL')).toBe(true);
    expect(Buffer.byteLength(thrown.details.stderr)).toBe(MAX_FAILURE_OUTPUT_BYTES);
    const directory = await makeTempDir('betty-failure-');
    let logged: any;
    try {
      await runLogged(process.execPath, ['-e', script], { stdoutFile: path.join(directory, 'out.log'), stderrFile: path.join(directory, 'err.log') });
    } catch (error) {
      logged = error;
    }
    expect(logged).toMatchObject({ details: { status: 3, stderrTruncated: true } });
    // The log file keeps everything; only the error is bounded.
    expect((await fs.readFile(path.join(directory, 'err.log'), 'utf8')).length).toBe(50_004);
  });

  it.each([
    ['a refused SSH key', "git@host: Permission denied (publickey).\nfatal: Could not read from remote repository.", /^The remote refused access: /],
    ['a refused password', "remote: HTTP Basic: Access denied\nfatal: Authentication failed for 'https://host/r.git/'", /^The remote refused access: /],
    ['a refused URL', "fatal: unable to access 'https://host/r.git/': The requested URL returned error: 403", /^The remote refused access: /],
    ['an early EOF', 'error: RPC failed; curl 18 transfer closed\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output', /^The connection to the remote failed or dropped.*run the command again\. /],
    ['a broken pipe', 'fatal: the remote end hung up unexpectedly', /^The connection to the remote failed or dropped/],
    ['an unreachable host', "fatal: unable to access 'https://host/': Could not resolve host: host", /^The connection to the remote failed or dropped/],
    ['a lost remote', 'fatal: Could not read from remote repository.\n\nPlease make sure you have the repository.', /^The connection to the remote failed or dropped/],
    ['a missing ref that ends with a hang-up', "fatal: couldn't find remote ref main\nfatal: the remote end hung up unexpectedly", /^The remote has no ref named main: /],
    ['a missing ref', "fatal: couldn't find remote ref release/9.9", /^The remote has no ref named release\/9\.9: check the branch name \(start and add-repo take --base-ref <branch>\)\. fatal: couldn't find remote ref release\/9\.9$/]
  ])('puts a short sentence before what Git printed for %s, and keeps the raw output in details', (_label, stderr, lead) => {
    const error = commandFailure('git', ['fetch'], undefined, failed(stderr));
    expect(error.hint).toMatch(lead);
    expect(error.hint).toContain(stderr.trim());
    expect((error.details as { stderr: string }).stderr).toBe(stderr);
  });

  // Git ends every failure to read a remote with the same two lines, a dropped connection included.
  const TRAILER = '\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n';
  it.each([
    ['an unresolvable host', `ssh: Could not resolve hostname git.example.com: Name or service not known${TRAILER}`, /^The connection to the remote failed or dropped/],
    ['a refused connection', `ssh: connect to host 127.0.0.1 port 22: Connection refused${TRAILER}`, /^The connection to the remote failed or dropped/],
    ['a timed out connection', `ssh: connect to host git.example.com port 22: Connection timed out${TRAILER}`, /^The connection to the remote failed or dropped/],
    ['an operation that timed out', `ssh: connect to host git.example.com port 22: Operation timed out${TRAILER}`, /^The connection to the remote failed or dropped/],
    ['an unreachable network', `ssh: connect to host git.example.com port 22: Network is unreachable${TRAILER}`, /^The connection to the remote failed or dropped/],
    ['a closed connection', `Connection closed by 192.0.2.1 port 22${TRAILER}`, /^The connection to the remote failed or dropped/],
    ['a key the host does not accept', `git@host: Permission denied (publickey).${TRAILER}`, /^The remote refused access: /],
    ['a repository that is missing or unreadable', `ERROR: Repository not found.${TRAILER}`, /^The remote refused access: /]
  ])('tells %s from a refused access by what is above the trailer Git prints for both', (_label, stderr, lead) => {
    expect(commandFailure('git', ['fetch'], undefined, failed(stderr)).hint).toMatch(lead);
  });

  it('leaves other failures, other languages and other programs as they were, and a note replaces the sentence', () => {
    expect(commandFailure('git', ['x'], undefined, failed('fatal: not a git repository')).hint).toBe('fatal: not a git repository');
    expect(commandFailure('git', ['x'], undefined, failed("error: unable to create file a: Permission denied")).hint).toBe('error: unable to create file a: Permission denied');
    expect(commandFailure('node', ['x'], undefined, failed('fatal: early EOF')).hint).toBe('fatal: early EOF');
    expect(commandFailure('git', ['x'], undefined, failed('fatal: early EOF'), { note: 'Commit is not in the mirror.' }).hint).toBe('Commit is not in the mirror. fatal: early EOF');
    expect(commandFailure('git', ['x'], undefined, failed('boom'), { details: { alternate: { baseRef: 'master' } } }).details).toMatchObject({ alternate: { baseRef: 'master' }, command: 'git' });
  });
});
