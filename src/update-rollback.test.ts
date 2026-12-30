import fs from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliError } from './errors.js';
import type * as shell from './shell.js';
import * as store from './update-store.js';
import { atomicJson, digestTree, linkAtomic, readJson, registerManagedSkill, selectedRoot, type Installation } from './update-store.js';
import { acquireUpdateLock, configureUpdates, executeUpdate, updateLockMayEnd, updateStatus, type UpdateState } from './update.js';
import { executeRollback, ROLLBACK_LOCK_WAIT_MS } from './update-rollback.js';
import { fakeRunner, fixture, options, payload, state, write, type FakeRegistry, type Fixture } from './test-support/update-fixture.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const DEAD_PID = 2 ** 30;
const installRoot = 'node_modules/@reunion-labs/betty';
const detail = (f: Fixture) => fs.readFileSync(path.join(f.home, '.agents/skills/betty/references/detail.md'), 'utf8');
const receipt = (f: Fixture) => readJson<Installation>(f.paths.receipt)!;
const enabled = (f: Fixture) => readJson<{ enabled: boolean }>(f.paths.config)?.enabled !== false;

async function update(f: Fixture, version: string, settings: FakeRegistry = {}) {
  const result = await executeUpdate({ ...options(f), runner: fakeRunner(f, { versions: ['2.3.0', version], ...settings }) });
  expect(result, state(f).error).toMatchObject({ phase: 'updated', activeVersion: version });
  return selectedRoot(f.root);
}
/** The background check of a later command: it finds nothing newer and writes the state anew. */
async function check(f: Fixture, version: string) {
  expect(await executeUpdate({ ...options(f), runner: fakeRunner(f, { versions: [version] }), automatic: true })).toMatchObject({ phase: 'current' });
}
/** What an earlier release leaves: it writes no record of the generation before. */
function asEarlierRelease(f: Fixture) { fs.rmSync(f.paths.previous); }

async function refusal(run: Promise<unknown>): Promise<CliError> {
  return run.then((value) => { throw new Error(`expected a failure, got ${JSON.stringify(value)}`); }, (error: CliError) => error);
}
/** Every file, link and content of the update store. */
function snapshot(f: Fixture): string {
  const entries = (fs.readdirSync(f.paths.store, { recursive: true }) as string[]).sort();
  return entries.map((entry) => {
    const file = path.join(f.paths.store, entry), stat = fs.lstatSync(file);
    return `${entry} ${stat.isSymbolicLink() ? fs.readlinkSync(file) : stat.isFile() ? fs.readFileSync(file, 'utf8') : ''}`;
  }).join('\n');
}
function valid(command: string, data: unknown): void {
  const schema = readJson(path.join(store.packageRoot(), 'docs/json-schemas/update-result.schema.json'))!, validate = new Ajv2020({ allErrors: true }).compile(schema);
  expect(validate(JSON.parse(JSON.stringify({ ok: true, command, data }))), JSON.stringify(validate.errors)).toBe(true);
}
function expectWentBack(f: Fixture, version: string, root: string): void {
  expect(selectedRoot(f.root)).toBe(root);
  expect(enabled(f)).toBe(false);
  expect(state(f)).toMatchObject({ phase: 'updated', targetVersion: version, nextRoot: root, failures: 0, retryAfter: 0 });
  store.verifyManagedSkills(receipt(f), root);
  expect(detail(f)).toBe(`resource ${version}\n`);
  expect(fs.existsSync(f.paths.lock)).toBe(false);
}

describe('update rollback', () => {
  it('goes back to the npm-installed version after later checks have written the state anew, without the network', async () => {
    const f = fixture();
    const updated = await update(f, '2.4.0');
    for (let index = 0; index < 2; index++) await check(f, '2.4.0');
    expect(state(f)).not.toHaveProperty('previousRoot');
    const calls: string[][] = [];
    const delegate = fakeRunner(f);
    const runner: typeof shell.runBounded = async (command, args, settings) => { calls.push(args); return delegate(command, args, settings); };
    const result = await executeRollback({ ...options(f), runner });
    expect(result).toMatchObject({
      phase: 'rolled-back', activeVersion: '2.3.0', executionRoot: f.root, enabled: false, configuredEnabled: false, dryRun: false, locked: false,
      rollback: { fromVersion: '2.4.0', toVersion: '2.3.0', runtimeVerified: true, notice: expect.stringMatching(/^Automatic updates are off,.*`betty update config enable --json`/) }
    });
    expect(calls).toEqual([[path.join(f.root, 'dist/index.js'), '--version']]);
    expectWentBack(f, '2.3.0', f.root);
    expect(fs.existsSync(updated)).toBe(true);
    valid('update rollback', result);
    valid('update status', updateStatus(options(f)));
  });

  it('goes back one version, not to the first one, and runs the CLI of that version itself', async () => {
    const f = fixture();
    const middle = await update(f, '2.4.0');
    await update(f, '2.5.0');
    expect(await executeRollback(options(f))).toMatchObject({ activeVersion: '2.4.0', rollback: { fromVersion: '2.5.0', toVersion: '2.4.0', runtimeVerified: true } });
    expectWentBack(f, '2.4.0', middle);
  });

  it('goes back only once, also after a later check, and again after the next update', async () => {
    const f = fixture();
    await update(f, '2.4.0');
    await executeRollback(options(f));
    for (let index = 0; index < 2; index++) {
      const before = snapshot(f);
      const error = await refusal(executeRollback(options(f)));
      expect(error).toMatchObject({ code: 'VALIDATION_ERROR', exitCode: 1, details: { activeVersion: '2.3.0' },
        message: 'This installation already went back from its last update: betty is at 2.3.0, and a rollback goes back only once.',
        hint: expect.stringContaining('`betty update config disable --json` and then `betty update apply --target <version> --json`') });
      expect(snapshot(f)).toBe(before);
      expect(await executeUpdate({ ...options(f), runner: fakeRunner(f, { versions: ['2.3.0'] }) })).toMatchObject({ phase: 'current' });
    }
    configureUpdates(true, options(f));
    await update(f, '2.4.0');
    expect(state(f)).not.toHaveProperty('rollback');
    expect(await executeRollback(options(f))).toMatchObject({ activeVersion: '2.3.0' });
  });

  it('goes to the version before the selected one after a newer update failed', async () => {
    const f = fixture();
    const active = await update(f, '2.4.0');
    expect(await executeUpdate({ ...options(f), runner: fakeRunner(f, { versions: ['2.5.0'], executionVersion: 'broken' }) })).toMatchObject({ phase: 'failed' });
    expect(state(f)).toMatchObject({ previousRoot: active });
    expect(await executeRollback(options(f))).toMatchObject({ activeVersion: '2.3.0', rollback: { fromVersion: '2.4.0' } });
  });

  it('refuses when no earlier version is recorded or it is no longer on the disk', async () => {
    const f = fixture();
    for (const dryRun of [true, false]) {
      expect(await refusal(executeRollback({ ...options(f), dryRun }))).toMatchObject({ code: 'VALIDATION_ERROR', message: 'No earlier version is recorded on this disk: betty is at 2.3.0.', details: { activeVersion: '2.3.0' } });
    }
    const middle = await update(f, '2.4.0');
    const active = await update(f, '2.5.0');
    fs.rmSync(middle, { recursive: true });
    const error = await refusal(executeRollback(options(f)));
    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message: `The version before the last update is no longer on this disk (${middle}): betty is at 2.5.0.`, hint: expect.stringContaining('update apply --target <version>') });
    expect(selectedRoot(f.root)).toBe(active);
    expect(enabled(f)).toBe(true);
  });

  it('says that the version cannot be read, and leaves it out, when the package.json of the selected one is damaged', async () => {
    const f = fixture();
    write(path.join(f.paths.generations, `x/${installRoot}/package.json`), '{');
    linkAtomic(path.join(f.paths.generations, `x/${installRoot}`), f.paths.current);
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ message: expect.stringContaining('betty is at a version that cannot be read'), details: { activeVersion: null } });
    const other = fixture();
    write(path.join(await update(other, '2.4.0'), 'package.json'), '{');
    expect(await executeRollback(options(other))).toMatchObject({ activeVersion: '2.3.0', rollback: { fromVersion: null, toVersion: '2.3.0' } });
  });

  it('only reads for --dry-run and under BETTY_READ_ONLY', async () => {
    const f = fixture();
    await update(f, '2.4.0');
    const before = snapshot(f), runner = fakeRunner(f);
    const planned = { phase: 'planned', dryRun: true, enabled: true, activeVersion: '2.4.0', rollback: { fromVersion: '2.4.0', toVersion: '2.3.0', runtimeVerified: true, notice: expect.stringContaining('also turns automatic updates off') } };
    expect(await executeRollback({ ...options(f), runner, dryRun: true })).toMatchObject(planned);
    vi.stubEnv('BETTY_READ_ONLY', '1');
    expect(await executeRollback({ ...options(f), runner })).toMatchObject({ ...planned, enabled: false });
    expect(runner).not.toHaveBeenCalled();
    expect(snapshot(f)).toBe(before);
  });

  it('has nothing to do for a copy that the updater does not manage, also when it stops being managed before the lock', async () => {
    expect(await executeRollback()).toMatchObject({ supported: false, phase: 'unsupported' });
    const f = fixture();
    await update(f, '2.4.0');
    const mkdir = fs.mkdirSync;
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((directory: fs.PathLike, settings?: fs.MakeDirectoryOptions) => {
      const made = mkdir(directory, settings);
      if (String(directory) === f.paths.lock) fs.rmSync(f.paths.receipt, { force: true });
      return made;
    }) as typeof fs.mkdirSync);
    expect(await executeRollback(options(f))).toMatchObject({ supported: false, phase: 'unsupported' });
    expect(fs.existsSync(f.paths.lock)).toBe(false);
  });
});

describe('update rollback of what earlier releases left', () => {
  it('reads the earlier version from the state of the switch, and a check of this release keeps it', async () => {
    for (const checks of [0, 2]) {
      const f = fixture();
      await update(f, '2.4.0');
      asEarlierRelease(f);
      for (let index = 0; index < checks; index++) await check(f, '2.4.0');
      // npm installed this version, so nothing has the digest of its files.
      expect(await executeRollback(options(f))).toMatchObject({ activeVersion: '2.3.0', rollback: { runtimeVerified: false } });
      expectWentBack(f, '2.3.0', f.root);
      expect(await refusal(executeRollback(options(f)))).toMatchObject({ message: expect.stringContaining('already went back') });
    }
  });

  it('still knows the earlier version after update recover of an earlier bootstrap dropped the unknown state', async () => {
    const f = fixture();
    await update(f, '2.4.0');
    atomicJson(f.paths.state, { phase: 'current', checkedAt: 1, failures: 0, retryAfter: 0 });
    expect(await executeRollback(options(f))).toMatchObject({ activeVersion: '2.3.0' });
  });

  it('finds the switch in the event log when update recover of an earlier bootstrap wrote the state anew before a check of this release', async () => {
    const f = fixture();
    const middle = await update(f, '2.4.0');
    const forget = () => { asEarlierRelease(f); atomicJson(f.paths.state, { phase: 'current', checkedAt: 1, failures: 0, retryAfter: 0 }); };
    forget();
    // A failed update to another generation, which is logged after the switch, is not the switch.
    expect(await executeUpdate({ ...options(f), runner: fakeRunner(f, { versions: ['2.5.0'], executionVersion: 'broken' }) })).toMatchObject({ phase: 'failed' });
    fs.rmSync(f.paths.previous, { force: true });
    expect(await executeRollback({ ...options(f), dryRun: true })).toMatchObject({ rollback: { fromVersion: '2.4.0', toVersion: '2.3.0', runtimeVerified: false } });
    expect(await executeRollback(options(f))).toMatchObject({ phase: 'rolled-back', activeVersion: '2.3.0' });
    expectWentBack(f, '2.3.0', f.root);
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ message: expect.stringContaining('already went back') });

    // The rollback to a version is the last switch to it, so the update to it before does not count: it goes back only once.
    configureUpdates(true, options(f));
    const again = await update(f, '2.4.0');
    await update(f, '2.5.0');
    expect(await executeRollback(options(f))).toMatchObject({ activeVersion: '2.4.0', executionRoot: again });
    forget();
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ code: 'VALIDATION_ERROR', message: 'No earlier version is recorded on this disk: betty is at 2.4.0.' });
    expect(again).not.toBe(middle);
  });

  it('does not go to a version that only the event log still has', async () => {
    const f = fixture();
    const middle = await update(f, '2.4.0'), active = await update(f, '2.5.0');
    asEarlierRelease(f);
    atomicJson(f.paths.state, { phase: 'current', checkedAt: 1, failures: 0, retryAfter: 0 });
    fs.rmSync(middle, { recursive: true });
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ code: 'VALIDATION_ERROR', message: `The version before the last update is no longer on this disk (${middle}): betty is at 2.5.0.` });
    fs.rmSync(f.paths.log);
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ message: 'No earlier version is recorded on this disk: betty is at 2.5.0.' });
    expect(selectedRoot(f.root)).toBe(active);
  });

  it('takes the digests of an earlier generation from the event log', async () => {
    const f = fixture();
    const middle = await update(f, '2.4.0');
    await update(f, '2.5.0');
    asEarlierRelease(f);
    const log = fs.readFileSync(f.paths.log, 'utf8');
    expect(await executeRollback({ ...options(f), dryRun: true })).toMatchObject({ rollback: { toVersion: '2.4.0', runtimeVerified: true } });
    // A line that a crash cut off is passed over.
    fs.appendFileSync(f.paths.log, `{"phase":"updated","nextRoot":${JSON.stringify(middle)}`);
    expect(await executeRollback({ ...options(f), dryRun: true })).toMatchObject({ rollback: { runtimeVerified: true } });
    write(path.join(middle, 'dist/launcher.js'), '// changed\n');
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ code: 'UPDATE_FAILED', message: expect.stringContaining('The files of 2.4.0 have changed') });
    write(path.join(middle, 'dist/launcher.js'), '// launcher\n');
    // The oldest releases logged only the digest of `dist`. Without a log nothing is known.
    write(f.paths.log, log.split('\n').map((line) => line.replace(/,"bundledRuntimeDigest":\{[^}]*\}/, '')).join('\n'));
    expect(await executeRollback({ ...options(f), dryRun: true })).toMatchObject({ rollback: { runtimeVerified: true } });
    write(path.join(middle, 'dist/launcher.js'), '// changed\n');
    expect(await refusal(executeRollback({ ...options(f), dryRun: true }))).toMatchObject({ code: 'UPDATE_FAILED', message: expect.stringContaining('The files of 2.4.0 have changed') });
    fs.rmSync(f.paths.log);
    expect(await executeRollback({ ...options(f), dryRun: true })).toMatchObject({ rollback: { runtimeVerified: false } });
  });

  it('says that the earlier version is gone when it was removed before this release recorded it', async () => {
    const f = fixture();
    const middle = await update(f, '2.4.0');
    await update(f, '2.5.0');
    asEarlierRelease(f);
    fs.rmSync(middle, { recursive: true });
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ message: expect.stringContaining('no longer on this disk') });
  });

  it('uses the state when the record is unreadable, and updates when it cannot be written', async () => {
    const f = fixture();
    fs.mkdirSync(f.paths.previous);
    await update(f, '2.4.0');
    expect(await executeRollback({ ...options(f), dryRun: true })).toMatchObject({ rollback: { toVersion: '2.3.0' } });
    fs.rmdirSync(f.paths.previous);
    write(f.paths.previous, '{');
    expect(await executeRollback(options(f))).toMatchObject({ activeVersion: '2.3.0' });
  });
});

describe('update rollback after a repair of the same version', () => {
  it.each(['dist/index.js', 'package.json'])('goes to the version before a copy with a damaged %s, not to that copy', async (file) => {
    const f = fixture();
    const damaged = await update(f, '2.4.0');
    fs.rmSync(path.join(damaged, file));
    expect(await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true, version: '2.4.0' })).toMatchObject({ phase: 'updated' });
    expect(selectedRoot(f.root)).not.toBe(damaged);
    expect(await executeRollback(options(f))).toMatchObject({ activeVersion: '2.3.0', executionRoot: f.root, rollback: { fromVersion: '2.4.0', runtimeVerified: true } });
  });

  it('has nothing to go back to when the first version was replaced by a fresh copy', async () => {
    const f = fixture();
    expect(await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true, version: '2.3.0' })).toMatchObject({ phase: 'updated' });
    expect(selectedRoot(f.root)).not.toBe(f.root);
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ message: expect.stringContaining('No earlier version is recorded') });
    asEarlierRelease(f);
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ message: expect.stringContaining('No earlier version is recorded') });
  });
});

describe('the checks of update rollback', () => {
  /** 2.4.0 is selected and `middle` holds 2.3.5, a generation with a bundled package. */
  async function twoUpdates() {
    const f = fixture();
    const middle = await update(f, '2.3.5', { install: (root) => {
      const pkg = readJson<Record<string, unknown>>(path.join(root, 'package.json'))!;
      atomicJson(path.join(root, 'package.json'), { ...pkg, bundleDependencies: ['inner'] });
      write(path.join(root, 'node_modules/inner/index.js'), '// bundled\n');
    } });
    const active = await update(f, '2.4.0');
    return { f, middle, active };
  }
  it.each([
    ['its dist changed', 'The files of 2.3.5 have changed', (middle: string) => write(path.join(middle, 'dist/launcher.js'), '// changed\n')],
    ['a bundled package changed', 'The files of 2.3.5 have changed', (middle: string) => write(path.join(middle, 'node_modules/inner/index.js'), '// changed\n')],
    ['its package.json has another version', 'identity/version/bin readback mismatch', (middle: string) => payload(middle, '2.3.6')],
    ['its package.json is gone', 'identity/version/bin readback mismatch', (middle: string) => fs.rmSync(path.join(middle, 'package.json'))],
    ['its Skill was edited', 'Modified Skill content', (middle: string) => write(path.join(middle, 'skills/betty/references/detail.md'), 'edited\n')],
    ['the selected Skill was edited', 'Modified Skill content', (_middle: string, f: Fixture) => write(path.join(f.home, '.agents/skills/betty/references/detail.md'), 'edited by the user\n')]
  ] as const)('changes nothing when %s, for --dry-run as well', async (_label, reason, change) => {
    const { f, middle, active } = await twoUpdates();
    change(middle, f);
    const before = snapshot(f), runner = fakeRunner(f);
    for (const dryRun of [true, false]) {
      const error = await refusal(executeRollback({ ...options(f), runner, dryRun }));
      expect(error).toMatchObject({ code: 'UPDATE_FAILED', exitCode: 1, message: expect.stringContaining(reason), hint: expect.stringContaining('update apply --target <version>'), details: { result: { phase: 'failed', activeVersion: '2.4.0', locked: false, enabled: true } } });
    }
    expect(runner).not.toHaveBeenCalled();
    expect(snapshot(f)).toBe(before);
    expect(selectedRoot(f.root)).toBe(active);
  });

  it.each([
    ['reports another version', { stdout: '9.9.9', stderr: '', status: 0 }],
    ['fails', { stdout: '2.3.5', stderr: 'boom', status: 1 }]
  ])('changes nothing when the CLI of the earlier version %s', async (_label, answer) => {
    const { f } = await twoUpdates(), before = snapshot(f);
    expect(await refusal(executeRollback({ ...options(f), runner: async () => answer }))).toMatchObject({ code: 'UPDATE_FAILED', message: expect.stringContaining('The CLI of 2.3.5 does not run or reports another version') });
    expect(snapshot(f)).toBe(before);
  });

  it('looks at the pointer and the selected Skill again after it ran the earlier CLI', async () => {
    const { f, middle, active } = await twoUpdates();
    const run = (before: () => void) => refusal(executeRollback({ ...options(f), runner: fakeRunner(f, { before }) }));
    expect(await run(() => linkAtomic(middle, f.paths.current))).toMatchObject({ message: expect.stringContaining('Active version changed') });
    linkAtomic(active, f.paths.current);
    expect(await run(() => write(path.join(active, 'skills/betty/references/detail.md'), 'edited meanwhile\n'))).toMatchObject({ message: expect.stringContaining('Modified Skill content') });
    expect(enabled(f)).toBe(true);
  });

  it('keeps the Skills that were registered after the update', async () => {
    const f = fixture(false);
    const active = await update(f, '2.4.0');
    const target = path.join(f.home, '.agents/skills/betty');
    fs.cpSync(path.join(active, 'skills/betty'), target, { recursive: true });
    registerManagedSkill('betty', f.root, f.home, undefined, ['codex']);
    await executeRollback(options(f));
    expectWentBack(f, '2.3.0', f.root);
    expect(receipt(f)).toMatchObject({ cliOnly: false, skills: [{ name: 'betty', target, digest: digestTree(path.join(f.root, 'skills/betty')) }] });
  });
});

describe('the lock of update rollback', () => {
  it('is waited for, and got when the other update releases it', async () => {
    const f = fixture();
    await update(f, '2.4.0');
    const release = acquireUpdateLock(f.root)!, before = snapshot(f);
    let settled = false;
    const rollback = executeRollback(options(f)).finally(() => { settled = true; });
    await new Promise((resolve) => { setTimeout(resolve, 400); });
    expect(settled).toBe(false);
    expect(snapshot(f)).toBe(before);
    release();
    expect(await rollback).toMatchObject({ phase: 'rolled-back', activeVersion: '2.3.0', locked: false });
    expectWentBack(f, '2.3.0', f.root);
  });

  /** Starts a rollback while an update to 2.5.0 holds the lock, and lets that one finish. */
  async function duringUpdate(f: Fixture, settings: FakeRegistry = {}) {
    let installing!: () => void, resume!: () => void;
    const started = new Promise<void>((resolve) => { installing = resolve; }), gate = new Promise<void>((resolve) => { resume = resolve; });
    const other = executeUpdate({ ...options(f), automatic: true, runner: fakeRunner(f, { versions: ['2.5.0'], before: async (args) => { if (args[1] === 'install') { installing(); await gate; } }, ...settings }) });
    await started;
    const runner = fakeRunner(f), rollback = executeRollback({ ...options(f), runner }).then((value) => ({ value }), (error: CliError) => ({ error }));
    resume();
    return { other: await other, rollback: await rollback as { value?: unknown; error?: CliError }, runner };
  }

  it('stops when the other update selected another version meanwhile, and a second rollback leaves that one', async () => {
    const f = fixture();
    const middle = await update(f, '2.4.0');
    // What the other update leaves is what counts: after it there is not one more write.
    let left = '';
    const release = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation((file, settings) => { release(file, settings); if (file === f.paths.lock) left ||= snapshot(f); });
    const { other, rollback, runner } = await duringUpdate(f);
    vi.restoreAllMocks();
    expect(other).toMatchObject({ phase: 'updated', activeVersion: '2.5.0' });
    expect(rollback.error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2,
      message: 'Another command switched from 2.4.0 to 2.5.0 while this one waited for the lock. Nothing was changed.',
      hint: 'See first whether 2.5.0 works. To leave 2.5.0 as well, run `betty update rollback --json` again: it then goes back to 2.4.0.' });
    // Neither a lock to wait for nor something to retry: a caller that retries by itself would remove the version with the fix.
    expect(rollback.error!.details).toEqual({ activeVersionBefore: '2.4.0', activeVersion: '2.5.0' });
    expect(runner).not.toHaveBeenCalled();
    expect(snapshot(f)).toBe(left);
    expect(enabled(f)).toBe(true);
    expect(fs.existsSync(f.paths.lock)).toBe(false);
    expect(await executeRollback(options(f))).toMatchObject({ phase: 'rolled-back', activeVersion: '2.4.0', rollback: { fromVersion: '2.5.0', toVersion: '2.4.0' } });
    expectWentBack(f, '2.4.0', middle);
  });

  it('goes back as asked when the other update failed and selected nothing', async () => {
    const f = fixture();
    await update(f, '2.4.0');
    const { other, rollback } = await duringUpdate(f, { executionVersion: 'broken' });
    expect(other).toMatchObject({ phase: 'failed', activeVersion: '2.4.0' });
    expect(rollback.value).toMatchObject({ phase: 'rolled-back', activeVersion: '2.3.0' });
    expectWentBack(f, '2.3.0', f.root);
  });

  it('says why a second rollback would not work when the other command was a rollback, and names no version that cannot be read', async () => {
    const f = fixture();
    await update(f, '2.4.0');
    const both = await Promise.allSettled([executeRollback(options(f)), executeRollback(options(f))]);
    expect(both[0]).toMatchObject({ status: 'fulfilled', value: { phase: 'rolled-back' } });
    expect(both[1]).toMatchObject({ status: 'rejected', reason: { code: 'BLOCKING_STATE', message: expect.stringContaining('switched from 2.4.0 to 2.3.0'),
      hint: expect.stringMatching(/^See first whether 2\.3\.0 works\. A rollback from there is not possible: This installation already went back/), details: { activeVersionBefore: '2.4.0', activeVersion: '2.3.0' } } });

    const other = fixture();
    const active = await update(other, '2.4.0'), broken = path.join(other.paths.generations, `x/${installRoot}`);
    for (const root of [active, broken]) write(path.join(root, 'package.json'), '{');
    const release = acquireUpdateLock(other.root)!, rollback = refusal(executeRollback(options(other)));
    linkAtomic(broken, other.paths.current);
    release();
    expect(await rollback).toMatchObject({ message: expect.stringContaining('from a version that cannot be read to a version that cannot be read'), details: { activeVersionBefore: null, activeVersion: null } });
  });

  it('hides neither a rollback that was made nor the reason of a failed one when it cannot be released', async () => {
    const stuck = (f: Fixture) => {
      const remove = fs.rmSync;
      vi.spyOn(fs, 'rmSync').mockImplementation((file, settings) => { if (file === f.paths.lock) throw new Error('EACCES: permission denied'); remove(file, settings); });
    };
    const f = fixture();
    await update(f, '2.4.0');
    stuck(f);
    const result = await executeRollback(options(f));
    vi.restoreAllMocks();
    expect(result).toMatchObject({ phase: 'rolled-back', activeVersion: '2.3.0', enabled: false, locked: true, rollback: { fromVersion: '2.4.0', toVersion: '2.3.0', runtimeVerified: true,
      notice: expect.stringMatching(/^Automatic updates are off, .* The rollback is complete, but its lock could not be released: EACCES: permission denied\. Resolve that\. .* delete .*lock\.$/) } });
    valid('update rollback', result);
    fs.rmSync(f.paths.lock, { recursive: true });
    expectWentBack(f, '2.3.0', f.root);

    const failed = fixture();
    await update(failed, '2.4.0');
    write(path.join(failed.root, 'skills/betty/references/detail.md'), 'edited\n');
    stuck(failed);
    expect(await refusal(executeRollback(options(failed)))).toMatchObject({ code: 'UPDATE_FAILED', message: expect.stringContaining('Modified Skill content'), details: { result: { activeVersion: '2.4.0', locked: true, enabled: true } } });
    vi.restoreAllMocks();

    // The installation is not managed any more when the lock is got: nothing was done that the error could hide.
    const gone = fixture();
    await update(gone, '2.4.0');
    const release = acquireUpdateLock(gone.root)!, rollback = refusal(executeRollback(options(gone)));
    fs.rmSync(gone.paths.receipt);
    release();
    stuck(gone);
    expect(await rollback).toMatchObject({ code: 'UPDATE_FAILED', message: 'The rollback did not complete: EACCES: permission denied' });
  });

  it('ends the wait after 15 seconds', async () => {
    const f = fixture();
    await update(f, '2.4.0');
    const release = acquireUpdateLock(f.root)!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let error: CliError | undefined;
    const rollback = refusal(executeRollback(options(f))).then((value) => { error = value; });
    expect(ROLLBACK_LOCK_WAIT_MS).toBe(15_000);
    await vi.advanceTimersByTimeAsync(14_900);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(100);
    await rollback;
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { subcode: 'lock-held', retryable: true } });
    release();
  });

  it('fails the rollback when it is held to the end of the wait, unlike apply; --dry-run does not wait', async () => {
    const f = fixture();
    await update(f, '2.4.0');
    const release = acquireUpdateLock(f.root)!, before = snapshot(f);
    const error = await refusal(executeRollback({ ...options(f), lockWaitMs: 300 }));
    expect(error).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, details: { subcode: 'lock-held', retryable: true, lockDir: f.paths.lock }, hint: expect.stringContaining('when that update has finished') });
    expect(snapshot(f)).toBe(before);
    const started = Date.now();
    expect(await executeRollback({ ...options(f), dryRun: true })).toMatchObject({ phase: 'planned', locked: true });
    expect(Date.now() - started).toBeLessThan(ROLLBACK_LOCK_WAIT_MS / 2);
    release();
    expect(await executeRollback(options(f))).toMatchObject({ phase: 'rolled-back' });
  });

  it('is neither waited for nor worth a retry when nothing says who holds it', async () => {
    const f = fixture();
    await update(f, '2.4.0');
    fs.mkdirSync(f.paths.lock);
    const started = Date.now();
    for (const owner of [undefined, '{', '{}', 'null']) {
      if (owner !== undefined) write(path.join(f.paths.lock, 'owner.json'), owner);
      expect(await refusal(executeRollback(options(f)))).toMatchObject({ code: 'BLOCKING_STATE', details: { subcode: 'lock-held', retryable: false }, hint: expect.stringContaining('`betty update recover --json` takes it over') });
    }
    expect(Date.now() - started).toBeLessThan(ROLLBACK_LOCK_WAIT_MS / 2);
    // It is looked at twice, because a lock that is just being taken or released has no owner either.
    const rollback = executeRollback(options(f));
    fs.rmSync(f.paths.lock, { recursive: true });
    expect(updateLockMayEnd(f.root)).toBe(true);
    expect(await rollback).toMatchObject({ phase: 'rolled-back' });
  });

  it('takes over the lock of a process that is gone', async () => {
    const f = fixture();
    await update(f, '2.4.0');
    acquireUpdateLock(f.root);
    const owner = path.join(f.paths.lock, 'owner.json');
    atomicJson(owner, { ...readJson<object>(owner), pid: DEAD_PID });
    expect(await executeRollback(options(f))).toMatchObject({ phase: 'rolled-back', locked: false });
  });
});

describe('an update rollback that does not get to its end', () => {
  const WRITES = ['writeFileSync', 'appendFileSync', 'renameSync', 'symlinkSync', 'mkdirSync', 'rmSync'] as const;
  type Writes = Record<(typeof WRITES)[number], (...args: unknown[]) => unknown>;
  /** Runs a rollback whose process dies after `steps` changes of the disk: every later one fails. Returns how many there were. */
  async function diesAfter(f: Fixture, steps: number, observe: () => void = () => undefined): Promise<number> {
    let done = 0;
    for (const name of WRITES) {
      const original = (fs as unknown as Writes)[name];
      vi.spyOn(fs as unknown as Writes, name).mockImplementation((...args) => {
        if (done >= steps) throw new Error('the process is dead');
        const value = original.apply(fs, args);
        done += 1;
        observe();
        return value;
      });
    }
    await executeRollback(options(f)).catch(() => undefined);
    vi.restoreAllMocks();
    // The lock of the dead process.
    const owner = path.join(f.paths.lock, 'owner.json');
    if (fs.existsSync(owner)) atomicJson(owner, { ...readJson<object>(owner), pid: DEAD_PID });
    else fs.rmSync(f.paths.lock, { recursive: true, force: true });
    return done;
  }

  it('never leaves the earlier version selected with automatic updates on, and update recover or a second rollback finishes it', async () => {
    const complete = fixture();
    await update(complete, '2.4.0');
    const total = await diesAfter(complete, Infinity, () => {
      if (selectedRoot(complete.root) === complete.root) expect(enabled(complete)).toBe(false);
    });
    expectWentBack(complete, '2.3.0', complete.root);
    const outcomes = new Set<string>();
    for (let steps = 0; steps < total; steps++) {
      for (const resume of ['recover', 'rollback'] as const) {
        const f = fixture();
        const active = await update(f, '2.4.0');
        await diesAfter(f, steps);
        const switched = selectedRoot(f.root) === f.root, journaled = state(f).rollback !== undefined, committed = state(f).phase === 'updated';
        outcomes.add(`${switched ? 'switched' : 'not switched'}, ${journaled ? 'journal' : 'no journal'}`);
        if (switched) expect(enabled(f), `${steps}`).toBe(false);
        else expect(selectedRoot(f.root)).toBe(active);
        if (resume === 'recover') {
          const result = await executeUpdate({ ...options(f), runner: fakeRunner(f, { versions: ['2.3.0', '2.4.0'] }), recover: true });
          // Without the journal the rollback has not begun: recover does what it always does and stays at 2.4.0.
          if (!journaled) expect(result, `${steps}`).toMatchObject({ phase: 'current', activeVersion: '2.4.0' });
          // After a complete one it is an update like any other, which the user asked for; updates stay off.
          else expect(result, `${steps}`).toMatchObject({ phase: 'updated', activeVersion: committed ? '2.4.0' : '2.3.0', enabled: false });
          if (journaled) continue;
        }
        if (switched && !committed) {
          expect(await refusal(executeRollback(options(f)))).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('interrupted after its switch'), hint: expect.stringContaining('`betty update recover --json`') });
          expect(await executeUpdate({ ...options(f), runner: fakeRunner(f) })).toMatchObject({ phase: 'failed' });
          await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true });
        } else if (!switched) await executeRollback(options(f));
        expect(selectedRoot(f.root), `${steps}`).toBe(f.root);
        expect(enabled(f)).toBe(false);
        store.verifyManagedSkills(receipt(f), f.root);
      }
    }
    expect([...outcomes].sort()).toEqual(['not switched, journal', 'not switched, no journal', 'switched, journal']);
  });

  /** A rollback that stopped right before its switch. */
  async function stoppedBeforeSwitch() {
    const f = fixture();
    const active = await update(f, '2.4.0');
    vi.spyOn(store, 'linkAtomic').mockImplementationOnce(() => { throw new Error('no space left'); });
    const error = await refusal(executeRollback(options(f)));
    return { f, active, error };
  }

  it('turns updates off again when recover finishes a rollback after they were turned on', async () => {
    const { f } = await stoppedBeforeSwitch();
    configureUpdates(true, options(f));
    const result = await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true });
    // The user may have run it for another reason, so it says what it did, and that updates are off.
    expect(result).toMatchObject({ phase: 'updated', activeVersion: '2.3.0', enabled: false });
    expect(result).toHaveProperty('rollback', { fromVersion: '2.4.0', toVersion: '2.3.0', notice: 'Automatic updates are off, because the next command would install the newer version again. Turn them on again with `betty update config enable --json`.' });
    valid('update recover', result);
    expectWentBack(f, '2.3.0', f.root);
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ message: expect.stringContaining('already went back') });
  });

  it('is finished by recover also after an automatic update that chose a newer version failed', async () => {
    const { f, active } = await stoppedBeforeSwitch();
    const later = { ...options(f), now: () => Date.now() + 60_000 };
    expect(await executeUpdate({ ...later, automatic: true, runner: fakeRunner(f, { versions: ['2.5.0'], metadata: { os: ['plan9'] } }) })).toMatchObject({ phase: 'failed', activeVersion: '2.4.0' });
    // The state still names the generation to go back to, and so its version and not 2.5.0.
    expect(state(f)).toMatchObject({ phase: 'failed', error: 'Candidate package OS/CPU is incompatible.', failures: 2, previousRoot: active, nextRoot: f.root, targetVersion: '2.3.0' });
    expect(await executeUpdate({ ...later, recover: true, runner: fakeRunner(f) })).toMatchObject({ phase: 'updated', activeVersion: '2.3.0', rollback: { toVersion: '2.3.0' } });
    expectWentBack(f, '2.3.0', f.root);
  });

  it('is not said to have turned updates off when they were turned on after its switch', async () => {
    const f = fixture();
    write(path.join(await update(f, '2.4.0'), 'package.json'), '{');
    const link = store.linkAtomic, json = store.atomicJson;
    let links = 0;
    vi.spyOn(store, 'linkAtomic').mockImplementation((target, file) => { if (++links > 1) throw new Error('disk failure'); link(target, file); });
    vi.spyOn(store, 'atomicJson').mockImplementation((file, value) => { if (file === f.paths.receipt) throw new Error('receipt cannot be written'); json(file, value); });
    await refusal(executeRollback(options(f)));
    vi.restoreAllMocks();
    configureUpdates(true, options(f));
    const result = await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true });
    expect(result).toMatchObject({ phase: 'updated', activeVersion: '2.3.0', enabled: true });
    expect(result).toHaveProperty('rollback', { fromVersion: null, toVersion: '2.3.0' });
    valid('update recover', result);
  });

  it('does not count for the update after it, although an earlier release copies its mark into the state of that one', async () => {
    const { f, active } = await stoppedBeforeSwitch();
    const mark = state(f).rollback;
    await update(f, '2.5.0');
    asEarlierRelease(f);
    atomicJson(f.paths.state, { ...state(f), rollback: mark });
    expect(await executeRollback(options(f))).toMatchObject({ phase: 'rolled-back', activeVersion: '2.4.0', executionRoot: active, rollback: { fromVersion: '2.5.0' } });
  });

  it.each([
    ['its files', (f: Fixture) => write(path.join(f.root, 'dist/launcher.js'), '// changed\n')],
    ['its Skill', (f: Fixture) => write(path.join(f.root, 'skills/betty/references/detail.md'), 'edited\n')]
  ])('does not switch in recover when the earlier version changed %s meanwhile', async (_label, change) => {
    const { f, active } = await stoppedBeforeSwitch();
    change(f);
    expect(await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true })).toMatchObject({ phase: 'failed', activeVersion: '2.4.0' });
    expect(selectedRoot(f.root)).toBe(active);
    // An ordinary update is not held up by it.
    expect(await executeUpdate({ ...options(f), runner: fakeRunner(f, { versions: ['2.5.0'] }) })).toMatchObject({ phase: 'updated', activeVersion: '2.5.0' });
    expect(state(f)).not.toHaveProperty('rollback');
  });

  it.each([undefined, { enabled: true, note: 'kept' }])('restores the setting %j, the pointer and the receipt when the switch fails', async (config) => {
    const f = fixture();
    const active = await update(f, '2.4.0'), before = receipt(f);
    if (config) atomicJson(f.paths.config, config);
    const write = store.atomicJson;
    vi.spyOn(store, 'atomicJson').mockImplementation((file, value) => {
      if (file === f.paths.receipt && selectedRoot(f.root) === f.root) throw new Error('receipt cannot be written');
      return write(file, value);
    });
    const error = await refusal(executeRollback(options(f)));
    expect(error).toMatchObject({ code: 'UPDATE_FAILED', message: 'The rollback did not complete: receipt cannot be written', details: { result: { phase: 'failed', activeVersion: '2.4.0', enabled: true, locked: false } } });
    expect(readJson(f.paths.config)).toEqual(config ?? null);
    expect(selectedRoot(f.root)).toBe(active);
    expect(receipt(f)).toEqual(before);
    expect(state(f)).toMatchObject({ phase: 'failed', error: 'receipt cannot be written', failures: 1, rollback: { nextRoot: f.root, fromVersion: '2.4.0' } });
    vi.restoreAllMocks();
    expect(await executeRollback(options(f))).toMatchObject({ phase: 'rolled-back', activeVersion: '2.3.0' });
  });

  it('keeps updates off when the newer version cannot be selected again', async () => {
    const f = fixture();
    await update(f, '2.4.0');
    const link = store.linkAtomic, json = store.atomicJson;
    let links = 0;
    vi.spyOn(store, 'linkAtomic').mockImplementation((target, file) => { if (++links > 1) throw new Error('disk failure'); link(target, file); });
    vi.spyOn(store, 'atomicJson').mockImplementation((file, value) => { if (file === f.paths.receipt) throw new Error('receipt cannot be written'); json(file, value); });
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ code: 'UPDATE_FAILED', message: expect.stringContaining('disk failure') });
    vi.restoreAllMocks();
    expect(selectedRoot(f.root)).toBe(f.root);
    expect(enabled(f)).toBe(false);
    expect(await executeUpdate({ ...options(f), runner: fakeRunner(f), recover: true })).toMatchObject({ phase: 'updated', activeVersion: '2.3.0' });
    expectWentBack(f, '2.3.0', f.root);
  });

  it.each([
    ['out of this installation', 'moved', 'outside this installation'],
    ['to another place in it', 'prefix/lib/node_modules/@reunion-labs/betty/.updates/generations/moved', 'does not lead to the earlier version']
  ])('selects the newer version again when the pointer leads %s', async (_label, place, reason) => {
    const f = fixture();
    const middle = await update(f, '2.4.0'), active = await update(f, '2.5.0');
    const moved = path.join(f.temporary, place);
    fs.renameSync(middle, moved);
    fs.symlinkSync(moved, middle, 'dir');
    expect(await refusal(executeRollback(options(f)))).toMatchObject({ code: 'UPDATE_FAILED', message: expect.stringContaining(reason) });
    expect(selectedRoot(f.root)).toBe(active);
    expect(enabled(f)).toBe(true);
  });

  it('goes back from an update that was interrupted after its switch, whose version may be the broken one', async () => {
    const f = fixture();
    const before = receipt(f), active = await update(f, '2.4.0');
    asEarlierRelease(f);
    atomicJson(f.paths.receipt, before);
    for (const phase of ['ready', 'failed'] as const) atomicJson(f.paths.state, { ...state(f), phase } satisfies UpdateState);
    write(path.join(active, 'dist/index.js'), 'process.exit(1);\n');
    expect(await executeUpdate({ ...options(f), recover: true })).toMatchObject({ phase: 'failed' });
    expect(await executeRollback(options(f))).toMatchObject({ activeVersion: '2.3.0', rollback: { fromVersion: '2.4.0' } });
    expectWentBack(f, '2.3.0', f.root);
    expect(receipt(f)).toEqual(before);
  });

  it('writes a journal that update recover of an earlier bootstrap can finish', async () => {
    const f = fixture();
    const active = await update(f, '2.4.0'), skills = receipt(f).skills;
    await executeRollback(options(f));
    const events = fs.readFileSync(f.paths.log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as UpdateState).slice(-2);
    expect(events.map((item) => item.phase)).toEqual(['ready', 'updated']);
    expect(events[0]).toMatchObject({
      targetVersion: '2.3.0', previousRoot: active, previousSkills: skills, nextRoot: f.root, nextSkills: receipt(f).skills,
      runtimeDigest: digestTree(path.join(f.root, 'dist')), rollback: { nextRoot: f.root, fromVersion: '2.4.0' }
    });
  });
});
