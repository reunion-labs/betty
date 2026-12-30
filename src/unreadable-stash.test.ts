// end and remove-repo on a standalone clone with a stash that Git does not list completely, or whose entries are not
// complete: they refuse it, say what to do, and go on once that is done. Before, they deleted what Git had left out.
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listStashEntries } from './repo-reclaim.js';
import {
  addBusinessRepo, endTask, git, initRoot, jsonSchemaDirectory, makeTempDir, readManifest, removeReposFromTask, resetTestDistribution, restoreReposToTask, run, startTask,
  useFakeCheckoutProvider, writeRegistry
} from './testing/index.js';
import { externalTimeout } from './testing/external-timeout.js';
import { requireStash, unreadableStash } from './unreadable-stash.js';

const runningAsRoot = process.getuid?.() === 0;
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const file of readdirSync(jsonSchemaDirectory()).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
}
function expectValid(schema: string, value: unknown): void {
  const validate = ajv.getSchema(schema)!;
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

let base: string;
let root: string;
let taskRoot: string;
let clone: string;
let worktree: string;
/** `refs/stash` of the clone and its log. */
let ref: string;
let log: string;
let clock: number;

/** Every commit gets a time of its own, so that no two are the same. */
function dated(repo: string, ...args: string[]): string {
  clock += 60;
  vi.stubEnv('GIT_AUTHOR_DATE', `${clock} +0000`);
  vi.stubEnv('GIT_COMMITTER_DATE', `${clock} +0000`);
  return git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', ...args], repo).stdout.trim();
}

async function start(): Promise<void> {
  taskRoot = (await startTask(root, 'stashed', ['lib'], {}, { deps: 'off', refreshLocal: false, businessRepoPairs: ['web/app'] })).taskRoot as string;
  const { repos } = await readManifest(taskRoot);
  [clone, worktree] = [path.join(taskRoot, repos.app!.path), path.join(taskRoot, repos.lib!.path)];
  [ref, log] = [path.join(clone, '.git/refs/stash'), path.join(clone, '.git/logs/refs/stash')];
}

beforeEach(async () => {
  useFakeCheckoutProvider();
  clock = 1_700_000_000;
  base = await makeTempDir('betty-stash-');
  root = path.join(base, 'root');
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await initRoot(root);
  const source = path.join(base, 'source');
  git(['init', '-q', '-b', 'main', source]);
  writeFileSync(path.join(source, 'f'), 'base\n');
  git(['add', '.'], source);
  dated(source, 'commit', '-q', '-m', 'init');
  const remote = path.join(base, 'app.git');
  git(['clone', '-q', '--bare', source, remote]);
  const entry = { git_url: `file://${remote}`, source_preference: 'git-url-first' as const, base_ref: 'main', read_only: false };
  await writeRegistry(root, { repos: { app: entry, lib: entry } });
  await addBusinessRepo(root, 'web', 'app', { type: 'fake', selectors: ['pkg-a'] });
  await start();
});

afterEach(() => {
  resetTestDistribution();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Stashes a changed and an untracked file for each name. Returns the commits, the newest first, as Git numbers them. */
function stash(...names: string[]): string[] {
  for (const name of names) {
    writeFileSync(path.join(clone, 'f'), `${name}\n`);
    writeFileSync(path.join(clone, `new-${name}`), `${name}\n`);
    dated(clone, 'stash', 'push', '-q', '-u', '-m', name);
  }
  return commits();
}
const commits = () => git(['stash', 'list', '--format=%H'], clone).stdout.split('\n').filter(Boolean);
/** What the listed entries hold, the newest first. */
const held = () => commits().map((commit) => `${git(['show', `${commit}:f`], clone).stdout.trim()} ${git(['ls-tree', '--name-only', `${commit}^3`], clone).stdout.trim()}`);
const holds = (...names: string[]) => names.map((name) => `${name} new-${name}`);
const revision = (name: string) => git(['rev-parse', name], clone).stdout.trim();
const objectFile = (sha: string) => path.join(clone, '.git/objects', sha.slice(0, 2), sha.slice(2));
const lose = (sha: string) => renameSync(objectFile(sha), path.join(base, sha));
const logLines = (change: (lines: string[]) => string) => writeFileSync(log, change(readFileSync(log, 'utf8').split('\n')));

const plan = async () => ((await endTask(root, taskRoot, false)) as any).plan.app;
const unreadableOf = (repoPlan: any) => repoPlan.errors.find((error: { reason?: string }) => error.reason === 'unreadable-stash');

async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(() => { throw new Error('expected a refusal'); }, (error: unknown) => error);
}

/** Runs the commands of the hint that start like this as they are printed, with the placeholders filled in, in a POSIX shell. */
function follow(hint: string, start: string, values: Record<string, string> = {}, at?: number): string {
  const printed = [...hint.matchAll(/`([^`]+)`/g)].map((match) => match[1]!).filter((command) => command.replace(/^git -C \S+ /, '').startsWith(start));
  expect(printed, `${start} in ${hint}`).not.toEqual([]);
  return (at === undefined ? printed : printed.slice(at)).map((command) => {
    const result = run('sh', ['-c', Object.entries(values).reduce((text, [placeholder, value]) => text.replace(placeholder, value), command)], { allowFailure: true });
    return result.stdout;
  }).join('');
}

const MORE = 'There can be more entries that the log does not tell of. Look for them before you go on, ';
/** The commands of a hint that bring entries back, in their order, without those that look or need something filled in. */
const steps = (hint: string) => [...hint.slice(0, hint.indexOf('When nobody needs')).matchAll(/`([^`]+)`/g)].map((match) => match[1]!).filter((command) => !/^cat |<commit>| fsck | stash list |stash drop$/.test(command));

/** The single commands in one that is printed, in their order. It can stop after each of them, and in a loop after each round. */
const singles = (command: string) => command.replace(/ \|\| \{ .*$/, '').split(' && ').flatMap((one) => {
  const [, shas, body] = /^\(for commit in ([^;]+); do (.*) \|\| exit; done\)$/.exec(one) ?? [];
  return shas === undefined ? [one] : shas.split(' ').map((sha) => body!.replace('$commit', sha));
});

/** Runs a printed command in its single ones, with `check` after each before the last, and then once more as it is printed. */
async function runInParts(command: string, check: (part: string) => unknown): Promise<void> {
  const parts = singles(command);
  if (parts.length > 1) {
    const [git, before] = [path.join(clone, '.git'), path.join(base, 'before')];
    cpSync(git, before, { recursive: true, verbatimSymlinks: true });
    for (const part of parts.slice(0, -1)) {
      run('sh', ['-c', part]);
      await check(part);
    }
    rmSync(git, { recursive: true });
    renameSync(before, git);
  }
  run('sh', ['-c', command]);
}

/** Does what the hint says, one command after another. Whoever stops before the last is still refused, and then nothing is. */
async function mend(hint: string, count: number): Promise<void> {
  const commands = steps(hint);
  expect(commands, hint).not.toEqual([]);
  const refused = async (command: string) => expect((await plan()).errors, command).toContainEqual(expect.objectContaining({ reason: 'unreadable-stash' }));
  for (const [index, command] of commands.entries()) {
    await runInParts(command, refused);
    if (index < commands.length - 1) await refused(command);
    else expect((await plan()).errors, command).toEqual([expect.objectContaining({ reason: 'stash-entries', count })]);
  }
}

/** What the two commands of the hint that look for entries find together: commits that no ref names and Git does not list. */
function found(hint: string): string[] {
  const listed = follow(hint, 'stash list ').split('\n').map((text) => text.split(' ')[0]!);
  return follow(hint, 'fsck ').split('\n').flatMap((text) => /^dangling commit (.*)$/.exec(text)?.[1] ?? []).filter((sha) => !listed.includes(sha));
}

/**
 * Does all that the hints say, in their order, until nothing is refused: also looks, and stores each one of `all` that it finds.
 * After every command, and after every single one in it, either the clone is still refused, or nothing is missing.
 */
async function recover(all: string[]): Promise<void> {
  const complete = (command?: string) => expect([...new Set(commits())].sort(), command).toEqual([...all].sort());
  const check = (command: string) => {
    if (!unreadableStash(clone, listStashEntries(clone))) complete(command);
  };
  for (let round = 0; round < 5; round += 1) {
    const error = unreadableOf(await plan());
    if (!error) break;
    const hint: string = error.hint;
    for (const [, command] of hint.slice(0, hint.indexOf('When nobody needs')).matchAll(/`([^`]+)`/g)) {
      if (command!.includes('<message>')) {
        found(hint).filter((sha) => all.includes(sha)).forEach((sha) => follow(hint, 'stash store -m <message>', { '<message>': 'found', '<commit>': sha }));
      } else if (steps(hint).includes(command!)) {
        await runInParts(command!, check);
      }
      check(command!);
    }
  }
  expect((await plan()).block).toEqual(['<stash-entries>']);
  complete();
}

/** Both commands refuse the clone in every way they can be called, and say the same. */
async function expectRefused(expected: { listed: number; logged: number | null; entries: unknown[] }): Promise<string> {
  const dry = (await endTask(root, taskRoot, false)) as any;
  expect(dry.hasBlock).toBe(true);
  expect(dry.plan.app.block).toContain('<unreadable-stash>');
  const { hint, reason, ...report } = unreadableOf(dry.plan.app);
  expect({ reason, ...report }).toEqual({ reason: 'unreadable-stash', ...expected });
  expect(hint).toMatch(/^The stash of app cannot be read completely: Git lists .* end would delete the stash with the clone, and no option keeps it\. .* Then run the command again\.$/);
  expectValid('end-result.schema.json', { ok: true, command: 'end', data: dry });
  for (const options of [{}, { archiveUnpushed: true, archiveUntracked: true }]) {
    expect(await caught(endTask(root, taskRoot, true, { ...options, reclaim: 'sync' }))).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, hint: expect.stringContaining(hint) });
  }
  for (const force of [false, true]) {
    const preview = (await removeReposFromTask(root, taskRoot, ['app'], { dryRun: true, force })) as any;
    expect(preview.hasBlock).toBe(true);
    const blocker = preview.plan.app.blockers.find((one: { reason: string }) => one.reason === 'unreadable-stash');
    expect(blocker).toEqual({ reason: 'unreadable-stash', forceable: false, count: expected.entries.length, detail: report, hint: expect.stringContaining(' The restore point could not hold it, not even with --force. ') });
    expectValid('remove-repo-result.schema.json', { ok: true, command: 'remove-repo', data: preview });
    expect(await caught(removeReposFromTask(root, taskRoot, ['app'], { force }))).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, hint: expect.stringContaining(blocker.hint) });
  }
  expect(existsSync(clone)).toBe(true);
  return hint;
}

const part = (entry: string, cause: string, commit: string | null, more: Record<string, unknown> = {}) => ({ entry, cause, commit, message: null, command: 'git stash list', status: 0, stderr: '', ...more });
const IGNORED = { command: 'git for-each-ref --format=%(refname) %(objectname) refs/stash', stderr: 'warning: ignoring broken ref refs/stash' };

describe('a stash that Git does not list', () => {
  it.each([
    ['is empty', () => writeFileSync(ref, ''), IGNORED],
    ['has garbage in it', () => writeFileSync(ref, 'garbage\n'), IGNORED],
    ['has only zeros', () => writeFileSync(ref, `${'0'.repeat(40)}\n`), IGNORED],
    ['is gone', () => rmSync(ref), {}]
  ])('refuses a clone whose refs/stash %s, and lists all entries again once it names the newest', async (_name, damage, said) => {
    const [newest] = stash('one', 'two', 'three');
    damage();
    expect(commitsOrNone()).toEqual([]);
    const hint = await expectRefused({ listed: 0, logged: 3, entries: [part('refs/stash', 'file', newest!, said)] });
    expect(follow(hint, 'cat ')).toContain(newest!);
    // Nothing tells whether the last line of the log is the last one that there was.
    expect(hint).toContain(MORE);
    follow(hint, 'echo ');
    expect(held()).toEqual(holds('three', 'two', 'one'));
    await mend(hint, 3);
  }, externalTimeout(60_000));

  const commitsOrNone = () => git(['stash', 'list', '--format=%H'], clone, true).stdout.split('\n').filter(Boolean);

  it.each([
    ['gone', () => rmSync(log)],
    ['gone with its directory', () => rmSync(path.join(clone, '.git/logs'), { recursive: true })],
    ['empty', () => writeFileSync(log, '')],
    ['a link that leads nowhere', () => (rmSync(log), symlinkSync('no/where', log))],
    ['nothing but garbage', () => writeFileSync(log, 'garbage\n')],
    ['garbage without an end', () => writeFileSync(log, 'garbage')]
  ])('refuses a clone whose stash has a log that is %s, and tells how to find the entries', async (_name, damage) => {
    const [newest, second, first] = stash('one', 'two', 'three');
    damage();
    const hint = await expectRefused({ listed: 0, logged: null, entries: [part('logs/refs/stash', 'log', newest!)] });
    expect(new Set(found(hint))).toEqual(new Set([first, second]));
    expect(follow(hint, 'show --no-patch', { '<commit>': first! })).toContain('On task/stashed/');
    // The newest comes first, so that it is seen again whatever is done after that. Whoever stops here is told of the others again.
    run('sh', ['-c', steps(hint)[0]!]);
    expect(held()).toEqual(holds('three'));
    const { hint: again, ...report } = unreadableOf(await plan());
    expect(report).toMatchObject({ listed: 1, logged: _name.includes('garbage') ? 2 : 1, entries: [part('logs/refs/stash', 'log', newest!)] });
    for (const said of [hint, again]) expect(said).toContain(MORE);
    expect(again).toMatch(/the log has an empty line, which Git never writes: /i);
    for (const [commit, message] of [[first, 'one'], [second, 'two']] as const) follow(hint, 'stash store -m <message>', { '<message>': message, '<commit>': commit! });
    expect(held()).toEqual(holds('two', 'one', 'three'));
    expect((await plan()).block).toContain('<unreadable-stash>');
    follow(hint, 'LC_ALL=C tr ');
    expect((await plan()).block).toEqual(['<stash-entries>']);
    // Nothing is lost on the way through a restore point either.
    await removeReposFromTask(root, taskRoot, ['app'], { force: true });
    expect(existsSync(clone)).toBe(false);
    await restoreReposToTask(root, taskRoot, ['app']);
    expect(held()).toEqual(holds('two', 'one', 'three'));
  }, externalTimeout(60_000));

  it.skipIf(runningAsRoot)('refuses a clone whose refs/stash or log may not be read', async () => {
    const [newest] = stash('one', 'two');
    chmodSync(ref, 0);
    follow(await expectRefused({ listed: 0, logged: null, entries: [part('refs/stash', 'permission', null, IGNORED)] }), 'chmod ');
    chmodSync(log, 0);
    follow(await expectRefused({ listed: 0, logged: null, entries: [part('logs/refs/stash', 'permission', newest!)] }), 'chmod ');
    // Of two directories above the log that may not be entered only the upper one can be changed.
    chmodSync(path.join(clone, '.git/logs/refs'), 0);
    chmodSync(path.join(clone, '.git/logs'), 0);
    const hint = await expectRefused({ listed: 0, logged: null, entries: [part('logs/refs/stash', 'permission', newest!)] });
    expect(hint).toContain(`\`chmod -R u+rwX ${path.join(clone, '.git/logs')}\``);
    follow(hint, 'chmod ');
    expect(held()).toEqual(holds('two', 'one'));
  }, externalTimeout(60_000));

  it('names the entry that the file of all refs still has when both files are damaged', async () => {
    const [two, one] = stash('one', 'two');
    git(['pack-refs', '--all'], clone);
    writeFileSync(ref, '');
    writeFileSync(log, Buffer.alloc(300));
    const hint = await expectRefused({ listed: 0, logged: null, entries: [part('logs/refs/stash', 'log', two!, IGNORED)] });
    expect(hint).toContain(` packed-refs still names one, ${two}. `);
    // Git does not list it, because the ref is at it again when its file is gone.
    expect(follow(hint, 'fsck')).toContain(`dangling commit ${one}\n`);
    run('sh', ['-c', steps(hint)[0]!]);
    expect(held()).toEqual(holds('two'));
    follow(hint, 'stash store -m <message>', { '<message>': 'one', '<commit>': one! });
    follow(hint, 'LC_ALL=C tr ');
    expect(held()).toEqual(holds('one', 'two'));
    expect((await plan()).block).toEqual(['<stash-entries>']);
  }, externalTimeout(60_000));

  // Nothing names an entry that is there any more, but others can be found.
  it.each([
    ['refs/stash is empty and the log is gone', () => (writeFileSync(ref, ''), rmSync(log)), null],
    ['both have garbage in them', () => (writeFileSync(ref, 'x\n'), writeFileSync(log, 'x\n')), null],
    ['the log is gone, and so is the commit that refs/stash names', () => (lose(commits()[0]!), rmSync(log)), 'the commit'],
    ['the log is gone, and refs/stash leads to a branch', () => (git(['branch', 'own'], clone), writeFileSync(ref, 'ref: refs/heads/own\n'), rmSync(log)), 'the branch']
  ])('makes the stash ready for what is found when %s', async (_name, damage, named) => {
    const [newest, second, first] = stash('one', 'two', 'three');
    damage();
    const at = { 'the commit': newest!, 'the branch': revision('HEAD') }[named!] ?? null;
    const { hint, entries } = unreadableOf(await plan());
    expect(entries).toEqual([expect.objectContaining({ entry: 'logs/refs/stash', cause: 'log', commit: at })]);
    expect(hint).toContain('Make the stash ready for what is found with ');
    expect(hint).toContain(MORE);
    await recover([...(named === 'the commit' ? [] : [newest!]), second!, first!]);
    if (named === 'the branch') expect(revision('refs/heads/own')).toBe(at);
  }, externalTimeout(60_000));

  it('lets go of what nobody needs', async () => {
    stash('one');
    writeFileSync(ref, '');
    const only = unreadableOf(await plan()).hint;
    expect(only).toContain('Git lists 0 of 1 entry. ');
    expect(only).toContain('The log still has the entry: ');
    follow(only, 'rm -f ');
    expect((await plan()).errors).toEqual([]);
    stash('three');
    rmSync(log);
    const { hint: other } = unreadableOf(await plan());
    run('sh', ['-c', /it is enough to delete what is left with `([^`]+)`/.exec(other)![1]!]);
    expect([existsSync(ref), (await plan()).errors]).toEqual([false, []]);
    // Neither of the two files is of any use.
    writeFileSync(ref, '');
    writeFileSync(log, 'garbage\n');
    const { hint, entries } = unreadableOf(await plan());
    expect(entries).toEqual([part('logs/refs/stash', 'log', null, IGNORED)]);
    expect(hint).not.toContain('recovered');
    follow(hint, 'rm -f ');
    expect(((await endTask(root, taskRoot, true, { reclaim: 'sync' })) as any).removedTaskRoot).toBe(taskRoot);
  }, externalTimeout(60_000));
});

describe('a log of the stash that lacks an entry', () => {
  it('stores again what a line without its end, a missing or a damaged line had', async () => {
    const [third, second, first] = stash('one', 'two', 'three');
    const kept = readFileSync(log);
    const reset = () => {
      writeFileSync(log, kept);
      writeFileSync(ref, `${third}\n`);
    };
    // Cut in the message: only the end of the line has to be made again. Nothing tells whether others came after it, so whoever
    // stops there is told to look again.
    writeFileSync(log, kept.subarray(0, -3));
    let hint = await expectRefused({ listed: 2, logged: 3, entries: [part('logs/refs/stash', 'log', third!)] });
    expect(steps(hint)).toEqual([`printf '\\n\\n' >> ${log}`, expect.stringMatching(/^LC_ALL=C tr /)]);
    expect(hint).toContain(MORE);
    run('sh', ['-c', steps(hint)[0]!]);
    expect(unreadableOf(await plan()).hint).toContain(MORE);
    writeFileSync(log, kept.subarray(0, -3));
    await mend(hint, 3);
    expect(held()).toEqual(holds('three', 'two', 'one'));

    reset();
    logLines((lines) => `${lines.slice(0, 2).join('\n')}\n`);
    hint = await expectRefused({ listed: 2, logged: 3, entries: [part('logs/refs/stash', 'log', third!)] });
    expect(hint).toContain('the log lacks the entry that refs/stash names as the newest');
    // Only the ref names that entry, so the log gets a mark before the ref is changed.
    expect(steps(hint)).toEqual([`echo >> ${log}`, `echo ${second} > ${ref} && git -C ${clone} stash store -m recovered ${third}`, expect.stringMatching(/^LC_ALL=C tr /)]);
    await mend(hint, 3);
    expect(held()).toEqual(holds('three', 'two', 'one'));

    // The first and the last line: both commits are known from what is around them, and one command stores them.
    reset();
    logLines((lines) => `x\n${lines[1]}\ny\n`);
    hint = await expectRefused({ listed: 1, logged: 3, entries: [part('logs/refs/stash', 'log', first!), part('logs/refs/stash', 'log', third!)] });
    expect(hint).toContain('2 of the 3 lines of the log are damaged');
    await mend(hint, 3);
    expect(held()).toEqual(holds('three', 'one', 'two'));

    // Of two damaged lines together only the second one is known, and the same goes for lines that are gone.
    for (const [change, logged] of [[(lines: string[]) => `x\ny\n${lines[2]}\n`, 3], [(lines: string[]) => `${'\0'.repeat(200)}\n${lines[2]}\n`, 2]] as const) {
      reset();
      logLines((lines) => change(lines));
      hint = await expectRefused({ listed: 1, logged, entries: [part('logs/refs/stash', 'log', second!)] });
      follow(hint, 'stash store -m recovered');
      hint = unreadableOf(await plan()).hint;
      expect(hint).toContain(MORE);
      expect(follow(hint, 'fsck')).toContain(`dangling commit ${first}\n`);
      follow(hint, 'stash store -m <message>', { '<message>': 'one', '<commit>': first! });
      follow(hint, 'LC_ALL=C tr ');
      expect(held()).toEqual(holds('one', 'two', 'three'));
      expect((await plan()).block).toEqual(['<stash-entries>']);
    }
    reset();
    writeFileSync(log, `x\n${kept}`);
    follow(unreadableOf(await plan()).hint, 'update-ref --no-deref -d');
    expect((await plan()).errors).toEqual([]);
  }, externalTimeout(120_000));

  // Git writes the next entry into a line that has no end. Where a line was cut decides what is left to tell of its entry.
  it.each([
    ['in the mail address', (line: string) => line.slice(0, line.indexOf('@') + 3)],
    ['before its end', (line: string) => line],
    ['in the first commit', (line: string) => line.slice(0, 20)],
    ['so that both commits together are as long as those of SHA-256', (line: string) => line.slice(0, 24)],
    ['after the first commit', (line: string) => line.slice(0, 41)],
    ['in the second commit', (line: string) => line.slice(0, 51)],
    ['after both commits', (line: string) => line.slice(0, 82)]
  ])('refuses a clone when a line was cut %s and Git went on in it', async (_name, cut) => {
    for (const more of [['three'], ['three', 'four', 'five']]) {
      stash('one', 'two');
      logLines(([first, second]) => `${first}\n${cut(second!)}`);
      const listed = stash(...more);
      const names = ['one', 'two', ...more];
      expect(listed.length).toBeLessThan(names.length);
      const { hint, ...report } = unreadableOf(await plan());
      expect(report).toMatchObject({ listed: listed.length, logged: names.length });
      // The log broke there, and there can have been others, whatever is left.
      expect(hint).toContain(MORE);
      expect(await caught(removeReposFromTask(root, taskRoot, ['app'], { force: true }))).toMatchObject({ code: 'BLOCKING_STATE' });
      await mend(hint, names.length);
      expect(held().sort()).toEqual(holds(...names).sort());
      git(['stash', 'clear'], clone);
    }
  }, externalTimeout(120_000));

  // The first line begins with no commit, or with one that can have expired. What is left when it is damaged has to tell more.
  it.each([
    ['NULs are there instead of it', ([one, ...rest]: string[]) => `${'\0'.repeat(one!.length + 1)}${rest.join('\n')}`, false],
    ['NULs and its end are there', ([one, ...rest]: string[]) => `${'\0'.repeat(one!.length)}\n${rest.join('\n')}`, false],
    ['NULs are there instead of two lines', ([one, two, ...rest]: string[]) => `${'\0'.repeat(`${one}\n${two}\n`.length)}${rest.join('\n')}`, true],
    ['NULs and their end are there instead of two lines', ([one, two, ...rest]: string[]) => `${'\0'.repeat(`${one}\n${two}`.length)}\n${rest.join('\n')}`, true],
    ['NULs and an end for each are there instead of two lines', ([one, two, ...rest]: string[]) => `${'\0'.repeat(one!.length)}\n${'\0'.repeat(two!.length)}\n${rest.join('\n')}`, true],
    ['NULs are there instead of three lines', ([one, two, three, ...rest]: string[]) => `${'\0'.repeat(`${one}\n${two}\n${three}\n`.length)}${rest.join('\n')}`, true],
    ['NULs are there that are no whole line, and the others are gone', ([, , , ...rest]: string[]) => `${'\0'.repeat(40)}${rest.join('\n')}`, true],
    ['a digit of its first column is none, and the lines before it are gone', ([, , three, ...rest]: string[]) => `x${three!.slice(1)}\n${rest.join('\n')}`, true],
    ['it was cut in the mail address, and two lines are gone', ([one, , , ...rest]: string[]) => `${one!.slice(0, 100)}${rest.join('\n')}`, true],
    ['it was cut in the second commit, and two lines are gone', ([one, , , ...rest]: string[]) => `${one!.slice(0, 60)}${rest.join('\n')}`, true],
    ['it was cut after the first commit, and two lines are gone', ([one, , , ...rest]: string[]) => `${one!.slice(0, 41)}${rest.join('\n')}`, true],
    ['its end is gone, and the start of the next line', ([one, two, ...rest]: string[]) => `${one!.slice(0, -1)}${two!.slice(20)}\n${rest.join('\n')}`, true]
  ])('says that there can be more when the first line is damaged: %s', async (_name, change, doubtful) => {
    const all = stash('one', 'two', 'three', 'four', 'five');
    logLines(change);
    const { hint } = unreadableOf(await plan());
    expect(hint.includes(MORE)).toBe(doubtful);
    await recover(all);
  }, externalTimeout(60_000));

  // After `git gc` the file of all refs has the entry before. The next line of the log then names that one, as if nothing was gone.
  it.each([
    ['NULs', (line: string) => '\0'.repeat(line.length)],
    ['NULs and an end', (line: string) => `${'\0'.repeat(line.length - 1)}\n`],
    ['a part of its line', (line: string) => line.slice(0, 60)]
  ])('says that there can be more when a power loss left %s of an entry, and others came after that', async (_name, left) => {
    const [two, first] = stash('one', 'two');
    git(['pack-refs', '--all'], clone);
    const before = readFileSync(log, 'latin1');
    const [three] = stash('three');
    writeFileSync(log, before + left(readFileSync(log, 'latin1').slice(before.length)), 'latin1');
    rmSync(ref);
    // Git does not list one that ran together with what is left there.
    const later = ['four', 'five'].map((name) => (stash(name), revision('refs/stash')));
    expect(unreadableOf(await plan()).hint).toContain(MORE);
    await recover([first!, two!, three!, ...later]);
  }, externalTimeout(60_000));

  it('refuses a clone when refs/stash went back to an entry before the last one of the log', async () => {
    const [one] = stash('one');
    git(['pack-refs', '--all'], clone);
    const [four, three, two] = stash('two', 'three', 'four');
    rmSync(ref);
    logLines((lines) => `${lines.slice(0, 2).join('\n')}\n`);
    // Git lists all that is in the log.
    const hint = await expectRefused({ listed: 2, logged: 2, entries: [part('refs/stash', 'file', two!)] });
    expect(hint).toContain(`refs/stash: it names ${one}, but the last entry in the log is ${two}. First mark the log with `);
    expect(hint).toContain(MORE);
    // Nothing else is wrong: when nothing is found, it is enough to name that one again and to take out the mark.
    expect(steps(hint)).toEqual([`echo >> ${log}`, `echo ${two} > ${ref}`, expect.stringMatching(/^LC_ALL=C tr /)]);
    await recover([one!, two!, three!, four!]);
  }, externalTimeout(60_000));

  // The log ends where it was cut. A ref that is gone or older does not tell that there were others.
  it.each([
    ['refs/stash is damaged, and the last line is gone', (lines: string[]) => `${lines.slice(0, 3).join('\n')}\n`, '', false],
    ['refs/stash is damaged, and the last line was cut in its message', ([one, two]: string[]) => `${one}\n${two!.slice(0, -2)}`, '', false],
    ['refs/stash went back, and the last line was cut in its message', ([one]: string[]) => one!.slice(0, -2), null, false],
    ['refs/stash went back, and Git went on in the line that was cut', ([one]: string[]) => one!.slice(0, -2), null, true],
    ['refs/stash went back, and only the end of the last line is gone', ([one]: string[]) => one!, null, false],
    ['refs/stash is damaged, and the last line has the start and the end of others', ([one, two, three, four]: string[]) => `${one}\n${two}\n${three!.slice(0, 100)}${four!.slice(20)}\n`, '', false],
    ['refs/stash is damaged, and the last line has a part of the commit of another', ([one, two, , four]: string[]) => `${one}\n${two!.slice(0, 100)}${four!.slice(60)}\n`, '', false],
    ['refs/stash is damaged, and the last line has the commit of another where the person is', ([one, two, three]: string[]) => `${one}\n${two!.slice(0, 86)}${three!.slice(41)}\n`, '', false],
    ['refs/stash is damaged, and the start of another is behind the last line', ([one, two, three]: string[]) => `${one}\n${two}${three!.slice(0, 60)}\n`, '', false],
    ['refs/stash went back, and the end of another is behind the last line', ([one, two]: string[]) => `${one}${two!.slice(20)}\n`, null, false],
    ['refs/stash is damaged, and a NUL ends the time of the first of two in a line', ([one, two, , four]: string[]) => `${one}\n${two!.replace(/> (\d{4})\d+ .*$/, '> $1\0')}${four!.slice(60)}\n`, '', false]
  ])('says that there can be more when %s', async (_name, change, left, after) => {
    stash('one');
    git(['pack-refs', '--all'], clone);
    const all = stash('two', 'three', 'four');
    logLines((lines) => change(lines));
    if (left === null) rmSync(ref);
    else writeFileSync(ref, left);
    if (after) {
      stash('five');
      all.push(revision('refs/stash'));
    }
    expect(unreadableOf(await plan()).hint).toContain(MORE);
    await recover(all);
  }, externalTimeout(60_000));

  // Then nothing but the line itself was there.
  it.each([
    ['has other bytes than Git wrote, but as many', (line: string) => line.replace('Fixture', 'Fix\0\0re'), false],
    ['is shorter than Git wrote it', (line: string) => line.replace('Fixture', 'Fix\0re'), true],
    ['is as long, but names another entry', (line: string) => `${line.slice(0, 41)}${'9'.repeat(40)}${line.slice(81).replace('Fixture', 'Fix\0\0re')}`, true]
  ])('says that there can be more only without a proof that there are none: a line %s', async (_name, change, doubtful) => {
    // Git writes one space for several into the log.
    const all = stash('one', 'two  words ', 'three');
    logLines(([first, second, ...rest]) => [first, change(second!), ...rest].join('\n'));
    expect(unreadableOf(await plan()).hint.includes(MORE)).toBe(doubtful);
    await recover(all);
  }, externalTimeout(60_000));

  it('names an entry whose commit ran together with a part of another', async () => {
    const all = stash('one', 'two', 'three');
    logLines(([first, second, third]) => `${first}\n${second!.slice(0, 81)}${third!.slice(60)}\n`);
    writeFileSync(ref, '');
    expect(unreadableOf(await plan()).entries).toEqual([part('refs/stash', 'file', all[1]!, IGNORED)]);
    await recover(all);
  }, externalTimeout(60_000));

  it('takes out a line that Git reads and did not write', async () => {
    const all = stash('one', 'two', 'three');
    // The last line has a part of the one that came after it, and refs/stash went back.
    logLines(([first, second, third]) => `${first}\n${second!.slice(0, 100)}${third!.slice(60)}\n`);
    writeFileSync(ref, `${all[1]}\n`);
    expect(commits()).toHaveLength(2);
    const { hint, listed } = unreadableOf(await plan());
    expect(listed).toBe(2);
    expect(hint).toContain('1 of the 2 lines of the log are damaged, and Git leaves out what it cannot read there. ');
    expect(hint).toContain(MORE);
    await recover(all);
  }, externalTimeout(60_000));

  it('refuses a clone when an empty line is in front of the others, which Git never writes', async () => {
    const [, , one] = stash('one', 'two', 'three');
    logLines((lines) => ['', ...lines.slice(1)].join('\n'));
    const hint = await expectRefused({ listed: 2, logged: 3, entries: [part('logs/refs/stash', 'log', one!)] });
    expect(hint).toContain(MORE);
    await mend(hint, 3);
  }, externalTimeout(60_000));

  it('refuses a clone when a NUL ends a line that Git reads', async () => {
    const [newest] = stash('one', 'two');
    logLines((lines) => `${lines[0]}\n${lines[1]}${'\0'.repeat(200)}\n`);
    const hint = await expectRefused({ listed: 2, logged: 2, entries: [part('logs/refs/stash', 'log', newest!)] });
    expect(hint).toContain('1 of the 2 lines of the log are damaged, and Git leaves out what it cannot read there. ');
    expect(hint).toContain(MORE);
    await mend(hint, 2);
  }, externalTimeout(60_000));

  it('brings back the entry that only the first line names when others can be missing as well', async () => {
    const [, four, , , one] = stash('one', 'two', 'three', 'four', 'five');
    // Alone it can have expired.
    logLines((lines) => lines.slice(1).join('\n'));
    expect((await plan()).block).toEqual(['<stash-entries>']);
    logLines(([two, three, , ...rest]) => [two, three, 'x', ...rest].join('\n'));
    const hint = await expectRefused({ listed: 3, logged: 5, entries: [part('logs/refs/stash', 'log', one!), part('logs/refs/stash', 'log', four!)] });
    expect(hint).toContain(MORE);
    await mend(hint, 5);
    // Another line that names it shows that it did not expire.
    git(['stash', 'clear'], clone);
    const [, , first] = stash('six', 'seven', 'eight');
    logLines((lines) => lines.slice(1).join('\n'));
    writeFileSync(ref, `${first}\n`);
    stash('nine');
    expect(unreadableOf(await plan()).entries).toEqual([part('logs/refs/stash', 'log', first!)]);
  }, externalTimeout(60_000));

  it('refuses a clone when a line in the middle is gone, also when somebody took it out on purpose', async () => {
    const [newest, , second] = stash('one', 'two', 'three', 'four');
    const kept = readFileSync(log);
    const reset = () => {
      writeFileSync(log, kept);
      writeFileSync(ref, `${newest}\n`);
    };
    logLines((lines) => [lines[0], ...lines.slice(2)].join('\n'));
    const hint = await expectRefused({ listed: 3, logged: 4, entries: [part('logs/refs/stash', 'log', second!)] });
    expect(hint).toContain(' the log lacks entries that its own lines name, so Git leaves them out. ');
    await mend(hint, 4);
    expect(held()).toEqual(holds('two', 'four', 'three', 'one'));

    // Of two together only the later one is named, and the other one can be found.
    reset();
    logLines((lines) => [lines[0], ...lines.slice(3)].join('\n'));
    const { hint: both } = unreadableOf(await plan());
    expect(both).toContain(MORE);
    expect(follow(both, 'fsck')).toContain(`dangling commit ${second}\n`);
    follow(both, 'stash store -m <message>', { '<message>': 'two', '<commit>': second! });
    follow(both, 'stash store -m recovered');
    expect(held()).toEqual(holds('three', 'two', 'four', 'one'));

    reset();
    git(['reflog', 'delete', 'refs/stash@{2}'], clone);
    const { hint: again } = unreadableOf(await plan());
    expect(again).toContain('When nobody needs it, because somebody took it out on purpose with git reflog delete, store it all the same ');
    follow(again, 'stash store -m recovered');
    follow(again, 'stash drop');
    expect(held()).toEqual(holds('four', 'three', 'one'));
    expect((await plan()).errors).toEqual([expect.objectContaining({ reason: 'stash-entries', count: 3 })]);

    // One whose commit is gone as well cannot come back, but others can have been between the two lines.
    const [last, middle] = commits();
    git(['reflog', 'delete', 'refs/stash@{1}'], clone);
    lose(middle!);
    const gap = await expectRefused({ listed: 2, logged: 2, entries: [part('logs/refs/stash', 'log', last!)] });
    expect(gap).toContain(MORE);
    await mend(gap, 2);
  }, externalTimeout(60_000));

  it('refuses a clone when refs/stash was gone once, and Git went on in the log', async () => {
    stash('one', 'two');
    rmSync(ref);
    const [newest] = stash('three');
    const hint = await expectRefused({ listed: 3, logged: 3, entries: [part('logs/refs/stash', 'log', newest!)] });
    expect(hint).toContain('a line of the log does not name the one before it, so lines between the two can be gone. ');
    expect(hint).toContain(MORE);
    await mend(hint, 3);
    expect(held()).toEqual(holds('three', 'two', 'one'));
  }, externalTimeout(60_000));

  it.each([
    ['has a commit with a digit too few', (line: string) => `${line.slice(0, 41)}${line.slice(42)}`],
    ['has the time 0', (line: string) => line.replace(/> \d+ /, '> 0 ')],
    ['has a NUL in the name', (line: string) => line.replace('Fixture', 'Fix\0ture')],
    ['is nothing but NULs', (line: string) => '\0'.repeat(line.length)],
    ['has a capital letter in the name of the commit before', (line: string) => `x${line}`.replace(/[a-f]/, (letter) => letter.toUpperCase())],
    ['has the commit of another thing', (line: string) => `${line.slice(0, 41)}${revision('HEAD')}${line.slice(81)}`]
  ])('takes out a line that %s, and has the entry again', async (name, change) => {
    const [, second] = stash('one', 'two', 'three');
    logLines(([first, middle, ...rest]) => [first, change(middle!), ...rest].join('\n'));
    const { hint, entries } = unreadableOf(await plan());
    expect(entries).toEqual([part('logs/refs/stash', 'log', second!)]);
    if (name.includes('another')) {
      // Git takes such a line for an entry, which has to be taken out like one that is not complete.
      steps(hint).forEach((command) => run('sh', ['-c', command]));
      const { hint: rest, entries: wrong } = unreadableOf(await plan());
      expect(wrong).toEqual([expect.objectContaining({ entry: 'stash@{2}', cause: 'content', commit: revision('HEAD') })]);
      follow(rest, 'reflog delete ');
      expect((await plan()).block).toEqual(['<stash-entries>']);
    } else {
      await mend(hint, 3);
    }
    expect(held()).toEqual(holds('two', 'three', 'one'));
  }, externalTimeout(60_000));

  it('reads the capital letters in the name of a commit that Git reads', async () => {
    stash('one', 'two');
    logLines(([first, last, ...rest]) => [first!.replace(/ [0-9a-f]{40} /, (commit) => commit.toUpperCase()), `${last!.slice(0, 40).toUpperCase()}${last!.slice(40)}`, ...rest].join('\n'));
    expect((await plan()).errors).toEqual([expect.objectContaining({ reason: 'stash-entries', count: 2 })]);
  });

  it('takes what it can from damaged lines that are next to each other', async () => {
    const [, third, second] = stash('one', 'two', 'three', 'four');
    // The first column of both is damaged, and the second one is not.
    logLines(([first, ...rest]) => [first, ...rest.map((line, index) => (index < 2 ? `zz${line.slice(2)}` : line))].join('\n'));
    const hint = await expectRefused({ listed: 2, logged: 4, entries: [part('logs/refs/stash', 'log', second!), part('logs/refs/stash', 'log', third!)] });
    await mend(hint, 4);
    expect(held()).toEqual(holds('three', 'two', 'four', 'one'));
  }, externalTimeout(60_000));

  it('finds an entry behind NULs, which are left where a file grew and nothing was written', async () => {
    stash('one', 'two');
    appendFileSync(log, Buffer.alloc(60));
    // What a NUL ends in the message of an entry is no line of its own.
    logLines(([first, ...rest]) => [`${first}\0rest`, ...rest].join('\n'));
    expect(stash('three')).toHaveLength(2);
    const { hint, listed, logged } = unreadableOf(await plan());
    expect([listed, logged, steps(hint).length]).toEqual([2, 3, 1]);
    await mend(hint, 3);
    expect(held()).toEqual(holds('three', 'two', 'one'));
  }, externalTimeout(60_000));

  it('names no more commits than fit, and the others after that', async () => {
    const all = stash(...Array.from({ length: 24 }, (_, index) => `s${index}`));
    logLines((lines) => lines.map((line, index) => (index % 2 === 1 && index < 24 ? 'x' : line)).join('\n'));
    const { hint, entries, listed, logged } = unreadableOf(await plan());
    expect({ listed, logged }).toEqual({ listed: 12, logged: 24 });
    expect(entries.map((entry: { commit: string }) => entry.commit)).toEqual(all.filter((_, index) => index % 2 === 0).reverse());
    const named = hint.match(/for commit in ([^;]+);/)![1].split(' ');
    expect([named.length, named.at(-1)]).toEqual([10, all[0]]);
    expect(hint).toContain('These are 10 of 12: the command names the others when it is run again. ');
    expect(hint.length).toBeLessThan(5120);
    // The damaged lines stay until nothing is lost with them, and so does the mark.
    expect(steps(hint)).toEqual([`echo >> ${log}`, expect.stringMatching(/^echo .* && \(for commit in /)]);
    follow(hint, 'echo ');
    await mend(unreadableOf(await plan()).hint, 24);
    expect(commits().sort()).toEqual([...all].sort());
  }, externalTimeout(60_000));

  it('has the names of the commits in a repository with SHA-256', () => {
    const repo = path.join(base, 'long');
    git(['init', '-q', '--object-format=sha256', repo]);
    dated(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const shas = ['one', 'two', 'three'].map((name) => {
      writeFileSync(path.join(repo, 'f'), name);
      dated(repo, 'stash', 'push', '-q', '-u', '-m', name);
      return git(['rev-parse', 'refs/stash'], repo).stdout.trim();
    });
    expect(unreadableStash(repo, listStashEntries(repo))).toBeNull();
    const file = path.join(repo, '.git/logs/refs/stash');
    writeFileSync(file, readFileSync(file, 'utf8').replace(/\n.*\n/, '\nx\n'));
    const { report, items } = unreadableStash(repo, listStashEntries(repo))!;
    expect(report).toMatchObject({ listed: 2, logged: 3, entries: [{ commit: shas[1] }] });
    steps(items[0]!.advice()).forEach((command) => run('sh', ['-c', command]));
    expect(unreadableStash(repo, listStashEntries(repo))).toBeNull();
    expect(listStashEntries(repo).entries.map(({ sha }) => sha)).toEqual([shas[1], shas[2], shas[0]]);
  });
});

describe('a hint that is not followed to its end', () => {
  /** Runs what the hint says until something fails, as somebody does who stops there. Returns what failed. */
  function untilFailure(hint: string): string | undefined {
    return steps(hint).find((command) => run('sh', ['-c', command], { allowFailure: true }).status !== 0);
  }

  it.each([
    ['the last line is gone, and only refs/stash names its entry', ([one, two, three]: string[]) => `${one}\n${two}\n${three}\n`, null],
    // Once refs/stash is changed, the lines around the damaged one prove that nothing else is missing between them.
    ['the last line is gone, and another one is damaged', ([one, two, three]: string[]) => `${one}\n${two!.replace('Fixture', 'Fix\0\0re')}\n${three}\n`, null],
    ['the first line is gone, and refs/stash went back', ([, ...rest]: string[]) => rest.join('\n'), 1]
  ])('refuses the clone when Git cannot store an entry, and gets all back after that: %s', async (_name, change, back) => {
    const all = stash('one', 'two', 'three', 'four');
    logLines(change);
    if (back !== null) writeFileSync(ref, `${all[back]}\n`);
    writeFileSync(`${ref}.lock`, '');
    const failed = untilFailure(unreadableOf(await plan()).hint);
    expect(failed).toMatch(/^echo [0-9a-f]{40} > .* && .*stash store -m recovered (?:[0-9a-f]{40}|\$commit \|\| exit; done\))$/);
    expect(unreadableOf(await plan()).hint).toContain(MORE);
    expect(await caught(removeReposFromTask(root, taskRoot, ['app'], { force: true }))).toMatchObject({ code: 'BLOCKING_STATE' });
    rmSync(`${ref}.lock`);
    await recover(all);
  }, externalTimeout(60_000));

  it('refuses the clone until the last step, also when an entry that the log still names is stored by hand first', async () => {
    const all = stash('one', 'two', 'three', 'four');
    // Two lines together are gone, and only the later entry is named.
    logLines(([one, , , four]) => `${one}\n${four}\n`);
    const { hint } = unreadableOf(await plan());
    run('sh', ['-c', steps(hint)[0]!]);
    expect(found(hint).sort()).toEqual([all[1]!, all[2]!].sort());
    // The one that the log names is stored by the next command, and is among those that Git finds.
    expect(hint).toContain('<message> <commit>`, but not what the next command stores. Store again what it lacks with ');
    follow(hint, 'stash store -m <message>', { '<message>': 'three', '<commit>': all[1]! });
    expect(unreadableOf(await plan()).hint).toContain(MORE);
    await recover(all);
  }, externalTimeout(60_000));

  it('stops at the first of several entries that Git cannot store', async () => {
    const all = stash('one', 'two', 'three', 'four');
    logLines(([, two, , four]) => `x\n${two}\ny\n${four}\n`);
    const { hint } = unreadableOf(await plan());
    // Only the first one fails. Were it passed over, the last command would take away the line that still names it.
    lose(all[3]!);
    expect(untilFailure(hint)).toMatch(/^\(for commit in /);
    expect(commits()).toHaveLength(2);
    renameSync(path.join(base, all[3]!), objectFile(all[3]!));
    await recover(all);
  }, externalTimeout(60_000));

  it.each([
    ['both files are damaged', () => (writeFileSync(ref, 'x\n'), writeFileSync(log, 'x\n'))],
    ['refs/stash is empty and the log is gone', () => writeFileSync(ref, '')],
    ['refs/stash is a directory and the log is damaged', () => (mkdirSync(ref), writeFileSync(path.join(ref, 'x'), 'x'), writeFileSync(log, 'x\n'))],
    ['refs/stash is damaged and the log is a directory', () => (writeFileSync(ref, 'x\n'), mkdirSync(log), writeFileSync(path.join(log, 'x'), 'x'))],
    ['refs/stash names what is no entry, and the log is empty', () => (writeFileSync(ref, `${revision('HEAD')}\n`), writeFileSync(log, ''))]
  ])('can be followed to its end when nothing is found: %s', async (_name, damage) => {
    damage();
    const { hint } = unreadableOf(await plan());
    expect(found(hint)).toEqual([]);
    const [ready, clean] = steps(hint);
    run('sh', ['-c', ready!]);
    expect((await plan()).block).toEqual(['<unreadable-stash>']);
    expect(run('sh', ['-c', clean!], { allowFailure: true }).status).toBe(1);
    expect(existsSync(`${log}.new`)).toBe(false);
    expect(hint).toContain(`\`${clean}\`. When nothing was found, no line is left and it fails: then delete the stash with the next command. When nobody needs any of them, `);
    run('sh', ['-c', /it is enough to delete what is left with `([^`]+)`/.exec(hint)![1]!]);
    expect([existsSync(ref), existsSync(log), (await plan()).errors]).toEqual([false, false, []]);
  }, externalTimeout(60_000));

  it('warns of the commands that take away what shows the damage, and says to deal with the listed entries after it', async () => {
    const [, two] = stash('one', 'two', 'three');
    const kept = readFileSync(log);
    logLines((lines) => ['x', ...lines.slice(1)].join('\n'));
    const damaged = readFileSync(log);
    const { errors, block } = await plan();
    expect(block).toEqual(['<unreadable-stash>', '<stash-entries>']);
    const [unreadable, listed] = errors;
    expect(unreadable.hint).toContain(' Until this is mended, take out no entry except as said here, and do not run git gc: ');
    expect(listed).toEqual({
      reason: 'stash-entries', count: 2,
      hint: 'end deletes the clone of app with its 2 stash entries. Leave them alone for now: first do what the hint of unreadable-stash says, then run the command again, which says how to deal with them. Taking one out before that can remove what shows that others are missing, and end would then delete those with the clone.'
    });
    // This is why. The other commands that the operations guide names do the same.
    for (const args of [['stash', 'drop', '-q'], ['stash', 'pop', '-q'], ['gc', '-q'], ['maintenance', 'run', '--quiet'], ['reflog', 'expire', '--expire=never', 'refs/stash']]) {
      git(args, clone);
      git(['checkout', '-q', '.'], clone);
      git(['clean', '-fdq'], clone);
      expect((await plan()).block, args.join(' ')).toEqual(['<stash-entries>']);
      writeFileSync(log, damaged);
      writeFileSync(ref, `${kept.toString().trim().split('\n').at(-1)!.slice(41, 81)}\n`);
    }
    // remove-repo has no hint for the entries, and none that says to take one out.
    const refused = await caught(removeReposFromTask(root, taskRoot, ['app']));
    expect(refused.details.plan.app.blockers).toEqual([expect.objectContaining({ reason: 'unreadable-stash' }), { reason: 'stash-entries', forceable: true, count: 2 }]);
    expect(refused.hint).not.toMatch(/stash (?:pop|drop)/);
    await mend(unreadable.hint, 3);
    expect((await plan()).errors[0].hint).toMatch(/^end deletes the clone of app with its 3 stash entries\. For each one, newest first, apply it and commit or push the result \(`git -C \S+ stash pop`\), or drop it /);
    expect(commits()).toContain(two);
  }, externalTimeout(60_000));

  it('finds with its commands what only the log of the stash still names', async () => {
    const all = stash('one', 'two', 'three');
    logLines(([, two, three]) => `x\n${two}\n${three}\n`);
    const { hint } = unreadableOf(await plan());
    // Git takes the damaged line out, and the next one still names the entry.
    git(['gc', '-q'], clone);
    expect(git(['fsck'], clone).stdout).not.toContain('dangling commit');
    expect(found(hint)).toEqual([all[2]]);
  }, externalTimeout(60_000));
});

describe('something else where the files of the stash should be', () => {
  it('refuses a clone with a directory for the log or for refs/stash, and moves it away', async () => {
    const [newest] = stash('one', 'two');
    const kept = readFileSync(log);
    rmSync(log);
    mkdirSync(log);
    writeFileSync(path.join(log, 'x'), 'x');
    let hint = await expectRefused({ listed: 0, logged: null, entries: [part('logs/refs/stash', 'log', newest!)] });
    expect(hint).toContain('the log of the stash is a directory');
    expect(hint).toContain(MORE);
    await mend(hint, 1);
    expect(held()).toEqual(holds('two'));
    expect(readFileSync(path.join(clone, '.git/logs-refs-stash.old/x'), 'utf8')).toBe('x');

    // Git takes the refs in it for what was asked for.
    writeFileSync(log, kept);
    rmSync(ref);
    mkdirSync(ref);
    writeFileSync(path.join(ref, 'x'), `${revision('HEAD')}\n`);
    hint = await expectRefused({ listed: 0, logged: 2, entries: [part('refs/stash', 'file', newest!)] });
    expect(hint).toContain('it names the newest entry and is a directory');
    await mend(hint, 2);
    expect(held()).toEqual(holds('two', 'one'));

    rmSync(ref);
    mkdirSync(ref);
    follow(unreadableOf(await plan()).hint, '[ ! -d ');
    expect((await plan()).errors).toEqual([]);
  }, externalTimeout(60_000));

  it.each([
    ['a link to a branch', () => symlinkSync('heads/own', ref)],
    ['a symbolic ref to a branch', () => writeFileSync(ref, 'ref: refs/heads/own\n')]
  ])('leaves the branch alone when refs/stash is %s', async (_name, replace) => {
    stash('one', 'two');
    git(['branch', 'own'], clone);
    const own = revision('refs/heads/own');
    const lead = () => {
      rmSync(ref);
      replace();
    };
    lead();
    const hint = await expectRefused({ listed: 2, logged: 2, entries: [part('logs/refs/stash', 'log', own)] });
    await mend(hint, 2);
    expect([revision('refs/heads/own'), ...held()]).toEqual([own, ...holds('two', 'one')]);
    lead();
    follow(hint, 'update-ref --no-deref -d');
    expect([revision('refs/heads/own'), existsSync(ref), (await plan()).errors]).toEqual([own, false, []]);
  }, externalTimeout(60_000));

  it.each([
    ['a symbolic ref', () => writeFileSync(ref, 'ref: refs/heads/own\n'), 'refs/stash is a symbolic ref to refs/heads/own, which would move when an entry is stored. '],
    // Git stores through it as well, but does not list it as a ref, so it is replaced as one that is damaged.
    ['a link', () => symlinkSync('refs/heads/own', ref), 'Name the newest one again with ']
  ])('stores what is found in the stash and not in a branch, when refs/stash is %s to it', async (_name, replace, said) => {
    const all = stash('one', 'two', 'three');
    git(['branch', 'own'], clone);
    const own = revision('refs/heads/own');
    // Only a search finds the last one.
    logLines((lines) => `${lines.slice(0, 2).join('\n')}\n`);
    rmSync(ref);
    replace();
    const { hint } = unreadableOf(await plan());
    expect(hint).toContain(said);
    await recover(all);
    expect(revision('refs/heads/own')).toBe(own);
  }, externalTimeout(60_000));

  it('gets back what a log that is all damaged still names', async () => {
    const kept = (stash('one', 'two', 'three'), readFileSync(log, 'latin1').split('\n'));
    const cut = () => writeFileSync(log, `${kept[0]!.slice(0, 90)}\n${kept[1]!.replace(/> \d+ /, '> 0 ')}\n${kept[2]!.slice(0, 85)}`);
    cut();
    await mend(unreadableOf(await plan()).hint, 3);
    expect(held()).toEqual(holds('three', 'two', 'one'));

    // The same when refs/stash is damaged too, and names nothing.
    cut();
    writeFileSync(ref, '');
    await mend(unreadableOf(await plan()).hint, 3);
    expect(held()).toEqual(holds('three', 'two', 'one'));

    // The ref and the last line: once the ref names an entry again, only the damaged line shows that there was another.
    writeFileSync(log, `${kept.slice(0, 2).join('\n')}\n${kept[2]!.slice(0, 44)}`);
    writeFileSync(ref, '');
    const { hint, entries } = unreadableOf(await plan());
    expect(entries).toEqual([part('refs/stash', 'file', kept[1]!.slice(41, 81), IGNORED)]);
    expect(hint).toContain(MORE);
    run('sh', ['-c', steps(hint)[0]!]);
    expect(unreadableOf(await plan()).hint).toContain(MORE);
  }, externalTimeout(60_000));
});

describe('an entry that is not complete', () => {
  it.each([[0, 'newest', 0], [1, 'middle', 2], [2, 'oldest', 2]])('refuses a clone when the commit of entry %i, the %s, is missing', async (number, _name, listed) => {
    const names = ['three', 'two', 'one'];
    const lost = stash('one', 'two', 'three')[number]!;
    cpSync(path.join(clone, '.git'), path.join(base, 'backup'), { recursive: true });
    const message = git(['log', '-1', '--format=%s', lost], clone).stdout.trim();
    lose(lost);
    const hint = await expectRefused({
      listed, logged: 3,
      entries: [part(`stash@{${number}}`, 'commit', lost, { message, command: `git rev-parse --verify ${lost}^{commit}`, status: 128, stderr: expect.stringContaining('Needed a single revision') })]
    });
    follow(hint, 'cp -Rn ', { '<backup>': path.join(base, 'backup') });
    expect(held()).toEqual(holds(...names));
    expect((await plan()).block).toEqual(['<stash-entries>']);
    rmSync(objectFile(lost), { force: true });
    expect(follow(hint, 'fsck --no-reflogs')).toContain('dangling tree ');
    follow(hint, 'reflog delete ');
    expect(held()).toEqual(holds(...names.filter((_one, index) => index !== number)));
    expect((await plan()).block).toEqual(['<stash-entries>']);
  }, externalTimeout(60_000));

  it.each([['its tree', '^{tree}', 'tree'], ['its index', '^2', 'commit'], ['its untracked files', '^3', 'commit'], ['the content of a file', ':f', 'blob']])('refuses a clone when %s is missing', async (_name, suffix, type) => {
    const [, middle] = stash('one', 'two', 'three');
    const message = git(['log', '-1', '--format=%s', middle!], clone).stdout.trim();
    lose(revision(`${middle}${suffix}`));
    const hint = await expectRefused({
      listed: 3, logged: 3,
      entries: [part('stash@{1}', 'content', middle!, { message, command: 'git rev-list --objects --quiet --missing=allow-promisor --stdin', status: 128, stderr: expect.stringContaining(`missing ${type} object`) })]
    });
    expect((await plan()).block).toEqual(['<unreadable-stash>', '<stash-entries>']);
    follow(hint, 'reflog delete ');
    expect(held()).toEqual(holds('three', 'one'));
    expect((await plan()).block).toEqual(['<stash-entries>']);
  }, externalTimeout(60_000));

  it('has the oldest first, so that the commands work in the order in which they are printed, and one example of many', async () => {
    const all = stash(...Array.from({ length: 8 }, (_, index) => `s${index}`));
    lose(revision(`${all[5]}:f`));
    lose(all[1]!);
    const two = unreadableOf(await plan());
    expect(two.entries.map(({ entry, cause }: { entry: string; cause: string }) => `${entry} ${cause}`)).toEqual(['stash@{5} content', 'stash@{1} commit']);
    follow(two.hint, 'reflog delete ');
    expect(held()).toEqual(holds('s7', 's5', 's4', 's3', 's1', 's0'));

    const left = commits();
    left.forEach(lose);
    const { entries, hint, listed, logged } = unreadableOf(await plan());
    expect({ listed, logged }).toEqual({ listed: 0, logged: 6 });
    expect(entries.map(({ commit }: { commit: string }) => commit)).toEqual([...left].reverse());
    expect(hint).toContain('So many at once usually come from one thing');
    expect(hint).toContain('Cause commit (6 of 6), for example stash@{5}: ');
    expect(hint).toContain('All 6 are in the plan of app, in entries of the error unreadable-stash, each with its cause and, if it is known, its commit: do for every entry what the example with the same cause says, with the commit of that entry and not the one of the example. Take out the entry with the highest number first, ');
    expect(hint.length).toBeLessThan(5120);
  }, externalTimeout(60_000));
});

describe('a stash that is read completely', () => {
  it('is no reason to refuse beyond its entries, whatever became of it before', async () => {
    expect((await plan()).errors).toEqual([]);
    stash('one', 'two', 'three', 'four');
    const only = async (count: number) => expect((await plan()).errors).toEqual(count === 0 ? [] : [expect.objectContaining({ reason: 'stash-entries', count })]);
    await only(4);
    git(['stash', 'drop', '-q', 'stash@{1}'], clone);
    await only(3);
    git(['pack-refs', '--all'], clone);
    expect(existsSync(ref)).toBe(false);
    await only(3);
    // An entry that expired is not in the log any more.
    logLines((lines) => lines.slice(1).join('\n'));
    await only(2);
    git(['stash', 'pop', '-q'], clone);
    git(['checkout', '-q', '.'], clone);
    await only(1);
    git(['stash', 'clear'], clone);
    await only(0);
    // A message can name what looks like entries.
    const [other] = stash('five');
    git(['stash', 'drop', '-q'], clone);
    stash(`${other} ${other}`);
    await only(1);
  }, externalTimeout(60_000));

  it('is not looked at in a worktree, whose stash stays in the shared mirror', async () => {
    writeFileSync(path.join(worktree, 'f'), 'changed\n');
    dated(worktree, 'stash', 'push', '-q');
    writeFileSync(path.resolve(worktree, git(['rev-parse', '--git-common-dir'], worktree).stdout.trim(), 'refs/stash'), '');
    expect(((await endTask(root, taskRoot, false)) as any).plan.lib.errors).toEqual([]);
    expect(((await removeReposFromTask(root, taskRoot, ['lib'], { dryRun: true })) as any).plan.lib.blockers).toEqual([]);
  });

  it('is what Git lists when the repository has no files for refs', async () => {
    vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'reftable');
    rmSync(clone, { recursive: true });
    git(['clone', '-q', `file://${path.join(base, 'app.git')}`, clone]);
    vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'files');
    expect(existsSync(path.join(clone, '.git/reftable'))).toBe(true);
    const [newest, middle] = stash('one', 'two', 'three');
    expect((await plan()).errors).toEqual([expect.objectContaining({ reason: 'stash-entries', count: 3 })]);
    const content = revision(`${middle}:f`);
    lose(content);
    expect(unreadableOf(await plan()).entries).toEqual([expect.objectContaining({ entry: 'stash@{1}', cause: 'content', commit: middle })]);
    renameSync(path.join(base, content), objectFile(content));
    lose(newest!);
    // Git fails then, which is reported as it is.
    expect((await plan()).block).toEqual(['<git-stash-failed>']);
    expect(await caught(removeReposFromTask(root, taskRoot, ['app'], { dryRun: true }))).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { args: ['stash', 'list', '--format=%H%x09%gs'] } });
  }, externalTimeout(60_000));
});

describe('a stash that changes or a Git that gives no answer', () => {
  /** Puts a `git` first on PATH that does `instead` for a command that contains `match`. */
  function standIn(match: string, instead: string): void {
    const bin = path.join(base, 'bin');
    mkdirSync(bin, { recursive: true });
    const real = run('sh', ['-c', 'command -v git']).stdout.trim();
    writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"${match}"*) ${instead};; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
  }

  it('is not taken for a damaged one', async () => {
    stash('one', 'two');
    const list = listStashEntries(clone);
    stash('three');
    const changed = `The stash of ${clone} changed while it was read.`;
    expect(() => unreadableStash(clone, list)).toThrow(changed);
    // Git fails for all entries together and for none alone.
    standIn('rev-list --objects', `[ -e ${base}/once ] || { : > ${base}/once; exit 1; }`);
    expect(() => unreadableStash(clone, listStashEntries(clone))).toThrow(changed);
    expect(unreadableStash(clone, listStashEntries(clone))).toBeNull();
  });

  it('is reported in English, whatever language Git speaks otherwise', async () => {
    const [newest, middle] = stash('one', 'two', 'three');
    const file = revision(`${newest}:f`);
    lose(file);
    lose(middle!);
    vi.stubEnv('LC_ALL', 'xx_XX.UTF-8');
    standIn('', `[ "$LC_ALL" = C ] || { "$REAL" "$@" 2> "$0.said"; code=$?; sed 's/fatal:/fatal :/; s/missing/manquant/' "$0.said" >&2; exit $code; }`);
    vi.stubEnv('REAL', run('sh', ['-c', `PATH="\${PATH#*:}"; command -v git`]).stdout.trim());
    for (const args of [['rev-parse', '--verify', `${middle}^{commit}`], ['rev-list', '--objects', newest!]]) expect(git(args, clone, true).stderr, args[0]).toContain('fatal :');
    const { entries } = unreadableOf(await plan());
    expect(entries).toEqual([
      expect.objectContaining({ entry: 'stash@{1}', cause: 'commit', stderr: expect.stringContaining('fatal: ') }),
      expect.objectContaining({ entry: 'stash@{0}', cause: 'content', stderr: expect.stringContaining(file) })
    ]);
    expect(entries.map(({ stderr }: { stderr: string }) => /fatal :|manquant/.test(stderr))).toEqual([false, false]);
  }, externalTimeout(60_000));

  it('makes both commands fail when Git is killed while it looks at an entry', async () => {
    const [, middle] = stash('one', 'two', 'three');
    standIn('rev-list --objects', 'kill -9 $$');
    for (const call of [() => endTask(root, taskRoot, false), () => removeReposFromTask(root, taskRoot, ['app'], { force: true })]) {
      expect(await caught(call())).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { args: expect.arrayContaining(['rev-list', '--objects']) } });
    }
    lose(middle!);
    vi.stubEnv('PATH', process.env.PATH!.replace(`${base}/bin${path.delimiter}`, ''));
    standIn(`rev-parse --verify --quiet ${middle}`, 'kill -9 $$');
    expect(await caught(endTask(root, taskRoot, false))).toMatchObject({ code: 'GIT_CACHE_ERROR' });
  });
});

describe('a stash that becomes unreadable after the plan', () => {
  it('stops remove-repo before it writes a bundle, and leaves no restore point and no temporary ref', async () => {
    const [, middle] = stash('one', 'two', 'three');
    expect(() => requireStash('app', clone)).not.toThrow();
    vi.resetModules();
    vi.doMock('./shell.js', async () => {
      const actual = await vi.importActual<typeof import('./shell.js')>('./shell.js');
      let damaged = false;
      return {
        ...actual,
        git: (...given: Parameters<typeof actual.git>) => {
          // The restore point gets a ref for each stash entry first, and then the stash is read again.
          if (given[0][0] === 'update-ref' && !damaged) {
            damaged = true;
            lose(revision(`${middle}:f`));
          }
          return actual.git(...given);
        }
      };
    });
    try {
      const testing = await import('./testing/index.js');
      testing.useFakeCheckoutProvider();
      expect(await caught(testing.removeReposFromTask(root, taskRoot, ['app'], { force: true }))).toMatchObject({
        code: 'BLOCKING_STATE',
        message: 'The stash became unreadable before it was saved.',
        hint: expect.stringMatching(/^The stash of app cannot be read completely: Git lists 3 of 3 entries\. The checkout was not removed\. Until this is mended, .* stash@\{1\}: /),
        details: { repo: 'app', stash: { listed: 3, logged: 3, entries: [expect.objectContaining({ entry: 'stash@{1}', cause: 'content' })] } }
      });
    } finally {
      vi.doUnmock('./shell.js');
      vi.resetModules();
    }
    expect(readdirSync(path.join(taskRoot, 'context/restore-points/app'))).toEqual([]);
    expect(git(['for-each-ref', '--format=%(refname)', 'refs/betty'], clone).stdout).toBe('');
    expect(existsSync(clone)).toBe(true);
  }, externalTimeout(60_000));
});
