// The npm global installation that the tests of the updater work on: a real directory layout in a temporary prefix and
// HOME, version 2.3.0 with its registered Skills, and a runner that answers for npm.
import fs from 'node:fs';
import path from 'node:path';
import { expect, vi } from 'vitest';
import type * as shell from '../shell.js';
import { makeTempDirSync } from '../testing/index.js';
import type { UpdateState } from '../update.js';
import {
  atomicJson, bundledRuntimeDigest, digestTree, initializeUpdateInstallation, readJson, registerManagedSkill,
  runtimeDigest, updatePackage, updatePaths, type Installation
} from '../update-store.js';

export const registry = 'https://registry.example.test';
export function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
export function payload(root: string, version: string): void {
  write(path.join(root, 'package.json'), JSON.stringify({ name: updatePackage(), version, type: 'module', engines: { node: '>=20' }, bin: { 'betty': 'dist/launcher.js' } }));
  write(path.join(root, 'dist/launcher.js'), '// launcher\n');
  write(path.join(root, 'dist/index.js'), `console.log(${JSON.stringify(version)});\n`);
  write(path.join(root, 'skills/betty/SKILL.md'), `---\nname: betty\nversion: "${version}"\n---\n`);
  write(path.join(root, 'skills/betty/references/detail.md'), `resource ${version}\n`);
}
export function fixture(skills = true) {
  const temporary = fs.realpathSync(makeTempDirSync('agent-updater-'));
  const prefix = path.join(temporary, 'prefix');
  const root = path.join(prefix, 'lib/node_modules/@reunion-labs/betty');
  const home = path.join(temporary, 'home');
  fs.mkdirSync(home);
  payload(root, '2.3.0');
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  fs.symlinkSync(path.join(root, 'dist/launcher.js'), path.join(prefix, 'bin/betty'));
  vi.stubEnv('npm_package_resolved', `${registry}/betty-2.3.0.tgz`);
  vi.stubEnv('npm_package_integrity', 'sha512-fixture');
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
  initializeUpdateInstallation(root, !skills, home);
  if (skills) {
    for (const parent of ['.agents/skills', '.claude/skills']) {
      const target = path.join(home, parent, 'betty');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(path.join(root, 'skills/betty'), target, { recursive: true });
    }
    registerManagedSkill('betty', root, home);
  }
  return { temporary, prefix, root, home, paths: updatePaths(root) };
}
export type Fixture = ReturnType<typeof fixture>;
export interface FakeRegistry {
  versions?: string[];
  metadata?: Record<string, unknown>;
  /** The `deprecated` field of `npm view <package>@<version>`, by version. */
  deprecated?: Record<string, string | boolean>;
  prefix?: string;
  installedVersion?: string;
  executionVersion?: string;
  install?: (root: string) => void;
  before?: (args: string[]) => Promise<void> | void;
}
export function fakeRunner(f: Fixture, options: FakeRegistry = {}) {
  return vi.fn<typeof shell.runBounded>(async (_command, args, commandOptions) => {
    expect(commandOptions.cwd).toBe(f.prefix);
    expect(commandOptions.timeoutMs).toBeGreaterThan(0);
    expect(commandOptions.env).toMatchObject({ BETTY_UPDATE_CHILD: '1', BETTY_AUTO_UPDATE: '0', BETTY_SKIP_AUTO_SKILL_INSTALL: '1', BETTY_UPDATE_ROOT: f.root });
    await options.before?.(args);
    let stdout = '';
    if (args[1] === '--version') stdout = options.executionVersion || readJson<{ version: string }>(path.join(path.dirname(args[0]), '../package.json'))!.version;
    else if (args[1] === 'prefix') stdout = commandOptions.env?.npm_config_prefix || options.prefix || f.prefix;
    else if (args[1] === 'config') stdout = registry;
    else if (args[1] === 'view' && args[3] === 'versions') stdout = JSON.stringify(options.versions || ['2.3.0', '2.4.0', '2.5.0-beta.1', '3.0.0']);
    else if (args[1] === 'view') {
      const version = args[2].split('@').pop()!;
      stdout = JSON.stringify({ name: updatePackage(), version, deprecated: options.deprecated?.[version], engines: { node: '>=20' }, dist: { tarball: `${registry}/betty-${version}.tgz`, integrity: 'sha512-fixture-next' }, ...options.metadata });
    }
    else if (args[1] === 'install') {
      const stage = args[args.indexOf('--prefix') + 1];
      const root = path.join(stage, 'node_modules/@reunion-labs/betty'), requested = args[args.length - 1].split('@').pop()!;
      payload(root, options.installedVersion || requested);
      atomicJson(path.join(stage, 'package-lock.json'), { packages: { 'node_modules/@reunion-labs/betty': { version: requested, resolved: `${registry}/betty-${requested}.tgz`, integrity: 'sha512-fixture-next' } } });
      options.install?.(root);
    } else throw new Error(`Unexpected fixture subprocess: ${args.join(' ')}`);
    return { stdout, stderr: '', status: 0 };
  });
}
export function options(f: Fixture) { return { root: f.root, home: f.home }; }
export function state(f: Fixture) { return readJson<UpdateState>(f.paths.state)!; }
export function recoveryJournal(f: Fixture, next: string): UpdateState {
  const receipt = readJson<Installation>(f.paths.receipt)!;
  return {
    phase: 'ready', checkedAt: 1, targetVersion: '2.4.0', previousRoot: f.root, nextRoot: next, failures: 3, retryAfter: 500,
    previousSkills: receipt.skills,
    nextSkills: receipt.skills.map((skill) => ({ ...skill, digest: digestTree(path.join(next, 'skills', skill.name)) })),
    runtimeDigest: runtimeDigest(next), bundledRuntimeDigest: { nextRoot: next, digest: bundledRuntimeDigest(next) }
  };
}
