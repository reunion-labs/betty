import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import YAML from 'yaml';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { rootPaths } from './paths.js';
import { pluginsConfigPath } from './plugins.js';
import { runBounded, type RunResult } from './shell.js';
import { externalTimeout } from './testing/external-timeout.js';
import { digestTree, readJson, updatePaths, type Installation } from './update-store.js';
import type { UpdateState } from './update.js';
import { makeTempDirSync } from './testing/index.js';

/*
 * A plugin written for core 0.2.0: it only imports `z` from `@reunion-labs/betty/plugin`, the way the real
 * contract requires. Placed inside the npm-installed bootstrap directory, Node's self-reference resolves that
 * specifier to the bootstrap's own `dist/plugin-api.js`, whichever version is currently active, so this plugin
 * keeps seeing the bootstrap's zod (patched to zod 3 below) across a background update that only switches
 * `.updates/current`.
 */
const zod3PluginSource = `import { z } from '@reunion-labs/betty/plugin';
const registrySchema = z.object({ type: z.literal('zodplugin'), profile: z.string().min(1) }).strict();
const runtimeSchema = z.object({ profile: z.string().min(1) }).strict();
const noop = () => undefined;
export default {
  apiVersion: 1,
  name: 'zod3-plugin',
  version: '1.0.0',
  checkoutProviders: [{
    type: 'zodplugin',
    runtimeKey: 'zodplugin',
    usesMirror: false,
    agentsRule: 'A zod 3 plugin checkout, for the update-integration fixture only.',
    registrySchema,
    runtimeSchema,
    normalize: (value) => value,
    merge: noop,
    equals: (a, b) => a.profile === b.profile,
    buildRuntime: (value) => ({ profile: value.profile }),
    readPlan: (runtime) => ({ type: 'zodplugin', profile: runtime.profile }),
    resolveSource: () => { throw new Error('not exercised by this fixture'); },
    checkSource: noop,
    preflight: noop,
    provision: () => { throw new Error('not exercised by this fixture'); },
    isHealthy: () => true,
    doctorChecks: () => [],
    contextLines: () => [],
    hookDirectories: async () => [],
    cli: {
      options: [{ flags: '--zodplugin-profile <value>', description: 'profile' }],
      fromOptions: (options) => ({ type: 'zodplugin', profile: options.zodpluginProfile })
    }
  }]
};
`;

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npm = fs.realpathSync(path.join(path.dirname(process.execPath), 'npm'));
// These groups pack and install the real package, which took 10-24s per case on
// a slow release worker and 40s once on CI; the default 30s is too tight. Every budget below that waits for a real
// npm or Node process goes through `externalTimeout`, so `TEST_EXTERNAL_TIMEOUT_SCALE` stretches all of them together.
const realPackageTestTimeoutMs = externalTimeout(90_000);
const fixtures: Array<{ close: () => Promise<void> }> = [];

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

async function until<T>(read: () => T | undefined | false, message: string, timeout = externalTimeout(12000)): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

/* A small observable business CLI replaces unrelated workspace commands. The
 * launcher, update worker, updater, store, shell runner, npm and postinstall are
 * the actual production implementations; all network traffic stays on loopback. */
const businessCli = `import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { executeUpdate, scheduleUpdate, configureUpdates } from './update.js';
const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version;
export async function runCli(argv = process.argv) {
  const args = argv.slice(2);
  if (args[0] === 'update') {
    const result = args[1] === 'disable' ? configureUpdates(false) : await executeUpdate({ check: args[1] === 'check', dryRun: args.includes('--dry-run'), recover: args[1] === 'recover' });
    console.log(JSON.stringify(result));
    return;
  }
  if (args[0] === 'hold') {
    fs.writeFileSync(process.env.FIXTURE_STARTED, String(process.pid));
    while (!fs.existsSync(process.env.FIXTURE_RELEASE)) await new Promise(resolve => setTimeout(resolve, 20));
    const { resource } = await import('./late-resource.js');
    console.log(JSON.stringify({ version, resource, root: fileURLToPath(new URL('..', import.meta.url)) }));
    return;
  }
  if (args.includes('--version')) console.log(version);
  else { console.log(JSON.stringify({ version })); process.exitCode = args.includes('--fail') ? 7 : 0; }
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Exercise recursive scheduling attempts from the updater's executable probe.
  scheduleUpdate(process.argv.slice(2));
  await runCli();
}
`;

const skillInstaller = `import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export async function installSkill(name = 'betty') {
  const bundled = fileURLToPath(new URL('../skills/' + name, import.meta.url));
  for (const target of [path.join(os.homedir(), '.agents/skills', name), path.join(process.env.CLAUDE_CONFIG_DIR, 'skills', name)]) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(bundled, target, { recursive: true });
  }
  fs.appendFileSync(process.env.FIXTURE_SKILL_INSTALLS, name + '\\n');
  return { skill: name };
}
`;

// What takes `update rollback`, and all that serves it, out of a production module: the release before it had none of this.
const beforeRollback: Record<string, RegExp[]> = {
  launch: [/(?<='recover'), 'rollback'/],
  'cli/commands/installation': [/^import \{ executeRollback \}.*\n/m, /^ {2}update\.command\('rollback'\)[\s\S]*?executeRollback\(.*\n/m],
  update: [/^import \{.*\} from '\.\/update-previous\.js';\n/m, /^ *keepPrevious\(.*\n/m, /^ *recordSwitch\(.*\n/m, /^ {4}if \(options\.recover [^\n]*isRollback\([\s\S]*?^ {4}\}\n/m, /^ {8}if \(isRollback\([\s\S]*?^ {8}\}\n/m]
};
const rollbackModules = ['update-rollback', 'update-previous'];

interface PackageFixtureOptions {
  fullPackage?: boolean;
  // Install a complete 2.3.0 that does not know `update rollback`.
  bootstrapWithoutRollback?: boolean;
  // Pack inside this fixture, with its own temporary npm cache, instead of reusing the file's packages.
  ownPack?: boolean;
  beforeInstall?: (paths: { temporary: string; home: string; claudeHome: string }) => void;
  allowInstallFailure?: boolean;
  oneTimePrefix?: boolean;
}

interface BuiltPackage { payload: string; manifest: Record<string, unknown>; tarball: Buffer; integrity: string }

/* Builds the payload of one fixture version in `payload` (production modules transpiled from src, the Skill with
 * the version substituted, the dependencies copied) and packs it with npm in `env`. */
async function buildPackage(payload: string, version: string, fullPackage: boolean, env: NodeJS.ProcessEnv, withoutRollback = false): Promise<BuiltPackage> {
  const sourcePackage = readJson<{ dependencies: Record<string, string>; exports: Record<string, unknown> }>(path.join(repo, 'package.json'))!;
  const dependencies = fullPackage ? sourcePackage.dependencies : { semver: '7.8.2' };
  const manifest = { name: '@reunion-labs/betty', version, type: 'module', engines: { node: '>=20' },
    bin: { 'betty': 'dist/launcher.js' }, scripts: { postinstall: 'node scripts/postinstall.mjs' },
    dependencies, bundledDependencies: Object.keys(dependencies),
    // A plugin fixture imports `@reunion-labs/betty/plugin`, which only resolves through the real exports map.
    ...(fullPackage ? { exports: sourcePackage.exports } : {}) };
  // Every production module: neither the tests nor the test support, which the build leaves out too.
  const modules = fullPackage
    ? (fs.readdirSync(path.join(repo, 'src'), { recursive: true }) as string[]).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.startsWith(`test-support${path.sep}`)).map((file) => file.slice(0, -3))
    : ['launcher', 'launch', 'compile-cache', 'postinstall', 'update', 'update-previous', 'worker-command', 'update-store', 'shell', 'errors', 'node-version', 'process-identity', 'distribution', 'identity'];
  write(path.join(payload, 'package.json'), JSON.stringify(manifest));
  for (const module of modules.filter((name) => !withoutRollback || !rollbackModules.includes(name))) {
    let source = fs.readFileSync(path.join(repo, 'src', `${module}.ts`), 'utf8');
    for (const part of (withoutRollback && beforeRollback[module]) || []) {
      expect(source, `${module} has ${part}`).toMatch(part);
      source = source.replace(part, '');
    }
    const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
    write(path.join(payload, 'dist', `${module}.js`), compiled);
  }
  if (!fullPackage) {
    // The worker entry, reduced to what the fixture observes: it records itself, then runs the update.
    write(path.join(payload, 'dist/worker.js'), `import fs from 'node:fs';
fs.appendFileSync(process.env.FIXTURE_WORKERS, JSON.stringify({ pid: process.pid, child: process.env.BETTY_UPDATE_CHILD }) + '\\n');
import { executeUpdate } from './update.js';
if (process.argv[2] === 'update') await executeUpdate({ automatic: true });
`);
  }
  fs.chmodSync(path.join(payload, 'dist/launcher.js'), 0o755);
  if (!fullPackage) {
    write(path.join(payload, 'dist/index.js'), businessCli);
    write(path.join(payload, 'dist/skill.js'), skillInstaller);
    write(path.join(payload, 'dist/late-resource.js'), `export const resource = '${version}';\n`);
  }
  write(path.join(payload, 'scripts/postinstall.mjs'), fs.readFileSync(path.join(repo, 'scripts/postinstall.mjs'), 'utf8'));
  for (const name of ['betty']) {
    if (fullPackage) {
      fs.cpSync(path.join(repo, 'skills', name), path.join(payload, 'skills', name), { recursive: true });
      const skillPath = path.join(payload, 'skills', name, 'SKILL.md');
      const content = fs.readFileSync(skillPath, 'utf8').replace(/^(\s*version:\s*)["']?[^\r\n"']+["']?$/m, `$1"${version}"`);
      write(skillPath, content);
    } else {
      write(path.join(payload, 'skills', name, 'SKILL.md'), `---\nname: ${name}\nversion: ${version}\n---\n# ${name}\n`);
      write(path.join(payload, 'skills', name, 'references/detail.md'), `${version} complete bundled payload\n`);
    }
  }
  for (const dependency of Object.keys(dependencies)) {
    fs.cpSync(path.join(repo, 'node_modules', dependency), path.join(payload, 'node_modules', dependency), { recursive: true, dereference: true });
  }
  const pack = await runBounded(process.execPath, [npm, 'pack', '--ignore-scripts', '--json'], { cwd: payload, env, timeoutMs: externalTimeout(10000) });
  expect(pack.status, pack.stderr).toBe(0);
  const [{ filename }] = JSON.parse(pack.stdout) as Array<{ filename: string }>;
  const tarball = fs.readFileSync(path.join(payload, filename));
  return { payload, manifest, tarball, integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}` };
}

/* The bytes of a fixture package depend only on whether it is the complete package and on its version: no path of
 * a case gets into it. So each of the five is built once per file, inside the first case that needs it (within that
 * case's budget), and every later case serves the same tarball and reads the same payload directory. After the file,
 * each payload must still have the digest it had when it was packed (no case wrote to it), and is removed. */
const sharedPackages = new Map<string, Promise<BuiltPackage & { digest: string }>>();
let sharedPackageRoot: string | undefined;
afterAll(async () => {
  try {
    for (const result of await Promise.allSettled(sharedPackages.values())) {
      if (result.status === 'fulfilled') expect(digestTree(result.value.payload), result.value.payload).toBe(result.value.digest);
    }
  } finally {
    if (sharedPackageRoot) fs.rmSync(sharedPackageRoot, { recursive: true, force: true });
  }
});

function sharedPackage(version: string, fullPackage: boolean, withoutRollback: boolean): Promise<BuiltPackage> {
  const key = `${fullPackage ? 'complete' : 'reduced'}-${version}${withoutRollback ? '-without-rollback' : ''}`;
  let built = sharedPackages.get(key);
  if (!built) {
    sharedPackageRoot ??= fs.realpathSync(makeTempDirSync('agent-update-packages-'));
    const home = path.join(sharedPackageRoot, 'home'), config = path.join(sharedPackageRoot, 'npmrc'), globalConfig = path.join(sharedPackageRoot, 'global-npmrc');
    fs.mkdirSync(home, { recursive: true });
    write(config, '');
    write(globalConfig, '');
    // npm pack alone, isolated like the fixtures' own npm: a temporary HOME, user and global config and cache.
    const env: NodeJS.ProcessEnv = {
      HOME: home, USERPROFILE: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      XDG_CACHE_HOME: path.join(sharedPackageRoot, 'xdg-cache'), XDG_CONFIG_HOME: path.join(sharedPackageRoot, 'xdg-config'),
      npm_config_userconfig: config, npm_config_globalconfig: globalConfig, NPM_CONFIG_PREFIX: undefined,
      npm_config_cache: path.join(sharedPackageRoot, 'pack-cache'), NPM_CONFIG_CACHE: undefined,
      npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false'
    };
    built = buildPackage(path.join(sharedPackageRoot, key), version, fullPackage, env, withoutRollback).then((value) => ({ ...value, digest: digestTree(value.payload) }));
    sharedPackages.set(key, built);
  }
  return built;
}

async function registryFixture(cliOnly = false, options: PackageFixtureOptions = {}) {
  const temporary = fs.realpathSync(makeTempDirSync('agent-update-integration-'));
  const home = path.join(temporary, 'home'), prefix = path.join(temporary, 'prefix');
  const claudeHome = path.join(temporary, 'claude'), cache = path.join(temporary, 'npm-cache');
  const root = path.join(prefix, 'lib/node_modules/@reunion-labs/betty');
  const workerLog = path.join(temporary, 'workers.jsonl'), skillLog = path.join(temporary, 'skills.log');
  fs.mkdirSync(home);
  fs.mkdirSync(claudeHome);
  const packages = new Map<string, { manifest: Record<string, unknown>; tarball: Buffer; integrity: string }>();
  const requests: string[] = [];
  const pending: Array<() => void> = [];
  let held = false;
  let visibleVersions = ['2.3.0', '2.3.1', '2.4.0-beta.1', '3.0.0'];
  const server = createServer((request, response) => {
    const requestPath = decodeURIComponent(request.url || '').split('?')[0];
    // Something on the machine can look at every port that opens. The CLI never asks a registry for `/`.
    if (requestPath !== '/') requests.push(requestPath);
    const send = () => {
      if (response.destroyed) return;
      if (requestPath.startsWith('/tarballs/')) {
        const version = requestPath.slice('/tarballs/'.length).replace(/\.tgz$/, '');
        const packed = packages.get(version);
        if (packed) { response.writeHead(200, { 'content-type': 'application/octet-stream' }); response.end(packed.tarball); return; }
      }
      if (requestPath === '/@reunion-labs/betty') {
        const versions = Object.fromEntries(visibleVersions.map((version) => {
          const packed = packages.get(version) || packages.get('2.3.1')!;
          return [version, { ...packed.manifest, version, dist: { tarball: `${registry}tarballs/${version}.tgz`, integrity: packed.integrity } }];
        }));
        json(response, { name: '@reunion-labs/betty', 'dist-tags': { latest: visibleVersions.at(-1) }, versions });
        return;
      }
      response.writeHead(404); response.end('fixture route not found');
    };
    if (held && requestPath === '/@reunion-labs/betty') pending.push(send);
    else send();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback registry port');
  const registry = `http://127.0.0.1:${address.port}/`;
  const config = path.join(temporary, 'npmrc'), globalConfig = path.join(temporary, 'global-npmrc');
  write(config, `registry=${registry}\n${options.oneTimePrefix ? '' : `prefix=${prefix}\n`}cache=${cache}\n`);
  write(globalConfig, '');
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: undefined,
    BETTY_ROOT: path.join(temporary, 'agent-root'),
    XDG_CACHE_HOME: path.join(temporary, 'xdg-cache'), XDG_CONFIG_HOME: path.join(temporary, 'xdg-config'),
    NODE_COMPILE_CACHE: path.join(temporary, 'node-compile-cache'),
    DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1',
    PATH: `${prefix}/bin:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    npm_config_userconfig: config, npm_config_globalconfig: globalConfig,
    npm_config_prefix: options.oneTimePrefix ? undefined : prefix, NPM_CONFIG_PREFIX: undefined,
    npm_config_cache: cache, NPM_CONFIG_CACHE: undefined, npm_config_registry: registry,
    npm_config_ignore_scripts: 'false', npm_config_audit: 'false', npm_config_fund: 'false',
    npm_config_update_notifier: 'false', npm_config_fetch_retries: '0',
    BETTY_UPDATE_ROOT: undefined, BETTY_UPDATE_CHILD: undefined,
    BETTY_AUTO_UPDATE: undefined, BETTY_READ_ONLY: undefined,
    BETTY_SKIP_AUTO_SKILL_INSTALL: cliOnly ? '1' : undefined,
    FIXTURE_WORKERS: workerLog, FIXTURE_SKILL_INSTALLS: skillLog,
    FIXTURE_STARTED: path.join(temporary, 'started'), FIXTURE_RELEASE: path.join(temporary, 'release')
  };
  const command = (executable: string, args: string[], overrides: NodeJS.ProcessEnv = {}) => runBounded(executable, args, { cwd: home, env: { ...env, ...overrides }, timeoutMs: externalTimeout(15000) });
  const payloads = new Map<string, string>();
  for (const version of ['2.3.0', '2.3.1']) {
    const built = options.ownPack
      ? await buildPackage(path.join(temporary, `package-${version}`), version, Boolean(options.fullPackage), { ...env, npm_config_cache: path.join(temporary, 'pack-cache') })
      : await sharedPackage(version, Boolean(options.fullPackage), version === '2.3.0' && Boolean(options.bootstrapWithoutRollback));
    payloads.set(version, built.payload);
    packages.set(version, built);
  }
  const paths = updatePaths(root);
  const fixture = { temporary, root, home, prefix, claudeHome, paths, requests, env, registry, workerLog, skillLog,
    installResult: undefined as RunResult | undefined,
    /** The directory a version's tarball was packed from. */
    payload: (version: string) => payloads.get(version)!,
    command,
    cli: (args: string[], overrides: NodeJS.ProcessEnv = {}) => command(path.join(prefix, 'bin/betty'), args, overrides),
    hold: () => { held = true; },
    release: () => { held = false; for (const send of pending.splice(0)) send(); },
    versions: (versions: string[]) => { visibleVersions = versions; },
    async close() {
      fixture.release();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await until(() => !fs.existsSync(paths.lock), 'isolated update worker to exit', externalTimeout(5000));
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  };
  fixtures.push(fixture);
  options.beforeInstall?.({ temporary, home, claudeHome });
  const install = await command(process.execPath, [npm, 'install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', '--fetch-retries=0', '@reunion-labs/betty@2.3.0']);
  fixture.installResult = install;
  if (!options.allowInstallFailure) expect(install.status, install.stderr || install.stdout).toBe(0);
  requests.length = 0;
  return fixture;
}

function json(response: ServerResponse, data: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(data));
}

function backups(target: string): string[] {
  const parent = path.dirname(target);
  return fs.readdirSync(parent).filter((name) => name.startsWith(`${path.basename(target)}.betty-backup-`)).map((name) => path.join(parent, name)).sort();
}

function success(result: RunResult, expected: string): void {
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe(expected);
  expect(result.stderr).toBe('');
}

function reinstall(f: Awaited<ReturnType<typeof registryFixture>>, version: string, flags: readonly string[] = [], overrides: NodeJS.ProcessEnv = {}) {
  return f.command(process.execPath, [npm, 'install', '--global', '--prefix', f.prefix, '--no-audit', '--no-fund', '--fetch-retries=0', ...flags, `@reunion-labs/betty@${version}`], overrides);
}

async function settled(f: Awaited<ReturnType<typeof registryFixture>>, phase: UpdateState['phase']) {
  return until(() => {
    const state = readJson<UpdateState>(f.paths.state);
    if (state?.phase === 'failed') throw new Error(`Isolated update failed: ${JSON.stringify(state)}`);
    return state?.phase === phase && !fs.existsSync(f.paths.lock) ? state : false;
  }, `updater ${phase}`);
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
});

describe('real npm global installation and detached update integration', { timeout: realPackageTestTimeoutMs }, () => {
  it('keeps live processes and concurrent calls on a complete old version, then switches CLI and base Skill together', async () => {
    const f = await registryFixture();
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt).toMatchObject({ root: f.root, home: f.home, prefix: f.prefix, bootstrapVersion: '2.3.0', node: fs.realpathSync(process.execPath), cliOnly: false });
    expect(fs.realpathSync(path.join(f.prefix, 'bin/betty'))).toBe(path.join(f.root, 'dist/launcher.js'));
    expect(fs.lstatSync(path.join(f.prefix, 'bin/betty')).isSymbolicLink()).toBe(true);
    expect(receipt.source).toMatchObject({ resolved: `${f.registry}tarballs/2.3.0.tgz`, integrity: expect.stringMatching(/^sha512-/) });
    expect(receipt.skills).toHaveLength(2);
    expect(fs.existsSync(path.join(f.home, '.agents/skills/betty-extra'))).toBe(false);
    // npm global installations do not write a hidden lock; provenance must come
    // from the real npm lifecycle receipt, never a synthetic lock fixture.
    expect(fs.existsSync(path.join(f.prefix, 'lib/node_modules/.package-lock.json'))).toBe(false);

    f.hold();
    // The invoking process exits before its worker receives any network reply.
    success(await f.cli(['--version']), '2.3.0');
    await until(() => f.requests.includes('/@reunion-labs/betty'), 'orphaned background registry request');
    const heldCall = f.cli(['hold']);
    await until(() => fs.existsSync(f.env.FIXTURE_STARTED!), 'old foreground process');
    // Another frontend also finishes while the network response is withheld.
    const failed = await f.cli(['--json', '--fail']);
    expect(failed).toEqual({ status: 7, stdout: '{"version":"2.3.0"}\n', stderr: '' });
    await until(() => fs.existsSync(f.workerLog) && fs.readFileSync(f.workerLog, 'utf8').trim().split('\n').length === 3, 'all concurrent background workers');
    expect(f.requests).toEqual(['/@reunion-labs/betty']);
    expect(readJson<UpdateState>(f.paths.state)?.phase).toBe('checking');
    expect(fs.readFileSync(path.join(f.home, '.agents/skills/betty/references/detail.md'), 'utf8')).toContain('2.3.0');

    f.release();
    const state = await settled(f, 'updated');
    expect(state.targetVersion).toBe('2.3.1');
    expect(state.nextRoot).toContain(f.paths.generations);
    expect(fs.realpathSync(f.paths.current)).toBe(state.nextRoot);
    const updated = readJson<Installation>(f.paths.receipt)!;
    for (const skill of updated.skills) {
      expect(digestTree(skill.target)).toBe(skill.digest);
      expect(fs.readFileSync(path.join(skill.target, 'references/detail.md'), 'utf8')).toBe('2.3.1 complete bundled payload\n');
    }
    // Delayed import still resolves in the generation selected at process start.
    write(f.env.FIXTURE_RELEASE!, 'release');
    const live = await heldCall;
    expect(live.status, live.stderr).toBe(0);
    expect(JSON.parse(live.stdout)).toMatchObject({ version: '2.3.0', resource: '2.3.0' });
    success(await f.cli(['--version'], { BETTY_AUTO_UPDATE: '0' }), '2.3.1');
    expect(fs.readFileSync(path.join(f.root, 'dist/late-resource.js'), 'utf8')).toContain('2.3.0');
    expect(f.requests.filter((request) => request === '/tarballs/2.3.1.tgz')).toHaveLength(1);
    expect(fs.readFileSync(f.skillLog, 'utf8')).toBe('betty\n'); // staged npm install did not run postinstall
    const workers = fs.readFileSync(f.workerLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(workers).toHaveLength(3); // executable version probe did not recursively start a worker
    expect(workers.every((worker) => worker.child === '1')).toBe(true);
  });

  it('checks on each later normal call without daily throttling and preserves the explicit CLI-only and no-update controls', async () => {
    const f = await registryFixture(true);
    f.versions(['2.3.0']);
    expect(readJson<Installation>(f.paths.receipt)).toMatchObject({ cliOnly: true, skills: [] });
    expect(fs.existsSync(path.join(f.home, '.agents/skills/betty'))).toBe(false);
    success(await f.cli(['--version']), '2.3.0');
    const first = await settled(f, 'current');
    const firstRequests = f.requests.length;
    success(await f.cli(['--version']), '2.3.0');
    await until(() => {
      const state = readJson<UpdateState>(f.paths.state);
      return state?.phase === 'current' && state.checkedAt > first.checkedAt && !fs.existsSync(f.paths.lock);
    }, 'a distinct check on the next normal invocation');
    expect(f.requests.length).toBeGreaterThan(firstRequests);
    const checks = fs.readFileSync(f.paths.log, 'utf8');
    const workers = fs.readFileSync(f.workerLog, 'utf8');
    for (const [args, env] of [
      [['--version'], { BETTY_UPDATE_CHILD: '1' }],
      [['--version'], { BETTY_AUTO_UPDATE: '0' }],
      [['--version'], { BETTY_READ_ONLY: '1' }],
      [['--version', '--dry-run'], {}],
      [['--version', '--no-auto-update'], {}]
    ] as Array<[string[], NodeJS.ProcessEnv]>) success(await f.cli(args, env), '2.3.0');
    const dryRun = await f.cli(['update', '--dry-run']);
    expect(JSON.parse(dryRun.stdout)).toMatchObject({ phase: 'planned', dryRun: true });
    const disable = await f.cli(['update', 'disable']);
    expect(JSON.parse(disable.stdout)).toMatchObject({ enabled: false });
    success(await f.cli(['--version']), '2.3.0');
    expect(fs.readFileSync(f.paths.log, 'utf8')).toBe(checks);
    expect(fs.readFileSync(f.workerLog, 'utf8')).toBe(workers);
    expect(fs.existsSync(f.paths.generations)).toBe(false);
  });

});

/* These cases package every production module and the complete bundled Skills,
 * including the genuine skills@1.4.4 installer and all six runtime dependencies.
 * No business CLI or Skill installer implementation is replaced in this group. */
describe('complete production package installation, update and recovery', { timeout: realPackageTestTimeoutMs }, () => {
  it('isolates real pack, bootstrap and update caches from inherited uppercase npm configuration', async () => {
    const external = makeTempDirSync('agent-update-external-cache-');
    const sentinel = path.join(external, 'sentinel'), original = 'external cache sentinel must stay unchanged\n';
    write(sentinel, original);
    try {
      // Reproduce pnpm's lowercase config alongside a later inherited CI value.
      vi.stubEnv('NPM_CONFIG_CACHE', undefined);
      vi.stubEnv('npm_config_cache', path.join(external, 'lowercase-cache'));
      vi.stubEnv('NPM_CONFIG_CACHE', path.join(sentinel, 'npm')); // ENOTDIR even as root
      // The pack is part of what this case proves, so it packs its own tarballs instead of reusing the file's.
      const f = await registryFixture(false, { fullPackage: true, ownPack: true });
      for (const name of ['pack-cache', 'npm-cache']) {
        expect(fs.statSync(path.join(f.temporary, name, '_cacache')).isDirectory()).toBe(true);
      }
      const cachedBootstrap = await f.command(process.execPath, [npm, 'cache', 'ls']);
      expect(cachedBootstrap.status, cachedBootstrap.stderr).toBe(0);
      expect(cachedBootstrap.stdout).toContain(`${f.registry}tarballs/2.3.0.tgz`);
      expect(cachedBootstrap.stdout).not.toContain(`${f.registry}tarballs/2.3.1.tgz`);
      expect(readJson<Installation>(f.paths.receipt)?.bootstrapVersion).toBe('2.3.0');

      const update = await f.cli(['update', 'apply', '--json']);
      expect(update.status, update.stderr || update.stdout).toBe(0);
      expect(JSON.parse(update.stdout)).toMatchObject({ ok: true, data: { phase: 'updated', activeVersion: '2.3.1' } });
      success(await f.cli(['--version', '--no-auto-update']), '2.3.1');
      const cachedUpdate = await f.command(process.execPath, [npm, 'cache', 'ls']);
      expect(cachedUpdate.status, cachedUpdate.stderr).toBe(0);
      expect(cachedUpdate.stdout).toContain(`${f.registry}tarballs/2.3.1.tgz`);
      expect(fs.lstatSync(sentinel).isFile()).toBe(true);
      expect(fs.readFileSync(sentinel, 'utf8')).toBe(original);
      expect(fs.readdirSync(external)).toEqual(['sentinel']);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(external, { recursive: true, force: true });
    }
  });

  it('runs the actual postinstall and CLI command contract through an exact-version update', async () => {
    const f = await registryFixture(false, { fullPackage: true });
    const installed = readJson<Installation>(f.paths.receipt)!;
    expect(installed).toMatchObject({ cliOnly: false, bootstrapVersion: '2.3.0' });
    expect(installed.skills).toHaveLength(2);
    expect(readJson<{ version: string }>(path.join(f.root, 'node_modules/skills/package.json'))?.version).toBe('1.4.4');
    for (const skill of installed.skills) {
      expect(digestTree(skill.target)).toBe(digestTree(path.join(f.payload('2.3.0'), 'skills', skill.name)));
      expect(fs.realpathSync(skill.target)).toBe(path.join(f.root, 'skills', skill.name));
      expect(fs.readdirSync(path.dirname(skill.target))).toEqual(['betty']);
    }
    success(await f.cli(['--version', '--no-auto-update']), '2.3.0');
    // The installed bin turns on the compile cache under the core's own name in the user cache directory, when no
    // NODE_COMPILE_CACHE (which this fixture sets for every other call) has chosen one already.
    expect(fs.existsSync(path.join(f.env.XDG_CACHE_HOME!, 'betty'))).toBe(false);
    success(await f.cli(['--version', '--no-auto-update'], { NODE_COMPILE_CACHE: undefined }), '2.3.0');
    expect(fs.readdirSync(path.join(f.env.XDG_CACHE_HOME!, 'betty', 'node-compile-cache'))).toEqual([expect.stringMatching(/^v\d+\./)]);

    // A real process pins the old Skill module before the updater commits. Its
    // later invocation must reject before it can launch any Skill installer.
    const pinnedScript = path.join(f.temporary, 'pinned-skill.mjs');
    write(pinnedScript, `import fs from 'node:fs';
import { installSkill } from ${JSON.stringify(pathToFileURL(path.join(f.root, 'dist/skill.js')).href)};
fs.writeFileSync(process.env.FIXTURE_STARTED, 'pinned');
while (!fs.existsSync(process.env.FIXTURE_RELEASE)) await new Promise(resolve => setTimeout(resolve, 20));
let called = false;
try { await installSkill({ run: () => { called = true; throw new Error('must never execute the installer'); } }); }
catch (error) { console.log(JSON.stringify({ code: error.code, message: error.message, called })); }
`);
    const pinned = f.command(process.execPath, [pinnedScript], { BETTY_UPDATE_ROOT: f.root });
    await until(() => fs.existsSync(f.env.FIXTURE_STARTED!), 'production Skill module pinned in the old process');

    const apply = await f.cli(['update', 'apply', '--json']);
    expect(apply.status, apply.stderr || apply.stdout).toBe(0);
    expect(JSON.parse(apply.stdout)).toMatchObject({ ok: true, command: 'update apply', data: { phase: 'updated', activeVersion: '2.3.1' } });
    write(f.env.FIXTURE_RELEASE!, 'release');
    const stale = await pinned;
    expect(stale.status, stale.stderr).toBe(0);
    expect(JSON.parse(stale.stdout)).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('older CLI generation'), called: false });
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    success(await f.cli(['--version', '--no-auto-update']), '2.3.1');
    const status = await f.cli(['update', 'status', '--json']);
    expect(status.status, status.stderr).toBe(0);
    const statusData = JSON.parse(status.stdout);
    expect(statusData).toMatchObject({ ok: true, command: 'update status', data: { supported: true, activeVersion: '2.3.1', runningVersion: '2.3.0', locked: false } });
    const active = fs.realpathSync(f.paths.current);
    expect(statusData.data.executionRoot).toBe(active);
    const updated = readJson<Installation>(f.paths.receipt)!;
    for (const skill of updated.skills) {
      expect(digestTree(skill.target)).toBe(skill.digest);
      expect(digestTree(skill.target)).toBe(digestTree(path.join(active, 'skills', skill.name)));
      expect(fs.readFileSync(path.join(skill.target, 'SKILL.md'), 'utf8')).toContain('version: "2.3.1"');
    }
    // Verify the real nested skills runtime remains usable after the staged npm
    // installation; its command must point at the newly selected package.
    const plan = await f.cli(['skill', 'install', '--dry-run', '--json']);
    expect(plan.status, plan.stderr).toBe(0);
    expect(JSON.parse(plan.stdout).data.command[1]).toBe(path.join(active, 'node_modules/skills/bin/cli.mjs'));
    expect(fs.existsSync(JSON.parse(plan.stdout).data.command[1])).toBe(true);
    const reinstall = await f.cli(['skill', 'install', '--json']);
    expect(reinstall.status, reinstall.stderr || reinstall.stdout).toBe(0);
    expect(JSON.parse(reinstall.stdout).data.installed).toBe(true);
    expect(readJson<Installation>(f.paths.receipt)!.skills).toHaveLength(2);
    for (const skill of updated.skills) expect(fs.readdirSync(path.dirname(skill.target))).toEqual(['betty']);
    const refresh = await f.cli(['skill', 'update', '--json']);
    expect(refresh.status, refresh.stderr || refresh.stdout).toBe(0);
    expect(JSON.parse(refresh.stdout).data.updated).toBe(true);
    const refreshed = readJson<Installation>(f.paths.receipt)!;
    expect(refreshed.skills.map((skill) => skill.target)).toEqual(updated.skills.map((skill) => skill.target));
    for (const skill of refreshed.skills) {
      expect(digestTree(skill.target)).toBe(skill.digest);
      expect(fs.realpathSync(skill.target)).toBe(path.join(active, 'skills', skill.name));
      expect(fs.readdirSync(path.dirname(skill.target))).toEqual(['betty']);
    }
    expect(f.requests.every((request) => request === '/@reunion-labs/betty' || request.startsWith('/tarballs/'))).toBe(true);
  });

  it('keeps status and config reachable after an active CLI entry is corrupted and rebuilds the same version explicitly', async () => {
    const f = await registryFixture(false, { fullPackage: true });
    const apply = await f.cli(['update', 'apply', '--json']);
    expect(apply.status, apply.stderr || apply.stdout).toBe(0);
    const damaged = fs.realpathSync(f.paths.current);
    write(path.join(damaged, 'dist/index.js'), "throw new Error('isolated corrupt active entry');\n");
    const broken = await f.cli(['--version', '--no-auto-update']);
    expect(broken.status).not.toBe(0);
    expect(broken.stderr).toContain('isolated corrupt active entry');
    const status = await f.cli(['update', 'status', '--json']);
    expect(status.status, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, data: { activeVersion: '2.3.1', runningVersion: '2.3.0' } });
    const disable = await f.cli(['update', 'config', 'disable', '--json']);
    expect(disable.status, disable.stderr).toBe(0);
    expect(JSON.parse(disable.stdout).data.configuredEnabled).toBe(false);
    const recovery = await f.cli(['update', 'recover', '--target', '2.3.1', '--json']);
    expect(recovery.status, recovery.stderr || recovery.stdout).toBe(0);
    expect(JSON.parse(recovery.stdout)).toMatchObject({ ok: true, command: 'update recover', data: { phase: 'updated', activeVersion: '2.3.1' } });
    const rebuilt = fs.realpathSync(f.paths.current);
    expect(rebuilt).not.toBe(damaged);
    success(await f.cli(['--version']), '2.3.1');
    for (const skill of readJson<Installation>(f.paths.receipt)!.skills) {
      expect(digestTree(skill.target)).toBe(skill.digest);
      expect(fs.realpathSync(skill.target)).toBe(path.join(rebuilt, 'skills', skill.name));
    }
  });

  it('goes back with update rollback to a release that does not know the command, which then works and updates as before', async () => {
    const f = await registryFixture(false, { fullPackage: true, bootstrapWithoutRollback: true });
    const json = async (args: string[], status = 0) => {
      const result = await f.cli([...args, '--json']);
      expect(result.status, result.stderr || result.stdout).toBe(status);
      return JSON.parse(status === 0 ? result.stdout : result.stderr);
    };
    const skill = () => fs.readFileSync(path.join(f.home, '.agents/skills/betty/SKILL.md'), 'utf8');
    const unknown = { ok: false, error: { details: { subcode: 'unknown-command' } } };
    expect(await json(['update', 'rollback'], 1)).toMatchObject(unknown);
    // The earlier release makes the switch; the check behind the next command is the first run of the new one.
    expect(await json(['update', 'apply'])).toMatchObject({ data: { phase: 'updated', activeVersion: '2.3.1' } });
    const updated = fs.realpathSync(f.paths.current);
    success(await f.cli(['--version']), '2.3.1');
    await settled(f, 'current');
    expect(readJson<UpdateState>(f.paths.state)).not.toHaveProperty('previousRoot');

    const requests = f.requests.length;
    expect(await json(['update', 'rollback', '--dry-run'])).toMatchObject({ data: { phase: 'planned', enabled: true, activeVersion: '2.3.1', rollback: { fromVersion: '2.3.1', toVersion: '2.3.0' } } });
    expect(await json(['update', 'rollback'])).toMatchObject({ ok: true, command: 'update rollback', data: {
      phase: 'rolled-back', activeVersion: '2.3.0', executionRoot: f.root, enabled: false, configuredEnabled: false, locked: false,
      rollback: { fromVersion: '2.3.1', toVersion: '2.3.0', runtimeVerified: false }
    } });
    expect(f.requests).toHaveLength(requests);
    success(await f.cli(['--version']), '2.3.0');
    expect(skill()).toContain('version: "2.3.0"');
    // Nothing brings the newer version back: an ordinary command starts no check.
    const log = fs.readFileSync(f.paths.log, 'utf8');
    expect(await json(['update', 'status'])).toMatchObject({ data: { activeVersion: '2.3.0', runningVersion: '2.3.0', enabled: false, state: { phase: 'updated', targetVersion: '2.3.0' } } });
    expect(await json(['update', 'rollback'], 1)).toMatchObject(unknown);

    // A rollback that died between its switch and the receipt, finished by update recover of the earlier release.
    const receipt = readJson<Installation>(f.paths.receipt)!, state = readJson<UpdateState>(f.paths.state)!;
    fs.writeFileSync(f.paths.receipt, JSON.stringify({ ...receipt, skills: state.previousSkills }));
    fs.writeFileSync(f.paths.state, JSON.stringify({ ...state, phase: 'ready' }));
    expect(await json(['update', 'apply'], 1)).toMatchObject({ error: { code: 'UPDATE_FAILED', details: { result: { state: { error: expect.stringContaining('update recover') } } } } });
    expect(await json(['update', 'recover'])).toMatchObject({ data: { phase: 'updated', activeVersion: '2.3.0', enabled: false } });
    expect(readJson<Installation>(f.paths.receipt)).toEqual(receipt);
    expect(f.requests).toHaveLength(requests);
    expect(fs.readFileSync(f.paths.log, 'utf8').startsWith(log)).toBe(true);

    expect(await json(['update', 'config', 'enable'])).toMatchObject({ data: { enabled: true } });
    expect(await json(['update', 'apply'])).toMatchObject({ data: { phase: 'updated', activeVersion: '2.3.1' } });
    success(await f.cli(['--version', '--no-auto-update']), '2.3.1');
    expect(skill()).toContain('version: "2.3.1"');
    expect(fs.realpathSync(f.paths.current)).not.toBe(updated);
    // Right after an ordinary command: the check behind that one still holds the lock, and rollback waits for it.
    f.hold();
    const before = f.requests.length;
    success(await f.cli(['--version']), '2.3.1');
    await until(() => f.requests.length > before, 'the background check to wait for the registry');
    let ended = false;
    const rollback = json(['update', 'rollback']).finally(() => { ended = true; });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(ended).toBe(false);
    f.release();
    expect(await rollback).toMatchObject({ data: { phase: 'rolled-back', activeVersion: '2.3.0', rollback: { fromVersion: '2.3.1' } } });
  });

  it('goes back with update rollback when the CLI of the selected version does not load', async () => {
    const f = await registryFixture(false, { fullPackage: true });
    expect((await f.cli(['update', 'apply', '--json'])).status).toBe(0);
    write(path.join(fs.realpathSync(f.paths.current), 'dist/index.js'), "throw new Error('isolated corrupt active entry');\n");
    expect((await f.cli(['--version', '--no-auto-update'])).status).not.toBe(0);
    const rollback = await f.cli(['update', 'rollback', '--json']);
    expect(rollback.status, rollback.stderr || rollback.stdout).toBe(0);
    expect(JSON.parse(rollback.stdout).data).toMatchObject({ phase: 'rolled-back', activeVersion: '2.3.0', rollback: { fromVersion: '2.3.1', runtimeVerified: true } });
    success(await f.cli(['--version']), '2.3.0');
  });

  it.each(['custom-copy', 'source-link'] as const)('rejects existing %s before the real Skill installer can overwrite it', async (kind) => {
    let originalDigest = '', target = '', external = '';
    const f = await registryFixture(false, { fullPackage: true, allowInstallFailure: true, beforeInstall(paths) {
      target = path.join(paths.home, '.agents/skills/betty');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (kind === 'custom-copy') {
        fs.cpSync(path.join(repo, 'skills/betty'), target, { recursive: true });
        write(path.join(target, 'local-customization.md'), 'preserve this user content\n');
      } else {
        external = path.join(paths.temporary, 'source-checkout-skill');
        fs.cpSync(path.join(repo, 'skills/betty'), external, { recursive: true });
        fs.symlinkSync(external, target, 'dir');
      }
      originalDigest = digestTree(target);
    } });
    expect(f.installResult!.status).not.toBe(0);
    expect(f.installResult!.stderr).toContain(kind === 'custom-copy' ? 'Modified or unowned Skill content' : 'Unmanaged Skill link');
    expect(digestTree(target)).toBe(originalDigest);
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(kind === 'source-link');
    if (kind === 'source-link') expect(fs.readlinkSync(target)).toBe(external);
    expect(fs.existsSync(path.join(f.claudeHome, 'skills/betty'))).toBe(false);
    expect(fs.existsSync(f.paths.receipt)).toBe(false);
    expect(fs.readdirSync(path.dirname(target))).toEqual(['betty']);
  });
});

describe('review regressions through the complete installed package', { timeout: realPackageTestTimeoutMs }, () => {
  it('uses the receipted prefix when only the original npm install command specified --prefix', async () => {
    const f = await registryFixture(false, { fullPackage: true, oneTimePrefix: true });
    expect(f.env.npm_config_prefix).toBeUndefined();
    expect(fs.readFileSync(f.env.npm_config_userconfig!, 'utf8')).not.toContain('prefix=');
    const configuredPrefix = await f.command(process.execPath, [npm, 'prefix', '--global']);
    expect(configuredPrefix.status, configuredPrefix.stderr).toBe(0);
    expect(configuredPrefix.stdout.trim()).not.toBe(f.prefix);
    const before = await f.cli(['update', 'status', '--json']);
    expect(before.status, before.stderr).toBe(0);
    expect(JSON.parse(before.stdout).data).toMatchObject({ supported: true, installation: { prefix: f.prefix } });
    const check = await f.cli(['update', 'check', '--json']);
    expect(check.status, check.stderr || check.stdout).toBe(0);
    expect(JSON.parse(check.stdout).data).toMatchObject({ phase: 'available', targetVersion: '2.3.1' });
    const apply = await f.cli(['update', 'apply', '--json']);
    expect(apply.status, apply.stderr || apply.stdout).toBe(0);
    expect(JSON.parse(apply.stdout).data).toMatchObject({ phase: 'updated', activeVersion: '2.3.1' });
    success(await f.cli(['--version', '--no-auto-update']), '2.3.1');
    const recover = await f.cli(['update', 'recover', '--target', '2.3.1', '--json']);
    expect(recover.status, recover.stderr || recover.stdout).toBe(0);
    expect(JSON.parse(recover.stdout).data).toMatchObject({ phase: 'updated', activeVersion: '2.3.1' });
    expect(fs.readFileSync(f.env.npm_config_userconfig!, 'utf8')).not.toContain('prefix=');
  });

  it('withdraws replaced custom Skill ownership, preserves it during automatic updates and reenrolls equivalent bundled paths', async () => {
    const f = await registryFixture(false, { fullPackage: true });
    const source = path.join(f.temporary, 'explicit-custom-source');
    fs.cpSync(path.join(repo, 'skills/betty'), source, { recursive: true });
    write(path.join(source, 'custom-workflow.md'), 'explicit user-supplied custom workflow\n');
    const customDigest = digestTree(source);
    const custom = await f.cli(['skill', 'install', source, '--json']);
    expect(custom.status, custom.stderr || custom.stdout).toBe(0);
    const targets = [path.join(f.home, '.agents/skills/betty'), path.join(f.claudeHome, 'skills/betty')];
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt.skills).toEqual([]);
    expect(receipt.cliOnly).toBe(true);
    for (const target of targets) expect(digestTree(target)).toBe(customDigest);
    const displaced = targets.map((target) => backups(target));
    for (const links of displaced) {
      expect(links).toHaveLength(1);
      expect(fs.lstatSync(links[0]).isSymbolicLink()).toBe(true);
    }

    success(await f.cli(['--version']), '2.3.0');
    await settled(f, 'updated');
    success(await f.cli(['--version', '--no-auto-update']), '2.3.1');
    for (const target of targets) expect(digestTree(target)).toBe(customDigest);
    expect(digestTree(source)).toBe(customDigest);
    const active = fs.realpathSync(f.paths.current);
    expect(readJson<Installation>(f.paths.receipt)!.skills).toEqual([]);
    const alias = path.join(f.temporary, 'bundled-source-alias');
    fs.symlinkSync(path.join(active, 'skills/betty'), alias, 'dir');
    let customBackup: string | undefined;
    for (const bundled of [`${active}/skills/betty/`, `${active}/skills/betty/../betty`, alias]) {
      const restore = await f.cli(['skill', 'install', bundled, '--json']);
      expect(restore.status, restore.stderr || restore.stdout).toBe(0);
      const restored = readJson<Installation>(f.paths.receipt)!;
      expect(restored.skills).toHaveLength(2);
      expect(restored.cliOnly).toBe(false);
      for (const target of targets) {
        expect(restored.skills.some((skill) => skill.target === target && skill.name === 'betty')).toBe(true);
        expect(fs.realpathSync(target)).toBe(path.join(active, 'skills/betty'));
        expect(digestTree(target)).toBe(digestTree(path.join(active, 'skills/betty')));
      }
      // The genuine installer represents Claude as a link to the canonical
      // custom directory. Preserve that actual directory, not a second copy of
      // its alias, and ensure subsequent restores retain the original backup.
      customBackup ??= backups(targets[0]).find((backup) => !displaced[0].includes(backup));
      expect(backups(targets[0])).toEqual([...displaced[0], customBackup].sort());
      expect(fs.lstatSync(customBackup!).isDirectory()).toBe(true);
      expect(digestTree(customBackup!)).toBe(customDigest);
      expect(backups(targets[1])).toEqual(displaced[1]);
    }
    expect(digestTree(source)).toBe(customDigest);
  });

  it('keeps nonselected managed targets when the real custom installer selects only codex', async () => {
    const f = await registryFixture(false, { fullPackage: true });
    const before = readJson<Installation>(f.paths.receipt)!;
    const canonical = path.join(f.home, '.agents/skills/betty');
    const untouched = before.skills.filter((skill) => skill.target !== canonical);
    const links = untouched.map((skill) => fs.readlinkSync(skill.target));
    const payloadDigest = digestTree(path.join(f.root, 'skills'));
    const source = path.join(f.temporary, 'codex-custom-source');
    fs.cpSync(path.join(repo, 'skills/betty'), source, { recursive: true });
    write(path.join(source, 'custom-codex.txt'), 'codex-only custom workflow\n');
    const customDigest = digestTree(source);
    const custom = await f.cli(['skill', 'install', source, '--agent', 'codex', '--json']);
    expect(custom.status, custom.stderr || custom.stdout).toBe(0);
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt.skills).toEqual(untouched);
    expect(receipt.cliOnly).toBe(false);
    expect(digestTree(canonical)).toBe(customDigest);
    for (const [index, skill] of untouched.entries()) {
      expect(fs.readlinkSync(skill.target)).toBe(links[index]);
      expect(digestTree(skill.target)).toBe(skill.digest);
    }
    expect(digestTree(path.join(f.root, 'skills'))).toBe(payloadDigest);
    success(await f.cli(['--version']), '2.3.0');
    await settled(f, 'updated');
    expect(digestTree(canonical)).toBe(customDigest);
    expect(digestTree(source)).toBe(customDigest);
    const updated = readJson<Installation>(f.paths.receipt)!;
    expect(updated.skills.map((skill) => skill.target)).toEqual(untouched.map((skill) => skill.target));
    for (const skill of updated.skills) expect(digestTree(skill.target)).toBe(skill.digest);
  });

  it.each(['missing', 'malformed'] as const)('recovers a %s active package.json through the retained bootstrap launcher', async (kind) => {
    const f = await registryFixture(false, { fullPackage: true });
    const apply = await f.cli(['update', 'apply', '--json']);
    expect(apply.status, apply.stderr || apply.stdout).toBe(0);
    const damaged = fs.realpathSync(f.paths.current), manifest = path.join(damaged, 'package.json');
    if (kind === 'missing') fs.rmSync(manifest);
    else write(manifest, '{ malformed active package manifest\n');
    const status = await f.cli(['update', 'status', '--json']);
    expect(status.status, status.stderr || status.stdout).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, data: { supported: true, executionRoot: damaged, runningVersion: '2.3.0', locked: false } });
    const config = await f.cli(['update', 'config', 'disable', '--json']);
    expect(config.status, config.stderr || config.stdout).toBe(0);
    expect(JSON.parse(config.stdout).data.configuredEnabled).toBe(false);
    const recover = await f.cli(['update', 'recover', '--target', '2.3.1', '--json']);
    expect(recover.status, recover.stderr || recover.stdout).toBe(0);
    expect(JSON.parse(recover.stdout)).toMatchObject({ ok: true, command: 'update recover', data: { phase: 'updated', activeVersion: '2.3.1' } });
    const rebuilt = fs.realpathSync(f.paths.current);
    expect(rebuilt).not.toBe(damaged);
    success(await f.cli(['--version', '--no-auto-update']), '2.3.1');
    expect(readJson<{ version: string }>(path.join(rebuilt, 'package.json'))?.version).toBe('2.3.1');
    for (const skill of readJson<Installation>(f.paths.receipt)!.skills) {
      expect(digestTree(skill.target)).toBe(skill.digest);
      expect(fs.realpathSync(skill.target)).toBe(path.join(rebuilt, 'skills', skill.name));
    }
  });

  it('returns terminal update JSON with the same released lock state visible on disk', async () => {
    const f = await registryFixture(false, { fullPackage: true });
    for (const args of [['check'], ['apply'], ['recover', '--target', '2.3.1']]) {
      const result = await f.cli(['update', ...args, '--json']);
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const data = JSON.parse(result.stdout).data;
      expect(fs.existsSync(f.paths.lock)).toBe(false);
      expect(data.locked).toBe(false);
      expect(data.locked).toBe(fs.existsSync(f.paths.lock));
    }
  });
});

describe('real npm reinstall over an existing managed installation', { timeout: realPackageTestTimeoutMs }, () => {
  it.each([
    ['upgrade', '2.3.1', []],
    ['same-version', '2.3.0', []],
    ['forced same-version', '2.3.0', ['--force']]
  ] as const)('re-registers its own Skill links through a real %s reinstall', async (_kind, version, flags) => {
    const f = await registryFixture(false, { fullPackage: true });
    const targets = [path.join(f.home, '.agents/skills/betty'), path.join(f.claudeHome, 'skills/betty')];
    const desired = path.join(f.paths.current, 'skills/betty'), marker = path.join(f.paths.store, 'before-reinstall');
    expect(readJson<Installation>(f.paths.receipt)!.skills.map((skill) => skill.target)).toEqual(targets);
    write(marker, 'only a replaced package directory loses this file\n');
    const result = await reinstall(f, version, flags);
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt).toMatchObject({ bootstrapVersion: version, cliOnly: false });
    expect(receipt.skills.map((skill) => skill.target)).toEqual(targets);
    const payload = digestTree(path.join(f.payload(version), 'skills/betty'));
    for (const skill of receipt.skills) {
      expect(fs.readlinkSync(skill.target)).toBe(desired);
      expect(fs.realpathSync(skill.target)).toBe(path.join(f.root, 'skills/betty'));
      expect(skill.digest).toBe(payload);
      expect(digestTree(skill.target)).toBe(payload);
      expect(backups(skill.target)).toEqual([]);
    }
    success(await f.cli(['--version', '--no-auto-update']), version);
  });

  it('re-registers its own Skill links through a real upgrade reinstall after an applied update', async () => {
    const f = await registryFixture(false, { fullPackage: true });
    const apply = await f.cli(['update', 'apply', '--json']);
    expect(apply.status, apply.stderr || apply.stdout).toBe(0);
    expect(JSON.parse(apply.stdout)).toMatchObject({ ok: true, command: 'update apply', data: { phase: 'updated', activeVersion: '2.3.1' } });
    expect(fs.realpathSync(f.paths.current).startsWith(`${f.paths.generations}${path.sep}`)).toBe(true);
    const targets = [path.join(f.home, '.agents/skills/betty'), path.join(f.claudeHome, 'skills/betty')];
    const desired = path.join(f.paths.current, 'skills/betty'), payload = digestTree(path.join(f.payload('2.3.1'), 'skills/betty'));
    const result = await reinstall(f, '2.3.1');
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(fs.realpathSync(f.paths.current)).toBe(f.root);
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt).toMatchObject({ bootstrapVersion: '2.3.1', cliOnly: false });
    expect(receipt.skills.map((skill) => skill.target)).toEqual(targets);
    for (const skill of receipt.skills) {
      expect(fs.readlinkSync(skill.target)).toBe(desired);
      expect(skill.digest).toBe(payload);
      expect(digestTree(skill.target)).toBe(payload);
      expect(backups(skill.target)).toEqual([]);
    }
    expect(fs.readdirSync(path.dirname(f.root)).filter((name) => name.startsWith('.betty-'))).toEqual([]);
    success(await f.cli(['--version', '--no-auto-update']), '2.3.1');
  });

  it.each(['install', 'update'] as const)('completes skill %s after a real CLI-only reinstall left its own Skill links unregistered', async (command) => {
    const f = await registryFixture(false, { fullPackage: true });
    const targets = [path.join(f.home, '.agents/skills/betty'), path.join(f.claudeHome, 'skills/betty')];
    const desired = path.join(f.paths.current, 'skills/betty');
    const payload = digestTree(path.join(f.payload('2.3.1'), 'skills/betty'));
    const cliOnly = await reinstall(f, '2.3.1', [], { BETTY_SKIP_AUTO_SKILL_INSTALL: '1' });
    expect(cliOnly.status, cliOnly.stderr || cliOnly.stdout).toBe(0);
    expect(readJson<Installation>(f.paths.receipt)).toMatchObject({ bootstrapVersion: '2.3.1', cliOnly: true, skills: [] });
    for (const target of targets) {
      expect(fs.readlinkSync(target)).toBe(desired);
      expect(digestTree(target)).toBe(payload);
    }
    const result = await f.cli(['skill', command, '--json']);
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, command: `skill ${command}`, data: command === 'install' ? { installed: true } : { updated: true } });
    const receipt = readJson<Installation>(f.paths.receipt)!;
    expect(receipt.cliOnly).toBe(false);
    expect(receipt.skills.map((skill) => skill.target)).toEqual(targets);
    for (const skill of receipt.skills) {
      expect(fs.readlinkSync(skill.target)).toBe(desired);
      expect(skill.digest).toBe(payload);
      expect(digestTree(skill.target)).toBe(payload);
      expect(backups(skill.target)).toEqual([]);
    }
  });

  it('still refuses a link into another installation root, and npm rolls the reinstall back', async () => {
    const f = await registryFixture(false, { fullPackage: true });
    const universal = path.join(f.home, '.agents/skills/betty'), claude = path.join(f.claudeHome, 'skills/betty');
    const otherRoot = path.join(f.temporary, 'other-prefix/lib/node_modules/@reunion-labs/betty');
    fs.mkdirSync(path.join(otherRoot, '.updates'), { recursive: true });
    fs.cpSync(path.join(f.payload('2.3.1'), 'skills'), path.join(otherRoot, 'skills'), { recursive: true });
    fs.symlinkSync(otherRoot, path.join(otherRoot, '.updates/current'), 'dir');
    const foreign = path.join(otherRoot, '.updates/current/skills/betty');
    fs.rmSync(universal);
    fs.symlinkSync(foreign, universal, 'dir');
    const receipt = fs.readFileSync(f.paths.receipt, 'utf8'), claudeLink = fs.readlinkSync(claude), foreignDigest = digestTree(foreign);
    expect(foreignDigest).toBe(digestTree(path.join(f.payload('2.3.1'), 'skills/betty')));
    const result = await reinstall(f, '2.3.1');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`Unmanaged Skill link: ${universal}`);
    expect(readJson<{ version: string }>(path.join(f.root, 'package.json'))?.version).toBe('2.3.0');
    expect(fs.readFileSync(f.paths.receipt, 'utf8')).toBe(receipt);
    expect(fs.readlinkSync(universal)).toBe(foreign);
    expect(digestTree(universal)).toBe(foreignDigest);
    expect(fs.readlinkSync(claude)).toBe(claudeLink);
    success(await f.cli(['--version', '--no-auto-update']), '2.3.0');
  });

  it.each(['the bootstrap package', 'an applied update'] as const)('refuses a real reinstall over Skill content edited through its own links under %s, and npm keeps the edit', async (state) => {
    const f = await registryFixture(false, { fullPackage: true });
    if (state === 'an applied update') {
      const apply = await f.cli(['update', 'apply', '--json']);
      expect(apply.status, apply.stderr || apply.stdout).toBe(0);
      expect(JSON.parse(apply.stdout)).toMatchObject({ ok: true, command: 'update apply', data: { phase: 'updated', activeVersion: '2.3.1' } });
    }
    const universal = path.join(f.home, '.agents/skills/betty'), claude = path.join(f.claudeHome, 'skills/betty');
    const active = fs.realpathSync(f.paths.current);
    expect(active === f.root).toBe(state === 'the bootstrap package');
    expect(fs.realpathSync(universal)).toBe(path.join(active, 'skills/betty'));
    fs.appendFileSync(path.join(universal, 'SKILL.md'), '\nmy local note\n');
    write(path.join(universal, 'my-notes.md'), 'notes kept beside the Skill\n');
    const receipt = fs.readFileSync(f.paths.receipt, 'utf8'), edited = digestTree(universal);
    const result = await reinstall(f, '2.3.1');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`Modified or unowned Skill content: ${universal}`);
    expect(result.stderr).toContain('moving the link does not keep them');
    expect(result.stderr).toContain('can discard edits made to it');
    expect(readJson<{ version: string }>(path.join(f.root, 'package.json'))?.version).toBe('2.3.0');
    expect(fs.readFileSync(f.paths.receipt, 'utf8')).toBe(receipt);
    expect(fs.realpathSync(f.paths.current)).toBe(active);
    for (const target of [universal, claude]) {
      expect(fs.realpathSync(target)).toBe(path.join(active, 'skills/betty'));
      expect(digestTree(target)).toBe(edited);
      expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toMatch(/\nmy local note\n$/);
      expect(fs.readFileSync(path.join(target, 'my-notes.md'), 'utf8')).toBe('notes kept beside the Skill\n');
      expect(backups(target)).toEqual([]);
    }
    expect(fs.readdirSync(path.dirname(f.root)).filter((name) => name.startsWith('.betty-'))).toEqual([]);
    success(await f.cli(['--version', '--no-auto-update']), state === 'an applied update' ? '2.3.1' : '2.3.0');
  });

  // The bootstrap package's own files (`f.root`, the npm-installed 2.3.0) never change across a background update:
  // only `.updates/current` switches. A plugin written for core 0.2.0 built its registrySchema and runtimeSchema
  // with zod 3 (the `z` of the core it was installed with); after the update to a zod 4 core, that plugin still
  // hands out a zod 3 schema, which adoptSchema (schema-check.ts) must keep accepting. This reproduces the bug
  // narrowly: it patches only the installed bootstrap's `dist/plugin-api.js` to re-export zod 3's `z`, never the
  // shared/cached fixture packages other cases in this file reuse.
  it('keeps a zod 3 plugin schema working across a background update to a zod 4 core', async () => {
    const f = await registryFixture(false, { fullPackage: true });
    const pluginApiFile = path.join(f.root, 'dist/plugin-api.js');
    const originalPluginApi = fs.readFileSync(pluginApiFile, 'utf8');
    expect(originalPluginApi).toContain("export { z } from 'zod';");
    fs.writeFileSync(pluginApiFile, originalPluginApi.replace("export { z } from 'zod';", "export { z } from 'zod/v3';"));

    const pluginFile = path.join(f.root, 'zod3-plugin.mjs');
    fs.writeFileSync(pluginFile, zod3PluginSource);
    const configuredPluginsYaml = pluginsConfigPath(f.env.BETTY_ROOT!);
    fs.mkdirSync(path.dirname(configuredPluginsYaml), { recursive: true });
    fs.writeFileSync(configuredPluginsYaml, YAML.stringify({ schema_version: 1, plugins: [{ module: pluginFile }] }));
    const businessesYaml = rootPaths(f.env.BETTY_ROOT!).businesses;
    const validBusinesses = { businesses: { shop: { repos: { web: { checkout: { type: 'zodplugin', profile: 'checkout' } } } } } };
    const invalidBusinesses = { businesses: { shop: { repos: { web: { checkout: { type: 'zodplugin', profile: '' } } } } } };
    fs.writeFileSync(businessesYaml, YAML.stringify(validBusinesses));

    const lsBefore = await f.cli(['ls', '--json', '--no-auto-update']);
    expect(lsBefore.status, lsBefore.stderr).toBe(0);
    const pluginsBefore = await f.cli(['plugins', 'list', '--json', '--no-auto-update']);
    expect(pluginsBefore.status, pluginsBefore.stderr).toBe(0);
    expect(JSON.parse(pluginsBefore.stdout).data.plugins).toContainEqual(expect.objectContaining({ name: 'zod3-plugin', status: 'loaded' }));

    fs.writeFileSync(businessesYaml, YAML.stringify(invalidBusinesses));
    const beforeError = await f.cli(['business', 'ls', '--json', '--no-auto-update']);
    expect(beforeError.status).not.toBe(0);
    fs.writeFileSync(businessesYaml, YAML.stringify(validBusinesses));

    // An ordinary command, with auto-update left on, lets the background update complete and switch the active version.
    success(await f.cli(['--version']), '2.3.0');
    await settled(f, 'updated');
    success(await f.cli(['--version', '--no-auto-update']), '2.3.1');

    const lsAfter = await f.cli(['ls', '--json', '--no-auto-update']);
    expect(lsAfter.status, lsAfter.stderr).toBe(0);
    const pluginsAfter = await f.cli(['plugins', 'list', '--json', '--no-auto-update']);
    expect(pluginsAfter.status, pluginsAfter.stderr).toBe(0);
    expect(JSON.parse(pluginsAfter.stdout).data.plugins).toContainEqual(expect.objectContaining({ name: 'zod3-plugin', status: 'loaded' }));

    fs.writeFileSync(businessesYaml, YAML.stringify(invalidBusinesses));
    const afterError = await f.cli(['business', 'ls', '--json', '--no-auto-update']);
    expect(afterError.status).toBe(beforeError.status);
    expect(afterError.stderr).toBe(beforeError.stderr);
  });
});
