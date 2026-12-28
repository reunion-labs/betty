import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDistribution, setDistribution } from './distribution.js';
import type { ProductIdentity } from './identity.js';
import * as shell from './shell.js';
import { executeUpdate, scheduleUpdate, shouldScheduleUpdate, updateStatus } from './update.js';
import { atomicJson, discoverInstallation, initializeUpdateInstallation, readJson, updatePaths, updateRoot, updateSkills, verifyManagedSkills } from './update-store.js';
import { jsonSchemaDirectory, makeTempDirSync } from './testing/index.js';

// A scoped package under another scope than the default identity's, with the old name still read.
const SCOPED: ProductIdentity = { name: 'betty', displayName: 'Betty', packageName: '@example/betty', legacyNames: ['old-tool'] };
const registry = 'https://registry.example.test';
const temporaries: string[] = [];

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function payload(root: string, version: string): void {
  write(path.join(root, 'package.json'), JSON.stringify({ name: '@example/betty', version, type: 'module', engines: { node: '>=20' }, bin: { 'betty': 'dist/launcher.js' } }));
  write(path.join(root, 'dist/launcher.js'), '// launcher\n');
  write(path.join(root, 'dist/index.js'), `console.log(${JSON.stringify(version)});\n`);
}
function fixture() {
  const temporary = fs.realpathSync(makeTempDirSync('identity-updater-'));
  temporaries.push(temporary);
  const prefix = path.join(temporary, 'prefix');
  const root = path.join(prefix, 'lib/node_modules/@example/betty');
  const home = path.join(temporary, 'home');
  fs.mkdirSync(home);
  payload(root, '2.3.0');
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  fs.symlinkSync(path.join(root, 'dist/launcher.js'), path.join(prefix, 'bin/betty'));
  vi.stubEnv('npm_package_resolved', `${registry}/betty-2.3.0.tgz`);
  vi.stubEnv('npm_package_integrity', 'sha512-fixture');
  initializeUpdateInstallation(root, true, home);
  return { temporary, prefix, root, home, paths: updatePaths(root) };
}
type Fixture = ReturnType<typeof fixture>;

function fakeRunner(f: Fixture, calls: string[][], scopeRegistry?: string) {
  return vi.fn<typeof shell.runBounded>(async (_command, args, commandOptions) => {
    calls.push(args.slice(1));
    expect(commandOptions.env).toMatchObject({
      BETTY_UPDATE_CHILD: '1', BETTY_AUTO_UPDATE: '0', OLD_TOOL_AUTO_UPDATE: '0',
      BETTY_SKIP_AUTO_SKILL_INSTALL: '1', OLD_TOOL_SKIP_AUTO_SKILL_INSTALL: '1', BETTY_UPDATE_ROOT: f.root
    });
    // Variables that name this installation are never written under the legacy prefix.
    expect(commandOptions.env).not.toHaveProperty('OLD_TOOL_UPDATE_ROOT');
    expect(commandOptions.env).not.toHaveProperty('OLD_TOOL_UPDATE_CHILD');
    let stdout = '';
    if (args[1] === '--version') stdout = '2.4.0';
    else if (args[1] === 'prefix') stdout = f.prefix;
    else if (args[1] === 'config') stdout = args[3] === '@example:registry' ? (scopeRegistry ?? registry) : registry;
    else if (args[1] === 'view' && args[3] === 'versions') stdout = JSON.stringify(['2.3.0', '2.4.0']);
    else if (args[1] === 'view') stdout = JSON.stringify({ name: '@example/betty', version: '2.4.0', engines: { node: '>=20' }, dist: { tarball: `${registry}/betty-2.4.0.tgz`, integrity: 'sha512-next' } });
    else if (args[1] === 'install') {
      const stage = args[args.indexOf('--prefix') + 1];
      payload(path.join(stage, 'node_modules/@example/betty'), '2.4.0');
      atomicJson(path.join(stage, 'package-lock.json'), { packages: { 'node_modules/@example/betty': { version: '2.4.0', resolved: `${registry}/betty-2.4.0.tgz`, integrity: 'sha512-next' } } });
    } else throw new Error(`Unexpected fixture subprocess: ${args.join(' ')}`);
    return { stdout, stderr: '', status: 0 };
  });
}

beforeEach(() => setDistribution({ identity: SCOPED }));
afterEach(() => {
  resetDistribution();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const temporary of temporaries.splice(0)) fs.rmSync(temporary, { recursive: true, force: true });
});

describe('self-update with a scoped package name', () => {
  it('discovers the installation by the package name, bin name and install path of the identity', () => {
    const f = fixture();
    expect(discoverInstallation(f.root, f.home)).toMatchObject({ supported: true, reason: 'npm-global' });
    expect(updateStatus({ root: f.root, home: f.home })).toMatchObject({ supported: true, phase: 'idle', bootstrapVersion: '2.3.0' });
    // The unscoped location of the same name is not this product.
    const unscoped = path.join(f.prefix, 'lib/node_modules/betty');
    fs.mkdirSync(path.dirname(unscoped), { recursive: true });
    fs.symlinkSync(f.root, unscoped);
    expect(discoverInstallation(unscoped, f.home).reason).toBe('not-npm-global');
    fs.rmSync(path.join(f.prefix, 'bin/betty'));
    expect(discoverInstallation(f.root, f.home).reason).toBe('entry-path-mismatch');
  });

  it('asks npm for the registry of the scope, stages under the package name and reads the lock key and bin back', async () => {
    const f = fixture();
    const calls: string[][] = [];
    const result = await executeUpdate({ root: f.root, home: f.home, runner: fakeRunner(f, calls) });
    expect(result).toMatchObject({ phase: 'updated', activeVersion: '2.4.0' });
    expect(calls.filter((args) => args[0] === 'config')).toEqual([['config', 'get', '@example:registry']]);
    expect(calls.some((args) => args[0] === 'view' && args[1] === '@example/betty')).toBe(true);
    const install = calls.find((args) => args[0] === 'install') as string[];
    expect(install[install.length - 1]).toBe('@example/betty@2.4.0');
    const state = readJson<{ nextRoot: string }>(f.paths.state)!;
    expect(state.nextRoot.endsWith(path.join('node_modules', '@example', 'betty'))).toBe(true);
    expect(fs.realpathSync(f.paths.current)).toBe(state.nextRoot);
  });

  it.each(['undefined', 'null'])('falls back to the default registry when the scope has none (%s)', async (scopeRegistry) => {
    const f = fixture();
    const calls: string[][] = [];
    const result = await executeUpdate({ root: f.root, home: f.home, runner: fakeRunner(f, calls, scopeRegistry), check: true });
    expect(result.phase).toBe('available');
    expect(calls.filter((args) => args[0] === 'config')).toEqual([['config', 'get', '@example:registry'], ['config', 'get', 'registry']]);
  });

  it('rejects a scope registry that differs from the installed package source', async () => {
    const f = fixture();
    const result = await executeUpdate({ root: f.root, home: f.home, runner: fakeRunner(f, [], 'https://other.example') });
    expect(result.phase).toBe('failed');
    expect(readJson<{ error: string }>(f.paths.state)!.error).toContain('registry differs');
  });

  it('accepts the alternate npm package-lock key of a scoped package after exact provenance verification', async () => {
    const f = fixture();
    const runner = fakeRunner(f, []);
    const wrapped = vi.fn<typeof shell.runBounded>(async (command, args, options) => {
      const result = await runner(command, args, options);
      if (args[1] === 'install') {
        const file = path.join(args[args.indexOf('--prefix') + 1], 'package-lock.json');
        const lock = readJson<{ packages: Record<string, unknown> }>(file)!;
        atomicJson(file, { packages: { '@example/betty': lock.packages['node_modules/@example/betty'] } });
      }
      return result;
    });
    expect((await executeUpdate({ root: f.root, home: f.home, runner: wrapped })).phase).toBe('updated');
  });

  it('rejects a staged package whose bin readback names another executable', async () => {
    const f = fixture();
    const runner = fakeRunner(f, []);
    const wrapped = vi.fn<typeof shell.runBounded>(async (command, args, options) => {
      const result = await runner(command, args, options);
      if (args[1] === 'install') {
        const stage = args[args.indexOf('--prefix') + 1];
        const manifest = path.join(stage, 'node_modules/@example/betty/package.json');
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        pkg.bin = { 'old-tool': 'dist/launcher.js' };
        fs.writeFileSync(manifest, JSON.stringify(pkg));
      }
      return result;
    });
    const result = await executeUpdate({ root: f.root, home: f.home, runner: wrapped });
    expect(result).toMatchObject({ phase: 'failed' });
    expect(readJson<{ error: string }>(f.paths.state)!.error).toContain('bin readback mismatch');
  });

  it('names the product in its Skill messages and managed Skill list', () => {
    expect(updateSkills()).toEqual(['betty']);
    const f = fixture();
    expect(() => verifyManagedSkills({ ...readJson(f.paths.receipt)!, cliOnly: false, skills: [] }, f.root)).toThrow('run betty skill install.');
    expect(updateRoot()).toBe(path.resolve(__dirname, '..'));
  });
});

describe('the published JSON schemas', () => {
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8'));

  it('accept the update result of a product with another name', () => {
    setDistribution({ identity: { name: 'renamed', displayName: 'Renamed', packageName: 'renamed', legacyNames: [] } });
    expect(updateSkills()).toEqual(['renamed']);
    const validate = new Ajv2020({ allErrors: true }).compile(read('update-result.schema.json'));
    const example = read('update-result.example.json');
    const withSkill = (name: string) => {
      const skills = [{ name, target: `/home/user/.claude/skills/${name}`, digest: 'a'.repeat(64) }];
      return { ...example, data: { ...example.data, installation: { ...example.data.installation, skills } } };
    };
    expect(['betty', 'renamed', ''].map((name) => validate(withSkill(name)))).toEqual([true, true, false]);
  });

  // The name is only mentioned in prose. Anywhere else it would refuse the output of a product with another name.
  it('fix the product name nowhere', () => {
    const fixed: string[] = [];
    const look = (value: unknown, at: string): void => {
      if (typeof value === 'string' && /betty/i.test(value)) fixed.push(`${at}: ${value}`);
      if (typeof value !== 'object' || value === null) return;
      for (const [key, inner] of Object.entries(value)) {
        if (/betty/i.test(key)) fixed.push(`${at}/${key}`);
        if (!(['title', 'description', '$comment'].includes(key) && typeof inner === 'string')) look(inner, `${at}/${key}`);
      }
    };
    const files = fs.readdirSync(jsonSchemaDirectory()).filter((file) => file.endsWith('.schema.json'));
    expect(files.length).toBeGreaterThan(40);
    for (const file of files) look(read(file), file);
    expect(fixed).toEqual([]);
  });
});

describe('update scheduling controls with a legacy prefix', () => {
  it('honours the legacy and the primary variables that switch updates off', () => {
    for (const name of ['AUTO_UPDATE', 'READ_ONLY']) {
      const value = name === 'AUTO_UPDATE' ? '0' : '1';
      expect(shouldScheduleUpdate(['status'], {})).toBe(true);
      expect(shouldScheduleUpdate(['status'], { [`OLD_TOOL_${name}`]: value })).toBe(false);
      expect(shouldScheduleUpdate(['status'], { [`BETTY_${name}`]: value })).toBe(false);
    }
  });

  it('honours only the primary prefix for the variables that identify this installation', () => {
    expect(shouldScheduleUpdate(['status'], { BETTY_UPDATE_CHILD: '1' })).toBe(false);
    // Set by another product on the same machine: not ours.
    expect(shouldScheduleUpdate(['status'], { OLD_TOOL_UPDATE_CHILD: '1' })).toBe(true);
    vi.stubEnv('BETTY_UPDATE_ROOT', '');
    vi.stubEnv('OLD_TOOL_UPDATE_ROOT', '/elsewhere/old-tool');
    expect(updateRoot()).toBe(path.resolve(__dirname, '..'));
    vi.stubEnv('BETTY_UPDATE_ROOT', '/here/betty');
    expect(updateRoot()).toBe('/here/betty');
  });

  it('spawns the background worker with the update root under the primary prefix only', () => {
    const f = fixture();
    vi.spyOn(os, 'homedir').mockReturnValue(f.home);
    const spawn = vi.spyOn(shell, 'spawnDetached').mockImplementation(() => undefined);
    scheduleUpdate(['status'], f.root);
    expect(spawn).toHaveBeenCalledWith(process.execPath, [path.join(f.root, 'dist', 'worker.js'), 'update'], {
      cwd: f.home,
      env: { BETTY_UPDATE_ROOT: f.root, BETTY_UPDATE_CHILD: '1' }
    });
  });

  it('fails the CLI-only readback of an installed package for another name', () => {
    const f = fixture();
    write(path.join(f.root, 'package.json'), JSON.stringify({ name: '@acme/old-tool', version: '2.3.0' }));
    expect(() => initializeUpdateInstallation(f.root, true, f.home)).toThrow('Unexpected installed package identity.');
  });
});
