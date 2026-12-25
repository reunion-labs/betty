import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { isolateGitConfig, isolateSessionEnvironment, isolateTemporaryDirectory, isolateUserConfig, makeTempDir, makeTempDirSync, removeTemporaries } from './index.js';
import { userConfigDir } from '../user-config.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.restoreAllMocks();
});

describe('isolateTemporaryDirectory', () => {
  it('resolves a TMPDIR behind a symlink to its real path and puts the variable back', () => {
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chora-realtmp-')));
    const link = `${real}-link`;
    fs.symlinkSync(real, link);
    try {
      vi.stubEnv('TMPDIR', link);
      expect(os.tmpdir()).toBe(link);
      const restore = isolateTemporaryDirectory();
      expect(process.env.TMPDIR).toBe(real);
      expect(os.tmpdir()).toBe(real);
      restore();
      expect(process.env.TMPDIR).toBe(link);
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(real, { recursive: true, force: true });
    }
  });

  it('sets the resolved default when TMPDIR is not set, and unsets it again', () => {
    vi.stubEnv('TMPDIR', undefined);
    delete process.env.TMPDIR;
    const restore = isolateTemporaryDirectory();
    expect(process.env.TMPDIR).toBe(fs.realpathSync(os.tmpdir()));
    restore();
    expect('TMPDIR' in process.env).toBe(false);
  });
});

describe('isolateGitConfig', () => {
  const gitOutput = (args: string[]) => spawnSync('git', args, { encoding: 'utf8', env: process.env }).stdout.trim();

  it('points GIT_CONFIG_GLOBAL at a temporary file with a fixture identity and main as the default branch, ignores the system file, and puts it all back', () => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', undefined);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', undefined);
    const restore = isolateGitConfig();
    const file = String(process.env.GIT_CONFIG_GLOBAL);
    expect(path.dirname(path.dirname(file))).toBe(fs.realpathSync(os.tmpdir()));
    expect(process.env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(gitOutput(['config', '--global', 'user.name'])).toBe('Chora Test');
    expect(gitOutput(['config', '--global', 'user.email'])).toBe('test@example.local');
    expect(gitOutput(['config', '--global', 'init.defaultBranch'])).toBe('main');
    restore();
    expect('GIT_CONFIG_GLOBAL' in process.env).toBe(false);
    expect('GIT_CONFIG_NOSYSTEM' in process.env).toBe(false);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });

  it('restores a GIT_CONFIG_NOSYSTEM the caller had set', () => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', undefined);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
    const restore = isolateGitConfig();
    expect(process.env.GIT_CONFIG_NOSYSTEM).toBe('1');
    restore();
    expect(process.env.GIT_CONFIG_NOSYSTEM).toBe('0');
  });

  it('leaves a GIT_CONFIG_GLOBAL the caller set, and everything else, untouched', () => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/home/ci/.gitconfig');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', undefined);
    const restore = isolateGitConfig();
    expect(process.env.GIT_CONFIG_GLOBAL).toBe('/home/ci/.gitconfig');
    expect('GIT_CONFIG_NOSYSTEM' in process.env).toBe(false);
    restore();
    expect(process.env.GIT_CONFIG_GLOBAL).toBe('/home/ci/.gitconfig');
  });

  it('gives a commit the fixture identity and starts a new repository on main', () => {
    // Whatever the caller set: CI runs the tests with a GIT_CONFIG_GLOBAL of its own (another identity), which the
    // shared setup keeps, so the case isolates from a clean slate itself (the setup-file case checks the wiring).
    for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) vi.stubEnv(name, undefined);
    const restore = isolateGitConfig();
    const directory = makeTempDirSync('chora-git-isolation-');
    const run = (args: string[]) => spawnSync('git', args, { cwd: directory, encoding: 'utf8', env: process.env });
    expect(run(['init']).status).toBe(0);
    expect(run(['symbolic-ref', '--short', 'HEAD']).stdout.trim()).toBe('main');
    expect(run(['commit', '--allow-empty', '-m', 'one']).status).toBe(0);
    expect(run(['log', '-1', '--format=%an <%ae> | %cn <%ce>']).stdout.trim()).toBe('Chora Test <test@example.local> | Chora Test <test@example.local>');
    restore();
  });

  it('lets a commit take the identity of a GIT_CONFIG_GLOBAL the caller set, as on CI', () => {
    const own = path.join(makeTempDirSync('chora-git-caller-'), 'gitconfig');
    fs.writeFileSync(own, '[user]\n\tname = CI Fixture\n\temail = ci@example.invalid\n[init]\n\tdefaultBranch = main\n');
    for (const name of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) vi.stubEnv(name, undefined);
    vi.stubEnv('GIT_CONFIG_GLOBAL', own);
    const restore = isolateGitConfig();
    const directory = makeTempDirSync('chora-git-isolation-');
    const run = (args: string[]) => spawnSync('git', args, { cwd: directory, encoding: 'utf8', env: process.env });
    expect(run(['init']).status).toBe(0);
    expect(run(['commit', '--allow-empty', '-m', 'one']).status).toBe(0);
    expect(run(['log', '-1', '--format=%an <%ae>']).stdout.trim()).toBe('CI Fixture <ci@example.invalid>');
    restore();
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(own);
  });
});

describe('makeTempDir, makeTempDirSync and removeTemporaries', () => {
  const unwritable = process.getuid?.() === 0 ? it.skip : it;

  it('hands out empty directories under the temporary directory and removes them all, in either form', async () => {
    const asynchronous = await makeTempDir('chora-helper-a-');
    const synchronous = makeTempDirSync('chora-helper-s-');
    const defaults = [await makeTempDir(), makeTempDirSync()];
    for (const directory of [asynchronous, synchronous, ...defaults]) {
      expect(path.dirname(directory)).toBe(os.tmpdir());
      expect(fs.readdirSync(directory)).toEqual([]);
    }
    expect(path.basename(asynchronous)).toMatch(/^chora-helper-a-/);
    expect(path.basename(synchronous)).toMatch(/^chora-helper-s-/);
    expect(defaults.map((directory) => path.basename(directory))).toEqual([expect.stringMatching(/^chora-test-/), expect.stringMatching(/^chora-test-/)]);
    fs.writeFileSync(path.join(synchronous, 'file'), 'x');
    await removeTemporaries();
    for (const directory of [asynchronous, synchronous, ...defaults]) expect(fs.existsSync(directory)).toBe(false);
    await removeTemporaries();
  });

  unwritable('removes a tree a test took the permissions away from', async () => {
    const directory = await makeTempDir('chora-helper-locked-');
    fs.mkdirSync(path.join(directory, 'locked', 'inner'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'locked', 'inner', 'file'), 'x');
    fs.symlinkSync('locked', path.join(directory, 'link'));
    fs.chmodSync(path.join(directory, 'locked'), 0o000);
    await removeTemporaries();
    expect(fs.existsSync(directory)).toBe(false);
  });

  it('retries a directory after making its tree writable, also when it is a missing one or holds a link', async () => {
    const directory = await makeTempDir('chora-helper-retry-');
    fs.mkdirSync(path.join(directory, 'inner'));
    fs.symlinkSync('inner', path.join(directory, 'link'));
    const gone = await makeTempDir('chora-helper-gone-');
    fs.rmSync(gone, { recursive: true });
    // The first attempt at each directory fails, the second one is real.
    const original = fs.promises.rm.bind(fs.promises);
    const rm = vi.spyOn(fs.promises, 'rm');
    let calls = 0;
    rm.mockImplementation((...args: Parameters<typeof original>) => (calls++ % 2 === 0 ? Promise.reject(new Error('first attempt fails')) : original(...args)));
    await removeTemporaries();
    expect(fs.existsSync(directory)).toBe(false);
    rm.mockRestore();
  });

  it('leaves a directory it cannot remove, without failing the file', async () => {
    const directory = await makeTempDir('chora-helper-stuck-');
    const rm = vi.spyOn(fs.promises, 'rm').mockRejectedValue(new Error('busy'));
    await expect(removeTemporaries()).resolves.toBeUndefined();
    rm.mockRestore();
    expect(fs.existsSync(directory)).toBe(true);
    fs.rmSync(directory, { recursive: true });
  });
});

describe('isolateUserConfig', () => {
  it('points the user config directory at one empty temporary directory, lets variables a test sets win, and restores everything', () => {
    vi.stubEnv('XDG_CONFIG_HOME', '/real/xdg');
    delete process.env.APPDATA;
    delete process.env.CHORA_CONFIG_HOME;
    const restore = isolateUserConfig();
    const directory = userConfigDir();
    expect([process.env.XDG_CONFIG_HOME, process.env.APPDATA]).toEqual([directory, directory]);
    expect(Reflect.get(process.env, 'CHORA_CONFIG_HOME')).toBe(directory);
    expect(fs.readdirSync(directory)).toEqual([]);
    // A test that sets the variable itself is not overridden by the isolation.
    vi.stubEnv('CHORA_CONFIG_HOME', '/own/primary');
    expect(userConfigDir()).toBe('/own/primary');
    vi.unstubAllEnvs();
    restore();
    expect(process.env.XDG_CONFIG_HOME).toBe('/real/xdg');
    expect('APPDATA' in process.env).toBe(false);
    expect('CHORA_CONFIG_HOME' in process.env).toBe(false);
    expect(fs.existsSync(directory)).toBe(false);
  });

  it('also sets the config home of every extra prefix, for a package that runs with an identity of another name', () => {
    delete process.env.OLD_TOOL_CONFIG_HOME;
    const restore = isolateUserConfig(['OLD_TOOL_']);
    const directory = process.env.XDG_CONFIG_HOME as string;
    expect([process.env.CHORA_CONFIG_HOME, process.env.OLD_TOOL_CONFIG_HOME]).toEqual([directory, directory]);
    restore();
    expect('OLD_TOOL_CONFIG_HOME' in process.env).toBe(false);
  });

  it('is what the setup file for test runs does, undone in the afterAll of the test file', async () => {
    const hooks: (() => Promise<void>)[] = [];
    vi.doMock('vitest', () => ({ afterAll: (hook: () => Promise<void>) => { hooks.push(hook); } }));
    vi.stubEnv('XDG_CONFIG_HOME', '/real/xdg');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.invalid:1');
    vi.stubEnv('CHORA_ROOT', '/real/root');
    vi.stubEnv('CHORA_CONFIG_HOME', '/real/config-home');
    vi.stubEnv('SSH_CONNECTION', '1.2.3.4 1 5.6.7.8 22');
    // A caller without a Git configuration of its own (a developer machine; CI sets one, which the setup keeps).
    vi.stubEnv('GIT_CONFIG_GLOBAL', undefined);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', undefined);
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chora-realtmp-')));
    const link = `${real}-link`;
    fs.symlinkSync(real, link);
    vi.stubEnv('TMPDIR', link);
    await import('./isolate-user-config.js');
    vi.doUnmock('vitest');
    // The module instance the freshly run setup file uses, so the directory below is in the registry its hook empties.
    const testing = await import('./index.js');
    const directory = process.env.XDG_CONFIG_HOME as string;
    expect(directory).not.toBe('/real/xdg');
    expect(fs.existsSync(directory)).toBe(true);
    // The config directory is created under the resolved temporary directory, not under the link.
    expect([process.env.TMPDIR, path.dirname(directory)]).toEqual([real, real]);
    // The session variables are gone first, so the config-home variable the isolation sets is the only one left.
    expect([process.env.HTTPS_PROXY, process.env.CHORA_ROOT, process.env.SSH_CONNECTION, process.env.NO_PROXY]).toEqual([undefined, undefined, undefined, '*']);
    expect(process.env.CHORA_CONFIG_HOME).toBe(directory);
    // The global Git configuration is a fixture file of its own, also under the resolved temporary directory.
    const gitConfig = String(process.env.GIT_CONFIG_GLOBAL);
    expect(path.basename(path.dirname(gitConfig))).toMatch(/^chora-git-config-/);
    expect(path.dirname(path.dirname(gitConfig))).toBe(real);
    expect(fs.readFileSync(gitConfig, 'utf8')).toContain('name = Chora Test');
    expect(process.env.GIT_CONFIG_NOSYSTEM).toBe('1');
    // A directory a test makes during the file, with something in it.
    const made = testing.makeTempDirSync('chora-setup-made-');
    fs.writeFileSync(path.join(made, 'file'), 'x');
    expect(path.dirname(made)).toBe(real);
    expect(hooks).toHaveLength(1);
    await hooks[0]();
    expect(process.env.XDG_CONFIG_HOME).toBe('/real/xdg');
    expect(process.env.CHORA_CONFIG_HOME).toBe('/real/config-home');
    expect([process.env.HTTPS_PROXY, process.env.CHORA_ROOT, process.env.SSH_CONNECTION]).toEqual(['http://proxy.invalid:1', '/real/root', '1.2.3.4 1 5.6.7.8 22']);
    expect(fs.existsSync(directory)).toBe(false);
    expect(['GIT_CONFIG_GLOBAL' in process.env, 'GIT_CONFIG_NOSYSTEM' in process.env]).toEqual([false, false]);
    expect(fs.existsSync(path.dirname(gitConfig))).toBe(false);
    expect(fs.existsSync(made)).toBe(false);
    expect(process.env.TMPDIR).toBe(link);
    fs.rmSync(link, { force: true });
    fs.rmSync(real, { recursive: true, force: true });
  });
});

describe('the setup file with extra prefixes', () => {
  it('clears and isolates the variables of the prefixes ISOLATE_EXTRA_ENV_PREFIXES lists, and puts them back', async () => {
    const hooks: (() => void)[] = [];
    vi.doMock('vitest', () => ({ afterAll: (hook: () => void) => { hooks.push(hook); } }));
    vi.stubEnv('ISOLATE_EXTRA_ENV_PREFIXES', 'OLD_TOOL_,');
    vi.stubEnv('OLD_TOOL_ROOT', '/other/root');
    vi.stubEnv('OLD_TOOL_CONFIG_HOME', '/other/config');
    await import('./isolate-user-config.js');
    vi.doUnmock('vitest');
    expect(process.env.OLD_TOOL_ROOT).toBeUndefined();
    expect(process.env.OLD_TOOL_CONFIG_HOME).toBe(process.env.XDG_CONFIG_HOME);
    await hooks[0]();
    expect([process.env.OLD_TOOL_ROOT, process.env.OLD_TOOL_CONFIG_HOME]).toEqual(['/other/root', '/other/config']);
  });
});

describe('isolateSessionEnvironment', () => {
  // CI and release workers provide the fixture identity through these.
  const kept = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];
  const stripped = [
    'NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy',
    'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_12', 'GIT_CONFIG_VALUE_12',
    'CHORA_ROOT', 'CHORA_CONFIG_HOME', 'CHORA_AUTO_UPDATE', 'CHORA_SKIP_AUTO_SKILL_INSTALL',
    'SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'ORCA_X', 'ORCA_WORKSPACE_ID', 'CMUX_CLI_COMMAND', 'NPM_CONFIG_REGISTRY'
  ];

  it('removes proxy, injected Git config and the variables of every product prefix, keeps the Git identity, and restores them', () => {
    for (const name of stripped) vi.stubEnv(name, `polluted-${name}`);
    for (const name of kept) vi.stubEnv(name, `kept-${name}`);
    vi.stubEnv('no_proxy', 'example.com');
    delete process.env.NO_PROXY;
    // Names that look similar but are not session variables stay.
    vi.stubEnv('CHORAL_UNRELATED', 'stays');
    vi.stubEnv('OLD_TOOL_ROOT', 'stays');
    vi.stubEnv('GIT_CONFIG_KEYS', 'stays');
    vi.stubEnv('SSH_AUTH_SOCK', 'stays');
    vi.stubEnv('ORCAS', 'stays');
    vi.stubEnv('npm_config_registry', 'stays');
    const restore = isolateSessionEnvironment();
    for (const name of stripped) expect(process.env[name], name).toBeUndefined();
    expect(Object.keys(process.env).filter((name) => /^GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/.test(name))).toEqual([]);
    expect(Object.keys(process.env).filter((name) => /^CHORA_/.test(name))).toEqual([]);
    // The default identity has no other name: a variable of some other product's prefix stays.
    expect(process.env.OLD_TOOL_ROOT).toBe('stays');
    expect([process.env.NO_PROXY, process.env.no_proxy]).toEqual(['*', '*']);
    for (const name of kept) expect(process.env[name], name).toBe(`kept-${name}`);
    expect([process.env.CHORAL_UNRELATED, process.env.GIT_CONFIG_KEYS, process.env.SSH_AUTH_SOCK, process.env.ORCAS, process.env.npm_config_registry]).toEqual(['stays', 'stays', 'stays', 'stays', 'stays']);

    restore();
    expect(process.env.OLD_TOOL_ROOT).toBe('stays');
    for (const name of stripped) expect(process.env[name], name).toBe(`polluted-${name}`);
    expect(process.env.no_proxy).toBe('example.com');
    expect('NO_PROXY' in process.env).toBe(false);
    for (const name of kept) expect(process.env[name], name).toBe(`kept-${name}`);
  });
});

describe('isolateSessionEnvironment with extra prefixes', () => {
  it('also removes and restores the variables of the extra environment prefixes', () => {
    vi.stubEnv('OLD_TOOL_ROOT', '/other/root');
    vi.stubEnv('OLD_TOOL_CONFIG_HOME', '/other/config');
    vi.stubEnv('OLD_TOOLBOX', 'stays');
    const restore = isolateSessionEnvironment(['OLD_TOOL_']);
    expect(Object.keys(process.env).filter((name) => name.startsWith('OLD_TOOL_'))).toEqual([]);
    expect(process.env.OLD_TOOLBOX).toBe('stays');
    restore();
    expect([process.env.OLD_TOOL_ROOT, process.env.OLD_TOOL_CONFIG_HOME]).toEqual(['/other/root', '/other/config']);
  });
});
