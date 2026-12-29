// end and remove-repo on a repository with a branch whose commit Git cannot give: they refuse it, say what to do, and go
// on once that is done. Before, they left the branch out and deleted what it held.
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnpushedRevisions } from './repo-reclaim.js';
import { bundleUnpushedCommits } from './task-end-archive.js';
import {
  addBusinessRepo, endTask, git, initRoot, jsonSchemaDirectory, makeTempDir, readManifest, removeReposFromTask, resetTestDistribution, restoreReposToTask, rootPaths, run,
  startTask, useFakeCheckoutProvider, writeRegistry
} from './testing/index.js';
import { externalTimeout } from './testing/external-timeout.js';
import { requireReadable, unreadableBranches, unreadableBranchesHint } from './unreadable-branches.js';

const runningAsRoot = process.getuid?.() === 0;
const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];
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
let remote: string;
let taskRoot: string;
/** The checkouts: a standalone clone and a worktree of the shared mirror, both on their task branch without a commit. */
let clone: string;
let worktree: string;
let taskBranch: string;

beforeEach(async () => {
  useFakeCheckoutProvider();
  base = await makeTempDir('betty-unreadable-');
  root = path.join(base, 'root');
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await initRoot(root);
  const source = path.join(base, 'source');
  git(['init', '-q', '-b', 'main', source]);
  commit(source, 'init');
  remote = path.join(base, 'app.git');
  git(['clone', '-q', '--bare', source, remote]);
  const entry = { git_url: `file://${remote}`, source_preference: 'git-url-first' as const, base_ref: 'main', read_only: false };
  await writeRegistry(root, { repos: { app: entry, lib: entry } });
  await addBusinessRepo(root, 'web', 'app', { type: 'fake', selectors: ['pkg-a'] });
  taskRoot = (await startTask(root, 'damaged', ['lib'], {}, { deps: 'off', refreshLocal: false, businessRepoPairs: ['web/app'] })).taskRoot as string;
  const { repos } = await readManifest(taskRoot);
  [clone, worktree, taskBranch] = [path.join(taskRoot, repos.app!.path), path.join(taskRoot, repos.lib!.path), repos.lib!.task_branch];
});

afterEach(() => {
  resetTestDistribution();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function commit(repo: string, subject: string): string {
  git([...identity, 'commit', '-q', '--allow-empty', '-m', subject], repo);
  return git(['rev-parse', 'HEAD'], repo).stdout.trim();
}

/** Two commits on a new branch of the clone, or on the task branch of the worktree, that no remote has. */
function work(repo: string, branch: string): { tip: string; below: string } {
  const now = git(['rev-parse', '--abbrev-ref', 'HEAD'], repo).stdout.trim();
  if (repo === clone) git(['checkout', '-q', '-b', branch, 'origin/main'], repo);
  const below = commit(repo, `${branch} one`);
  const tip = commit(repo, `${branch} two`);
  git(repo === clone ? ['checkout', '-q', now] : ['checkout', '-q', '--detach', 'HEAD~2'], repo);
  return { tip, below };
}

const gitDirectory = (repo: string) => path.resolve(repo, git(['rev-parse', '--git-common-dir'], repo).stdout.trim());
const refFile = (repo: string, branch: string) => path.join(gitDirectory(repo), 'refs/heads', branch);
const logFile = (repo: string, branch: string) => path.join(gitDirectory(repo), 'logs/refs/heads', branch);
const logLines = (branch: string, change: (lines: string[]) => string[]) => writeFileSync(logFile(clone, branch), `${change(readFileSync(logFile(clone, branch), 'utf8').trimEnd().split('\n')).join('\n')}\n`);
const objectFile = (repo: string, sha: string) => path.join(gitDirectory(repo), 'objects', sha.slice(0, 2), sha.slice(2));
const bytes = (file: string, ...more: number[]) => Buffer.concat([Buffer.from(file), Buffer.from(more)]);

interface Damage {
  cause: 'commit' | 'file' | 'name';
  /** Damages the branch; returns the name that is reported and what puts it back. */
  does: (repo: string, branch: string, tip: string) => { name: string; undo: () => void };
  said: RegExp;
  /** The commit that the plan gives: the last one, or the one before when that is lost. `seen`: it is not sure of it. */
  known?: 'tip' | 'below' | 'seen';
}

const replaced = (file: string, content: string) => {
  const kept = readFileSync(file);
  chmodSync(file, 0o644);
  writeFileSync(file, content);
  return () => writeFileSync(file, kept);
};
const moved = (from: string, to: string | Buffer) => {
  renameSync(from, to);
  return () => renameSync(to, from);
};

const DAMAGES: Record<string, Damage> = {
  'a missing commit': { cause: 'commit', does: (repo, branch, tip) => ({ name: branch, undo: moved(objectFile(repo, tip), path.join(base, 'object')) }), said: /Needed a single revision/, known: 'below' },
  'a damaged commit': { cause: 'commit', does: (repo, branch, tip) => ({ name: branch, undo: replaced(objectFile(repo, tip), 'garbage') }), said: /is corrupt/, known: 'below' },
  'an empty file': { cause: 'file', does: (repo, branch) => ({ name: branch, undo: replaced(refFile(repo, branch), '') }), said: /ignoring broken ref/, known: 'tip' },
  'garbage in its file': { cause: 'file', does: (repo, branch) => ({ name: branch, undo: replaced(refFile(repo, branch), 'garbage\n') }), said: /ignoring broken ref/, known: 'tip' },
  'a tree instead of a commit': {
    cause: 'commit',
    does: (repo, branch, tip) => ({ name: branch, undo: replaced(refFile(repo, branch), git(['rev-parse', `${tip}^{tree}`], repo).stdout) }),
    said: /Needed a single revision/,
    known: 'seen'
  },
  'a name that is not UTF-8': { cause: 'name', does: (repo, branch) => ({ name: `${branch}\uFFFD1`, undo: moved(refFile(repo, branch), bytes(refFile(repo, branch), 0xff, 0x31)) }), said: /Needed a single revision/ },
  'a name that Git does not allow': { cause: 'file', does: (repo, branch) => ({ name: `${branch} 2`, undo: moved(refFile(repo, branch), `${refFile(repo, branch)} 2`) }), said: /ignoring ref with broken name/, known: 'tip' }
};

async function caught(promise: Promise<unknown>): Promise<any> {
  return promise.then(() => { throw new Error('expected a refusal'); }, (error: unknown) => error);
}

const plan = async (repo: string) => ((await endTask(root, taskRoot, false)) as any).plan[repo];
const unreadableOf = (repoPlan: any) => repoPlan.errors.find((error: { reason?: string }) => error.reason === 'unreadable-branches');

const unreadable = (preview: any, repo: string) => preview.plan[repo].blockers.find((blocker: { reason: string }) => blocker.reason === 'unreadable-branches');

/** Both commands refuse the repo in every way they can be called, and name exactly this branch. */
async function expectRefused(repo: 'app' | 'lib', name: string, cause: string, said: RegExp, kept: string | null = null, lastSeen: string | null = null): Promise<string> {
  const reported = [{ branch: name, cause, commit: kept, lastSeen, command: expect.stringMatching(/^git (rev-parse|for-each-ref) /), status: expect.any(Number), stderr: expect.stringMatching(said) }];
  const dry = (await endTask(root, taskRoot, false)) as any;
  expect(dry.hasBlock).toBe(true);
  expect(dry.plan[repo].block).toEqual(['<unreadable-branches>']);
  expect(dry.plan[repo].errors).toEqual([{ reason: 'unreadable-branches', branches: reported, hint: expect.stringContaining(`The commits of branch ${name} of ${repo} cannot be read. end would lose the commits that only it holds: `) }]);
  expectValid('end-result.schema.json', { ok: true, command: 'end', data: dry });
  const { hint } = dry.plan[repo].errors[0];
  for (const options of [{}, { archiveUnpushed: true, archiveUntracked: true }]) {
    const refused = await caught(endTask(root, taskRoot, true, { ...options, reclaim: 'sync' }));
    expect(refused).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: 'Task has blocking repository state.', hint: `Commit, discard, export patches, or repair unreadable repos before end --execute. ${hint}` });
  }
  const advice = hint.slice(hint.indexOf(` ${name}: `));
  for (const force of [false, true]) {
    const preview = (await removeReposFromTask(root, taskRoot, [repo], { dryRun: true, force })) as any;
    expect(preview.hasBlock).toBe(true);
    const blocker = { reason: 'unreadable-branches', forceable: false, count: 1, detail: reported, hint: `The commits of branch ${name} of ${repo} cannot be read. The restore point could not hold the commits that only it holds, not even with --force.${advice}` };
    expect(preview.plan[repo].blockers).toContainEqual(blocker);
    expectValid('remove-repo-result.schema.json', { ok: true, command: 'remove-repo', data: preview });
    const refused = await caught(removeReposFromTask(root, taskRoot, [repo], { force }));
    expect(refused).toMatchObject({ code: 'BLOCKING_STATE', exitCode: 2, message: 'Repository state blocks removal.', hint: expect.stringContaining(blocker.hint) });
  }
  expect(existsSync(repo === 'app' ? clone : worktree)).toBe(true);
  return hint;
}

/** Runs a command of the hint as it is printed, with the placeholder filled in, in a POSIX shell: the first that starts so, or the one `at`. */
function follow(hint: string, start: string, values: Record<string, string> = {}, at = 0): string {
  const printed = [...hint.matchAll(/`([^`]+)`/g)].map((match) => match[1]!).filter((command) => command.replace(/^(?:rm -f \S+ && )?(?:git -C \S+ )?/, '').startsWith(start)).at(at);
  expect(printed, `${start} in ${hint}`).toBeDefined();
  const result = run('sh', ['-c', Object.entries(values).reduce((command, [placeholder, value]) => command.replace(placeholder, value), printed!)], { allowFailure: true });
  return result.stdout;
}

/** What the plan gives for one of the `DAMAGES`: the commit to keep, and the last one seen. */
const given = (known: Damage['known'], { tip, below }: { tip: string; below: string }) => [known === 'tip' ? tip : known === 'below' ? below : null, known === 'seen' ? tip : null] as const;
/** What the hint says when a log does not tell the last commit for sure. */
const LATER = 'The end of its log is damaged or names a commit that Git cannot read, so there can be later commits than ';

/** The causes that a hint for many branches names, with how many have each: those with an example, and those that come later. */
const causesOf = (hint: string) => [...hint.matchAll(/([a-z]+(?:, commit not known)?) \((\d+ of \d+)\)/g)].map((match) => `${match[1]}: ${match[2]}`).sort();

/**
 * Does for every branch what the hint says, and runs the command again until it has nothing more to say: when the paths are
 * long, the hint has not room for an example of each cause at once. `mend` gets the example with the name and the commit of
 * the branch in it.
 */
async function mendAll(repo: string, mend: (example: string, branch: { name: string; stem: string; cause: string }) => void): Promise<void> {
  const stemOf = (name: string) => name.split(/[\uFFFD ]/)[0]!;
  for (let round = 0; round < 5; round += 1) {
    const found = unreadableOf(await plan(repo));
    if (!found) return;
    const { hint, branches } = found as { hint: string; branches: Array<{ branch: string; cause: string; commit: string | null }> };
    const starts = branches.length > 2
      ? [...hint.matchAll(/ Cause .*?, for example (.*?): /g)].map((match) => ({ at: match.index, name: match[1]! }))
      : branches.map(({ branch }) => ({ at: hint.indexOf(` ${branch}: `), name: branch }));
    const examples = starts.map(({ at, name }, index) => ({ of: branches.find(({ branch }) => branch === name)!, text: hint.slice(at, starts[index + 1]?.at) }));
    for (const one of branches) {
      const example = examples.find(({ of }) => of === one) ?? examples.find(({ of }) => branches.length > 2 && of.cause === one.cause && !of.commit === !one.commit);
      if (!example) continue;
      const text = example.text.replaceAll(stemOf(example.of.branch), stemOf(one.branch));
      mend(one.commit ? text.replaceAll(example.of.commit!, one.commit) : text, { name: one.branch, stem: stemOf(one.branch), cause: one.cause });
    }
  }
  expect(unreadableOf(await plan(repo))).toBeUndefined();
}

describe('a branch whose commit cannot be read', () => {
  it.each(Object.entries(DAMAGES))('refuses a clone with a branch that has %s, wherever it is among the others', async (_name, { cause, does, said, known }) => {
    const branches = ['a-first', 'k-middle', 'z-last'].map((branch) => ({ branch, ...work(clone, branch) }));
    for (const { branch, tip, below } of branches) {
      const { name, undo } = does(clone, branch, tip);
      await expectRefused('app', name, cause, said, ...given(known, { tip, below }));
      // The commits of the others are listed as before.
      expect((await plan('app')).unpushed.map((one: { sha: string }) => one.sha).sort()).toEqual(branches.filter((one) => one.branch !== branch).flatMap((one) => [one.tip, one.below]).sort());
      undo();
    }
    expect((await plan('app')).errors).toEqual([]);
    expect((await plan('app')).unpushed).toHaveLength(6);
  }, externalTimeout(120_000));

  it.each(['a missing commit', 'a damaged commit', 'an empty file', 'garbage in its file', 'a tree instead of a commit'])('refuses a worktree whose task branch has %s', async (name) => {
    const { cause, does, said, known } = DAMAGES[name]!;
    const { tip, below } = work(worktree, taskBranch);
    const { undo } = does(worktree, taskBranch, tip);
    await expectRefused('lib', taskBranch, cause, said, ...given(known, { tip, below }));
    undo();
    expect((await plan('lib')).unpushed.map((one: { sha: string }) => one.sha)).toEqual([tip, below]);
  }, externalTimeout(60_000));

  it.skipIf(runningAsRoot)('refuses a clone with branches in a directory or a file that may not be read, which Git does not or hardly mention', async () => {
    const { tip } = work(clone, 'team/one');
    chmodSync(refFile(clone, 'team'), 0);
    const hint = await expectRefused('app', 'team/', 'permission', /^$/);
    follow(hint, 'chmod ');
    expect((await plan('app')).unpushed[0].sha).toBe(tip);
    // Git has the branch from the file of all branches then, and its commit is gone, too.
    git(['pack-refs', '--all'], clone);
    mkdirSync(refFile(clone, 'team'));
    chmodSync(refFile(clone, 'team'), 0);
    renameSync(objectFile(clone, tip), path.join(base, 'object'));
    const both = unreadableOf(await plan('app'));
    expect(both.branches.map((one: { branch: string; cause: string }) => `${one.cause} ${one.branch}`)).toEqual(['commit team/one', 'permission team/']);
    expect(both.hint).not.toContain('rm -f ');
    follow(both.hint, 'chmod ');
    renameSync(path.join(base, 'object'), objectFile(clone, tip));
    writeFileSync(refFile(clone, 'team/one'), `${tip}\n`);
    expect((await plan('app')).errors).toEqual([]);
    chmodSync(refFile(clone, 'team/one'), 0);
    follow(await expectRefused('app', 'team/one', 'permission', /ignoring broken ref/), 'chmod ');
    expect((await plan('app')).unpushed[0].sha).toBe(tip);
  }, externalTimeout(60_000));

  it('names every branch, and keeps the names and paths apart that a shell would split', async () => {
    const { tip } = work(clone, 'it\'s');
    work(clone, 'b(1)');
    renameSync(objectFile(clone, tip), path.join(base, 'object'));
    writeFileSync(refFile(clone, 'b(1)'), '');
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches.map((one: { branch: string }) => one.branch)).toEqual(['it\'s', 'b(1)']);
    expect(hint).toContain('The commits of branches it\'s, b(1) of app cannot be read. end would lose the commits that only they hold: ');
    follow(hint, 'update-ref --no-deref -d ');
    follow(hint, 'rm ', {}, -1);
    expect((await plan('app'))).toMatchObject({ block: [], unpushed: [] });
  });
});

describe('what the hint says', () => {
  it('brings a commit back that the remote has', async () => {
    const { tip } = work(clone, 'side');
    git(['push', '-q', 'origin', 'side'], clone);
    const lost = work(worktree, taskBranch);
    git(['push', '-q', 'origin', `${lost.tip}:refs/heads/other`], worktree);
    // One is missing, and the other damaged: Git stops at its object until that is moved away.
    renameSync(objectFile(clone, tip), path.join(base, 'object'));
    replaced(objectFile(worktree, lost.tip), 'garbage');
    follow(unreadableOf(await plan('app')).hint, 'fetch origin ');
    const { hint } = unreadableOf(await plan('lib'));
    follow(hint, 'fetch origin ');
    expect((await plan('lib')).block).toContain('<unreadable-branches>');
    renameSync(objectFile(worktree, lost.tip), path.join(base, 'damaged-object'));
    follow(hint, 'fetch origin ');
    const ended = (await endTask(root, taskRoot, true, { reclaim: 'sync' })) as any;
    expect(ended).toMatchObject({ dryRun: false, removedTaskRoot: taskRoot, unpushedBundles: [] });
  }, externalTimeout(60_000));

  it('keeps the commits before a lost one, and all when only the file of the branch was damaged', async () => {
    const side = work(clone, 'side');
    const other = work(clone, 'other');
    const own = work(worktree, taskBranch);
    renameSync(objectFile(clone, side.tip), path.join(base, 'object'));
    replaced(objectFile(worktree, own.tip), 'garbage');
    writeFileSync(refFile(clone, 'other'), '');
    const { hint } = unreadableOf(await plan('app'));
    const [damaged, broken] = [hint.slice(hint.indexOf(' side: '), hint.indexOf(' other: ')), hint.slice(hint.indexOf(' other: '))];
    follow(damaged, 'update-ref --no-deref refs/');
    follow(broken, 'echo ');
    follow(unreadableOf(await plan('lib')).hint, 'update-ref --no-deref refs/');
    expect(['side', 'other'].map((branch) => git(['rev-parse', branch], clone).stdout.trim())).toEqual([side.below, other.tip]);

    // Now they are unpushed commits like any other, and the archive has them.
    expect(await caught(endTask(root, taskRoot, true, { reclaim: 'sync' }))).toMatchObject({ message: 'Task has commits that no remote-tracking branch contains.' });
    const ended = (await endTask(root, taskRoot, true, { archiveUnpushed: true, reclaim: 'sync' })) as any;
    const fresh = path.join(base, 'fresh');
    git(['clone', '-q', `file://${remote}`, fresh]);
    for (const { bundle, refs } of ended.unpushedBundles) git(['fetch', '-q', bundle, ...refs.filter((ref: string) => ref !== 'HEAD').map((ref: string) => `${ref}:refs/heads/back/${ref}`)], fresh);
    for (const sha of [side.below, other.tip, own.below]) expect(git(['cat-file', '-t', sha], fresh).stdout.trim()).toBe('commit');
  }, externalTimeout(60_000));

  it('keeps the commit that a file with a name that Git does not allow still says, renames one that is not UTF-8, and makes the clone removable and restorable', async () => {
    const odd = work(clone, 'odd');
    const copy = work(clone, 'copy');
    renameSync(refFile(clone, 'odd'), bytes(refFile(clone, 'o'), 0xe9, 0x64));
    renameSync(refFile(clone, 'copy'), `${refFile(clone, 'copy')} 2`);
    const { hint } = unreadableOf(await plan('app'));
    expect(hint).toContain('`git -C ' + clone + ' branch -m "$(printf \'o\\351d\')" <new-name>`');
    follow(hint, 'branch -m ', { '<new-name>': 'odd' });
    // The file under the other name still says which commit it is.
    follow(hint, 'update-ref --no-deref refs/', { '<new-name>': 'copy' });
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'copy 2' })]);
    follow(hint, 'rm ');
    await removeReposFromTask(root, taskRoot, ['app'], { force: true });
    expect(existsSync(clone)).toBe(false);
    await restoreReposToTask(root, taskRoot, ['app']);
    for (const [branch, { tip }] of [['odd', odd], ['copy', copy]] as const) expect(git(['rev-parse', branch], clone).stdout.trim()).toBe(tip);
  }, externalTimeout(60_000));

  it('lets go of what nobody needs', async () => {
    const damaged = work(clone, 'damaged');
    work(clone, 'odd');
    for (const file of [refFile, logFile]) renameSync(file(clone, 'odd'), bytes(file(clone, 'odd'), 0xff));
    // Without a file of its own a branch is in the file that holds many. Newer versions of Git do not write that when a commit
    // is damaged, so the damage comes after it, and the branch that keeps its own file as well.
    git(['pack-refs', '--all'], clone);
    const missing = work(clone, 'missing');
    renameSync(objectFile(clone, missing.tip), path.join(base, 'object'));
    replaced(objectFile(clone, damaged.tip), 'garbage');
    // Git leaves this one out for its name.
    const packed = path.join(gitDirectory(clone), 'packed-refs');
    writeFileSync(packed, readFileSync(packed, 'latin1').replace(/(?=^\w+ refs\/remotes)/m, `${missing.below} refs/heads/z z\n`), 'latin1');
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches.map((one: { branch: string }) => one.branch)).toEqual(['damaged', 'missing', 'odd\uFFFD', 'z z']);
    expect(branches.map((one: { commit: string | null }) => one.commit)).toEqual([damaged.below, missing.below, null, null]);
    expect(hint).toContain(' Cause commit (2 of 4), for example damaged: ');
    expect(causesOf(hint)).toEqual(['commit: 2 of 4', 'file, commit not known: 1 of 4', 'name: 1 of 4']);
    expect(hint).toContain(' All 4 are in the plan of app, in branches of the error unreadable-branches, each with its cause and its commit, or lastSeen when the commit is not known for sure: ');
    await mendAll('app', (example) => follow(example, 'update-ref --no-deref -d '));
    expect(await plan('app')).toMatchObject({ block: [], unpushed: [], errors: [] });
    expect(((await endTask(root, taskRoot, true, { reclaim: 'sync' })) as any).removedTaskRoot).toBe(taskRoot);
  }, externalTimeout(60_000));
});

describe('the hint for a symbolic ref', () => {
  it('changes and deletes only that, and not the branch it leads to', async () => {
    const { tip, below } = work(clone, 'side');
    const target = () => git(['rev-parse', 'refs/heads/side'], clone).stdout.trim();
    git(['symbolic-ref', 'refs/heads/alias', 'refs/heads/side'], clone);
    renameSync(objectFile(clone, tip), path.join(base, 'object'));
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches.map((one: { branch: string }) => one.branch)).toEqual(['alias', 'side']);
    // The part for `alias` is the first.
    follow(hint, 'update-ref --no-deref refs/', { '<commit>': below });
    expect([target(), git(['rev-parse', 'refs/heads/alias'], clone).stdout.trim()]).toEqual([tip, below]);
    git(['symbolic-ref', 'refs/heads/alias', 'refs/heads/side'], clone);
    follow(hint, 'update-ref --no-deref -d ');
    expect(target()).toBe(tip);
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'commit' })]);
  });
});

describe('the hint for many branches', () => {
  it('has one complete example of each cause, with which every branch can be mended', async () => {
    const names = Array.from({ length: 4 }, (_, index) => index);
    const lost = names.map((index) => ({ branch: `lost-${index}`, ...work(clone, `lost-${index}`) }));
    const empty = names.map((index) => ({ branch: `empty-${index}`, ...work(clone, `empty-${index}`) }));
    names.forEach((index) => work(clone, `odd-${index}`));
    lost.forEach(({ tip }) => renameSync(objectFile(clone, tip), path.join(base, tip)));
    empty.forEach(({ branch }) => writeFileSync(refFile(clone, branch), ''));
    names.forEach((index) => renameSync(refFile(clone, `odd-${index}`), bytes(refFile(clone, `odd-${index}`), 0xff)));
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches.map((one: { branch: string; cause: string }) => `${one.cause} ${one.branch}`).sort()).toEqual([
      ...names.map((index) => `commit lost-${index}`), ...names.map((index) => `file empty-${index}`), ...names.map((index) => `name odd-${index}\uFFFD`)
    ].sort());
    expect(hint).toMatch(/^The commits of 12 branches of app cannot be read\. end would lose the commits that only they hold: .* cannot save them\. So many at once usually come from one thing, /);
    expect(hint).toContain(' Cause commit (4 of 12), for example lost-0: ');
    expect(causesOf(hint)).toEqual(['commit: 4 of 12', 'file: 4 of 12', 'name: 4 of 12']);
    const tips = new Map([...lost, ...empty].map((one) => [one.branch, one]));
    for (const { branch, tip } of lost) expect(follow(hint, 'rev-parse ', { '<branch>': branch }).trim()).toBe(tip);
    await mendAll('app', (example, { stem, cause }) => {
      if (cause === 'name') {
        follow(example, 'branch -m ', { '<new-name>': stem });
        return;
      }
      follow(example, cause === 'file' ? 'echo ' : 'update-ref --no-deref refs/');
      expect(git(['rev-parse', stem], clone).stdout.trim()).toBe(tips.get(stem)![cause === 'file' ? 'tip' : 'below']);
    });
    expect(await plan('app')).toMatchObject({ block: [], errors: [], unpushed: expect.objectContaining({ length: 4 + 8 + 8 }) });
  }, externalTimeout(60_000));

  it('gives every branch its own commit, so that no other is made at the commit of the example', async () => {
    const names = [0, 1, 2];
    const gone = names.map((index) => ({ branch: `gone-${index}`, ...work(clone, `gone-${index}`) }));
    const copies = names.map((index) => ({ branch: `copy-${index}`, ...work(clone, `copy-${index}`) }));
    const empty = work(clone, 'empty');
    writeFileSync(logFile(clone, 'empty'), Buffer.alloc(200));
    gone.forEach(({ branch }) => rmSync(refFile(clone, branch)));
    copies.forEach(({ branch }) => renameSync(refFile(clone, branch), `${refFile(clone, branch)} 2`));
    writeFileSync(refFile(clone, 'empty'), '');
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(Object.fromEntries(branches.map((one: { branch: string; commit: string | null }) => [one.branch, one.commit]))).toEqual({
      empty: null, ...Object.fromEntries(gone.map(({ branch, tip }) => [branch, tip])), ...Object.fromEntries(copies.map(({ branch, tip }) => [`${branch} 2`, tip]))
    });
    expect(causesOf(hint)).toEqual(['file, commit not known: 1 of 7', 'file: 3 of 7', 'gone: 3 of 7']);
    expect(hint).toContain('each with its cause and its commit, or lastSeen when the commit is not known for sure: do for every branch what the example with the same cause says, with the commit of that branch and not the one of the example. ');
    await mendAll('app', (example, { stem, cause }) => {
      if (stem === 'empty') {
        expect(follow(example, 'fsck ')).toContain(`dangling commit ${empty.tip}\n`);
        follow(example, 'echo ', { '<commit>': empty.tip });
        return;
      }
      follow(example, 'update-ref --no-deref refs/', { '<new-name>': stem });
      if (cause === 'file') follow(example, 'rm ');
    });
    const { errors, unpushed } = await plan('app');
    expect(errors).toEqual([]);
    expect(unpushed.map((one: { sha: string }) => one.sha).sort()).toEqual([...gone, ...copies, empty].flatMap(({ tip, below }) => [tip, below]).sort());
  }, externalTimeout(60_000));

  it('has a branch whose file is a link as the example, because the commands for others would write another branch', async () => {
    const tips = new Map(['empty-0', 'empty-1', 'empty-2', 'gone-0', 'gone-1', 'gone-2'].map((branch) => [branch, work(clone, branch).tip]));
    for (const branch of tips.keys()) rmSync(refFile(clone, branch));
    for (const branch of ['empty-0', 'empty-1']) writeFileSync(refFile(clone, branch), '');
    symlinkSync(refFile(clone, 'empty-0'), refFile(clone, 'empty-2'));
    symlinkSync('/nowhere/x', refFile(clone, 'gone-2'));
    const { hint } = unreadableOf(await plan('app'));
    expect(causesOf(hint)).toEqual(['file: 3 of 6', 'gone: 3 of 6']);
    expect(hint).toMatch(/ Cause file \(3 of 6\), for example empty-2: .* Cause gone \(3 of 6\), for example gone-2: /);
    await mendAll('app', (example, { cause }) => {
      follow(example, cause === 'file' ? 'echo ' : 'update-ref --no-deref refs/');
    });
    for (const [branch, tip] of tips) expect(git(['rev-parse', branch], clone).stdout.trim()).toBe(tip);
  }, externalTimeout(60_000));

  it.each([true, false])('mends two branches whose files are links to each other, with an older commit in the file of all branches: %s', async (packed) => {
    const tips = new Map(['one', 'two'].map((branch) => [branch, work(clone, branch).tip]));
    if (packed) git(['pack-refs', '--all'], clone);
    for (const [branch, other] of [['one', 'two'], ['two', 'one']] as const) {
      rmSync(refFile(clone, branch), { force: true });
      symlinkSync(refFile(clone, other), refFile(clone, branch));
    }
    const { hint } = unreadableOf(await plan('app'));
    for (const index of [0, 1]) follow(hint, 'update-ref --no-deref refs/', {}, index);
    for (const [branch, tip] of tips) expect(git(['rev-parse', branch], clone).stdout.trim()).toBe(tip);
    expect((await plan('app')).errors).toEqual([]);
  }, externalTimeout(60_000));

  it('says it for each of two branches, and stays short for any number, also with long names and paths', async () => {
    const long = `${'a-long-topic-of-the-team/'.repeat(3)}branch`;
    const [missing, broken] = [work(clone, `${long}-1`), work(clone, `${long}-2`)];
    work(clone, `${long}-3`);
    work(clone, `${long}-4`);
    renameSync(refFile(clone, `${long}-4`), `${refFile(clone, `${long}-4`)}.lock`);
    renameSync(objectFile(clone, missing.tip), path.join(base, 'object'));
    writeFileSync(refFile(clone, `${long}-2`), broken.tip.slice(0, 6));
    renameSync(refFile(clone, `${long}-3`), bytes(refFile(clone, `${long}-3`), 0xff));
    const deep = path.join(base, 'a-directory-with-a-long-name', 'another-one'.repeat(8), 'repos');
    await fs.mkdir(path.dirname(deep), { recursive: true });
    renameSync(path.dirname(clone), deep);
    const checkout = path.join(deep, path.basename(clone));
    const args = ['for-each-ref', '--format=%(refname)', 'refs/heads'];
    const given = git(args, checkout, false, { LC_ALL: 'C' });
    const found = unreadableBranches(checkout, { tips: [], exclusions: [], without: [`refs/heads/${long}-1`], branches: { args, result: given } });
    expect(found.map(({ report }) => report.cause)).toEqual(['commit', 'name', 'file', 'gone']);
    const locked = { report: { ...found[0]!.report, cause: 'permission' as const, commit: null }, advice: () => 'x'.repeat(2 * checkout.length + 2 * long.length + 100) };
    const hintOf = (branches: typeof found) => unreadableBranchesHint('app', checkout, branches, (they) => `Only ${they} them.`, 'the list');
    const [commit, name, file, gone] = found as [typeof locked, typeof locked, typeof locked, typeof locked];

    const two = hintOf([commit, file]);
    expect(two).toBe(`The commits of branches ${long}-1, ${long}-2 of app cannot be read. Only they hold them. ${long}-1: ${commit.advice()} ${long}-2: ${file.advice()} Then run the command again.`);
    const three = hintOf([commit, commit, commit]);
    expect(three).toBe(`The commits of 3 branches of app cannot be read. Only they hold them. Cause commit (3 of 3), for example ${long}-1: ${commit.advice()} ` +
      `All 3 are in the list, each with its cause and its commit, or lastSeen when the commit is not known for sure: do for every branch what the example with the same cause says, with the commit of that branch and not the one of the example. \`git -C ${checkout} rev-parse refs/heads/<branch>\` gives the commit that another one is at. Then run the command again.`);
    expect(hintOf([commit, name, file])).not.toContain('gives the commit that another one is at');
    // Odd names are no damage, and a backup can have older refs, so nothing is said of one cause for all.
    expect(hintOf([...Array(9).fill(name), ...Array(9).fill(gone), commit, file])).not.toContain('So many at once');
    expect(hintOf(Array(4).fill(file))).not.toContain('So many at once');
    expect(hintOf(Array(3).fill(name))).toContain(' All 3 are in the list, each with its cause: do for every branch what the example with the same cause says. Then ');
    expect(hintOf(Array(5).fill(file))).toContain('So many at once usually come from one thing');
    // Whatever the length of the directory for temporary files is.
    const measured = (text: string) => text.replaceAll(base, '/home/somebody/a-directory').length;
    const all = [commit, file, gone, locked, name].flatMap((one) => Array(500).fill(one));
    expect([measured(checkout) > 150, long.length > 80]).toEqual([true, true]);
    expect(measured(hintOf(all))).toBeLessThan(5120);
    // What has no room comes later: the first is always there, and shorter ones after it when they fit.
    const lengthy = { ...file, advice: () => 'x'.repeat(4000) };
    const short = { ...locked, advice: () => 'short' };
    expect(hintOf([lengthy, gone, name])).toContain('x The commands for cause gone (1 of 3), name (1 of 3) come when these branches are mended and the command is run again. All 3 ');
    expect(hintOf([{ ...commit, advice: () => 'x'.repeat(3000) }, lengthy, short])).toMatch(/x Cause permission \(1 of 3\), for example [^ ]+: short The commands for cause file \(1 of 3\) come when /);
    expect(hintOf([commit, short, short])).not.toContain('The commands for cause');
  }, externalTimeout(60_000));
});

describe('a branch that is gone while its log is not', () => {
  const packed = () => path.join(gitDirectory(clone), 'packed-refs');
  /** With every branch in the one file, a clone needs no other files for them. */
  const pack = () => git(['pack-refs', '--all'], clone);
  const causes = async (repo: string) => (unreadableOf(await plan(repo))?.branches ?? []).map((one: { branch: string; cause: string }) => `${one.cause} ${one.branch}`);
  const unpushed = async (repo: string) => (await plan(repo)).unpushed.map((one: { sha: string }) => one.sha);

  const LOSSES: Record<string, () => void> = {
    'whose own file is gone': () => rmSync(refFile(clone, 'side')),
    'of which only the file is left that an interrupted Git wrote': () => renameSync(refFile(clone, 'side'), `${refFile(clone, 'side')}.lock`),
    'whose file leads nowhere': () => {
      rmSync(refFile(clone, 'side'));
      symlinkSync('../../nowhere', refFile(clone, 'side'));
    },
    'whose line is gone from the file of all branches': () => {
      pack();
      writeFileSync(packed(), readFileSync(packed(), 'utf8').replace(/.* refs\/heads\/side\n/, ''));
    },
    'which was gone with the file of all branches': () => {
      pack();
      rmSync(packed());
      git(['update-ref', `refs/heads/${taskBranch}`, git(['rev-parse', 'HEAD'], source()).stdout.trim()], clone);
      git(['fetch', '-q', 'origin'], clone);
    }
  };
  const source = () => path.join(base, 'source');

  it.each(Object.entries(LOSSES))('refuses a clone with one %s, until it is made again or its log is deleted', async (_name, lose) => {
    const { tip, below } = work(clone, 'side');
    lose();
    const hint = await expectRefused('app', 'side', 'gone', /^$/, tip);
    expect(await unpushed('app')).toEqual([]);
    const locked = existsSync(`${refFile(clone, 'side')}.lock`);
    if (locked) {
      // One command alone changes nothing yet.
      follow(hint, 'update-ref --no-deref refs/');
      expect(await causes('app')).toEqual(['gone side']);
      follow(hint, 'rm ');
      expect(await causes('app')).toEqual(['gone side']);
    }
    follow(hint, 'update-ref --no-deref refs/');
    expect(await plan('app')).toMatchObject({ block: [], errors: [], unpushed: [{ sha: tip }, { sha: below }] });

    lose();
    if (locked) follow(hint, 'rm ');
    follow(hint, 'rm ', {}, -1);
    expect(await plan('app')).toMatchObject({ block: [], errors: [], unpushed: [] });
    expect(((await endTask(root, taskRoot, true, { reclaim: 'sync' })) as any).removedTaskRoot).toBe(taskRoot);
  }, externalTimeout(60_000));

  it('refuses one with all of them gone, and names each branch once whatever else is wrong with it', async () => {
    for (const branch of ['copy', 'cut', 'team/one', 'team/two', 'plain', 'odd']) work(clone, branch);
    git(['checkout', '-q', '--detach', 'origin/main'], clone);
    renameSync(refFile(clone, 'copy'), `${refFile(clone, 'copy')} 2`);
    writeFileSync(refFile(clone, 'cut'), '');
    renameSync(refFile(clone, 'odd'), bytes(refFile(clone, 'odd'), 0xff));
    // The commits of `copy` and `odd` are named by what is reported for the other name.
    expect(await causes('app')).toEqual(['name odd\uFFFD', 'file copy 2', 'file cut']);
    renameSync(path.join(gitDirectory(clone), 'refs/heads'), path.join(base, 'heads'));
    mkdirSync(path.join(gitDirectory(clone), 'refs/heads'));
    expect((await causes('app')).sort()).toEqual(['copy', 'cut', 'odd', 'plain', 'team/one', 'team/two'].map((branch) => `gone ${branch}`));
  }, externalTimeout(60_000));

  it('refuses a worktree whose task branch is gone, checked out or not, and does not look at those of other tasks', async () => {
    const start = git(['rev-parse', 'HEAD'], worktree).stdout.trim();
    const { tip, below } = work(worktree, taskBranch);
    git(['branch', 'other', tip], worktree);
    renameSync(refFile(worktree, taskBranch), path.join(base, 'branch'));
    // Another branch of the mirror, which stays, has the commits.
    expect((await plan('lib')).errors).toEqual([]);
    rmSync(refFile(worktree, 'other'));
    const hint = await expectRefused('lib', taskBranch, 'gone', /^$/, tip);
    follow(hint, 'update-ref --no-deref refs/');
    expect(await unpushed('lib')).toEqual([tip, below]);
    git(['checkout', '-q', taskBranch], worktree);
    rmSync(refFile(worktree, taskBranch));
    expect(await causes('lib')).toEqual([`gone ${taskBranch}`]);
    // `other` has a log without a branch too, and no command for this checkout deletes it.
    git(['checkout', '-q', '-f', '--detach', start], worktree);
    follow(hint, 'rm ');
    expect((await plan('lib')).errors).toEqual([]);
    expect(((await endTask(root, taskRoot, true, { reclaim: 'sync' })) as any).removedTaskRoot).toBe(taskRoot);
  }, externalTimeout(60_000));

  it.skipIf(runningAsRoot)('does not say that a branch or a log is gone that may not be read', async () => {
    const { tip } = work(worktree, taskBranch);
    // Two directories above the file may not be entered then, and only the upper one can be changed.
    const upper = refFile(worktree, 'task');
    expect(path.dirname(path.dirname(refFile(worktree, taskBranch)))).toBe(upper);
    chmodSync(upper, 0);
    const hint = await expectRefused('lib', taskBranch, 'permission', /^$/);
    expect(hint).toContain(`\`chmod -R u+rwX ${upper}\``);
    follow(hint, 'chmod ');
    expect((await unpushed('lib'))[0]).toBe(tip);
    work(clone, 'team/one');
    chmodSync(refFile(clone, 'team'), 0);
    expect(await causes('app')).toEqual(['permission team/']);
    chmodSync(refFile(clone, 'team'), 0o755);

    rmSync(refFile(clone, 'team/one'));
    chmodSync(logFile(clone, 'team/one'), 0);
    follow(await expectRefused('app', 'team/one', 'permission', /^$/), 'chmod ');
    expect(await causes('app')).toEqual(['gone team/one']);
    for (const [directory, name] of [['team', 'team/'], ['', 'refs/heads/']] as const) {
      chmodSync(logFile(clone, directory), 0);
      follow(await expectRefused('app', name, 'permission', /^$/), 'chmod ');
    }
    expect(await causes('app')).toEqual(['gone team/one']);
  }, externalTimeout(60_000));

  it.skipIf(runningAsRoot)('gives the topmost directory that may not be entered, because no other can be changed', async () => {
    work(clone, 'team/of/one');
    for (const directory of ['team/of', 'team']) chmodSync(refFile(clone, directory), 0o444);
    const { hint } = unreadableOf(await plan('app'));
    expect(hint).toContain(`team/of/: ${refFile(clone, 'team')} cannot be read. Make it readable, for example with \`chmod -R u+rwX ${refFile(clone, 'team')}\`.`);
    follow(hint, 'chmod ');
    expect((await plan('app')).errors).toEqual([]);
  });

  it('gives the newest commit that can be read, also when Git stops at one that is damaged', async () => {
    const { tip, below } = work(clone, 'side');
    rmSync(refFile(clone, 'side'));
    const undo = moved(objectFile(clone, tip), path.join(base, 'object'));
    // Only the last line names the lost commit, so it can be that line that is damaged.
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'gone', commit: null, lastSeen: below })]);
    expect(hint).toContain(`${LATER}${below}, the last one in it that Git can read. Look for them first: `);
    undo();
    replaced(objectFile(clone, tip), 'garbage');
    expect(unreadableOf(await plan('app')).branches).toEqual(branches);
    // Git cannot say then that this one is kept, but it is on the remote. The log still says that there was another.
    git(['push', '-q', 'origin', `${below}:refs/heads/kept`], clone);
    git(['fetch', '-q', 'origin'], clone);
    expect(unreadableOf(await plan('app')).branches).toEqual(branches);
    follow(hint, 'rm ', {}, -1);
    expect((await plan('app')).errors).toEqual([]);
  }, externalTimeout(60_000));

  it('refuses a clone with a symbolic ref to a deleted branch for the commits that only its log names', async () => {
    work(clone, 'side');
    git(['symbolic-ref', 'refs/heads/alias', 'refs/heads/side'], clone);
    git(['checkout', '-q', 'alias'], clone);
    const last = commit(clone, 'through the other name');
    git(['checkout', '-q', taskBranch], clone);
    git(['branch', '-q', '-D', 'side'], clone);
    const hint = await expectRefused('app', 'alias', 'gone', /^$/, last);
    follow(hint, 'update-ref --no-deref refs/');
    expect((await unpushed('app'))[0]).toBe(last);
    // Now it is a branch of its own.
    expect(git(['symbolic-ref', '--quiet', 'refs/heads/alias'], clone, true).status).toBe(1);
    git(['symbolic-ref', 'refs/heads/alias', 'refs/heads/side'], clone);
    follow(hint, 'rm ');
    expect(await plan('app')).toMatchObject({ block: [], errors: [], unpushed: [] });
  }, externalTimeout(60_000));

  it('gives commands that work for a copy of a log under a name that no branch can have', async () => {
    const { tip } = work(clone, 'side');
    renameSync(logFile(clone, 'side'), `${logFile(clone, 'side')} 2`);
    // The branch itself has the commits.
    expect((await plan('app')).errors).toEqual([]);
    git(['branch', '-q', '-D', 'side'], clone);
    const hint = await expectRefused('app', 'side 2', 'gone', /^$/, tip);
    follow(hint, 'update-ref --no-deref refs/', { '<new-name>': 'saved' });
    follow(hint, 'rm ');
    expect((await unpushed('app'))[0]).toBe(tip);
  }, externalTimeout(60_000));

  it('does not refuse for what a normal repository has', async () => {
    const { tip, below } = work(clone, 'side');
    // Commits that were replaced are in the log of a branch that is there, whatever way its file is spelled.
    git(['checkout', '-q', 'side'], clone);
    git([...identity, 'commit', '-q', '--allow-empty', '--amend', '-m', 'again'], clone);
    git(['checkout', '-q', taskBranch], clone);
    linkSync(logFile(clone, 'side'), logFile(clone, 'Side'));
    expect((await plan('app')).errors).toEqual([]);
    rmSync(logFile(clone, 'Side'));
    // An interrupted `git reflog expire` leaves its new file, and a synchronizing program one of its own.
    writeFileSync(`${logFile(clone, 'side')}.lock`, readFileSync(logFile(clone, 'side')));
    writeFileSync(logFile(clone, '.DS_Store'), Buffer.from([0, 0, 0, 1, 0xff]));
    writeFileSync(logFile(clone, 'empty'), '');
    expect((await plan('app')).errors).toEqual([]);

    git(['branch', '-q', '-m', 'side', 'team/side'], clone);
    git(['branch', '-q', '-c', 'team/side', 'team/copy'], clone);
    git(['branch', '-q', '-D', 'team/side', 'team/copy'], clone);
    // What was pushed is kept, also when the branch is lost.
    git(['branch', 'pushed', tip], clone);
    git(['push', '-q', 'origin', 'pushed'], clone);
    rmSync(refFile(clone, 'pushed'));
    // Without a log nothing shows that a branch was there.
    git(['config', 'core.logAllRefUpdates', 'false'], clone);
    git(['branch', 'quiet', below], clone);
    git(['branch', '-q', '-D', 'quiet'], clone);
    expect(await plan('app')).toMatchObject({ block: [], errors: [], unpushed: [] });
  }, externalTimeout(60_000));

  it('does not take a directory of logs, or the log of a branch above, for the log of a new branch in a worktree', async () => {
    work(worktree, taskBranch);
    for (const name of [path.dirname(taskBranch), `${taskBranch}/more`]) {
      git(['symbolic-ref', 'HEAD', `refs/heads/${name}`], worktree);
      expect((await plan('lib')).errors, name).toEqual([]);
    }
  });
});

describe('a log that is damaged at its end', () => {
  const inLast = (change: (last: string) => string) => () => {
    const lines = readFileSync(logFile(clone, 'side'), 'latin1').trimEnd().split('\n');
    writeFileSync(logFile(clone, 'side'), [...lines.slice(0, -1), change(lines.at(-1)!)].join('\n'), 'latin1');
  };
  /** What happens to the last line, whether Git goes on in it, and whether the plan is then sure of the last commit. */
  const ENDS: Record<string, { hurt: () => void; more: boolean; sure: boolean }> = {
    'was not written to its end, before Git went on in it': { hurt: inLast((last) => last.slice(0, last.indexOf('@') + 3)), more: true, sure: true },
    'has no end, before Git went on in it': { hurt: inLast((last) => last), more: true, sure: true },
    'was cut in a commit, before Git went on in it': { hurt: inLast((last) => last.slice(0, 60)), more: true, sure: false },
    'was cut in the first commit, so that both together are as long as those of SHA-256': { hurt: inLast((last) => last.slice(0, 24)), more: true, sure: false },
    'was not written to its end': { hurt: inLast((last) => last.slice(0, last.indexOf('@') + 3)), more: false, sure: false },
    'was cut in a commit': { hurt: inLast((last) => last.slice(0, 60)), more: false, sure: false },
    'has NULs in it': { hurt: inLast((last) => `${last.slice(0, 50)}${'\0'.repeat(last.length - 50)}\n`), more: false, sure: false },
    'is followed by NULs, before Git went on after them': { hurt: inLast((last) => `${last}\n${'\0'.repeat(99)}`), more: true, sure: false },
    'has a digit in it that is wrong': { hurt: inLast((last) => `${last.slice(0, 41)}${last[41] === '1' ? '2' : '1'}${last.slice(42)}\n`), more: false, sure: false }
  };
  const REFS: Record<string, (last: string) => void> = {
    gone: () => rmSync(refFile(clone, 'side')),
    file: () => writeFileSync(refFile(clone, 'side'), ''),
    commit: (last) => renameSync(objectFile(clone, last), path.join(base, last))
  };

  it.each(Object.entries(ENDS).flatMap(([end, how]) => Object.keys(REFS).map((cause) => [cause, end, how] as const)))('gives no older commit for the cause %s when the last line %s', async (cause, _end, { hurt, more, sure }) => {
    const { tip, below } = work(clone, 'side');
    hurt();
    git(['checkout', '-q', 'side'], clone);
    const all = more ? [below, tip, commit(clone, 'side three')] : [below, tip];
    git(['checkout', '-q', taskBranch], clone);
    REFS[cause]!(all.at(-1)!);
    const left = cause === 'commit' ? all.slice(0, -1) : all;
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches).toEqual([expect.objectContaining({ branch: 'side', cause, commit: sure ? left.at(-1) : null })]);
    // It says so first, and what is found then is all of it.
    const search = hint.indexOf('fsck --no-reflogs');
    expect([hint.includes(LATER), search > 0]).toEqual([!sure, !sure]);
    if (!sure) {
      expect(search).toBeLessThan(hint.search(/echo |update-ref --no-deref refs/));
      expect(follow(hint, 'fsck ')).toContain(`dangling commit ${left.at(-1)}\n`);
    }
    follow(hint, cause === 'file' ? 'echo ' : 'update-ref --no-deref refs/', { '<commit>': left.at(-1)! });
    expect(await plan('app')).toMatchObject({ block: [], errors: [], unpushed: [...left].reverse().map((sha) => ({ sha })) });
  }, externalTimeout(60_000));

  it('refuses a clone whose branch is gone with all that its log said, and no file that is no log', async () => {
    const { tip } = work(clone, 'side');
    rmSync(refFile(clone, 'side'));
    writeFileSync(logFile(clone, 'side'), Buffer.alloc(400));
    writeFileSync(logFile(clone, 'not a log'), Buffer.alloc(400));
    const hint = await expectRefused('app', 'side', 'gone', /^$/);
    expect(hint).toContain('so there can be later commits than those in it. Look for them first: ');
    expect(follow(hint, 'fsck ')).toContain(`dangling commit ${tip}\n`);
    // A copy of a log under a name that no branch can have counts for what it names.
    writeFileSync(logFile(clone, 'side 2'), `${tip} ${tip} Fixture <fix`);
    const { branches } = unreadableOf(await plan('app'));
    expect(branches).toEqual([expect.objectContaining({ branch: 'side', lastSeen: null }), expect.objectContaining({ branch: 'side 2', commit: null, lastSeen: tip })]);
    follow(unreadableOf(await plan('app')).hint, 'update-ref --no-deref refs/heads/<new-name>', { '<new-name>': 'saved', '<commit>': tip });
    follow(hint, 'rm ', {}, -1);
    expect((await plan('app')).errors).toEqual([]);
  }, externalTimeout(60_000));

  it('does not take a commit for one that is there because Git has heard of it', async () => {
    const { tip, below } = work(clone, 'side');
    git(['commit-graph', 'write', '--reachable'], clone);
    rmSync(refFile(clone, 'side'));
    renameSync(objectFile(clone, tip), path.join(base, 'object'));
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'gone', commit: null, lastSeen: below })]);
    follow(hint, 'update-ref --no-deref refs/', { '<commit>': below });
    expect(await plan('app')).toMatchObject({ block: [], errors: [], unpushed: [{ sha: below }] });
  }, externalTimeout(60_000));

  it('counts as sure what the log says before a commit that is lost with those below it', async () => {
    const { tip, below } = work(clone, 'side');
    git(['checkout', '-q', 'side'], clone);
    const last = commit(clone, 'side three');
    git(['checkout', '-q', taskBranch], clone);
    for (const sha of [tip, last]) renameSync(objectFile(clone, sha), path.join(base, sha));
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ cause: 'commit', commit: below, lastSeen: null })]);
    // Two lines have to agree about a commit that is not there.
    logLines('side', (lines) => lines.filter((_line, index) => index !== 2));
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ cause: 'commit', commit: null, lastSeen: below })]);
  }, externalTimeout(60_000));
});

describe('a branch that something other than Git changed', () => {
  const at = (ref: string) => git(['rev-parse', ref], clone).stdout.trim();

  it('refuses a clone when an older commit came back for a branch whose file is gone', async () => {
    work(clone, 'side');
    git(['pack-refs', '--all'], clone);
    git(['checkout', '-q', 'side'], clone);
    const last = commit(clone, 'side three');
    git(['checkout', '-q', taskBranch], clone);
    rmSync(refFile(clone, 'side'));
    const older = at('side');
    const hint = await expectRefused('app', 'side', 'moved', /^$/, last);
    expect(hint).toContain(`side: it is at ${older}, but its log says that it was at ${last} before something other than Git changed it, and nothing else has that commit. `);
    follow(hint, 'update-ref --no-deref refs/', { '<new-name>': 'saved' });
    expect([at('side'), at('saved'), (await plan('app')).errors]).toEqual([older, last, []]);
    git(['branch', '-q', '-D', 'saved'], clone);
    follow(hint, 'rm ');
    expect((await plan('app')).errors).toEqual([]);
    // Also when the log is not damaged and no longer names the older commit, because `git gc` shortened it.
    const { tip } = work(clone, 'other');
    logLines('other', (lines) => lines.slice(-1));
    writeFileSync(refFile(clone, 'other'), `${at('origin/main')}\n`);
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'other', cause: 'moved', commit: tip, lastSeen: null })]);
    logLines('other', (lines) => [...lines, 'x']);
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'other', cause: 'moved', commit: null, lastSeen: tip })]);
    // Or names a commit that has nothing to do with it.
    logLines('other', (lines) => lines.slice(0, 1));
    writeFileSync(refFile(clone, 'other'), `${older}\n`);
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'other', cause: 'moved', commit: tip, lastSeen: null })]);
  }, externalTimeout(60_000));

  it('refuses a worktree whose task branch was set back', async () => {
    const { tip, below } = work(worktree, taskBranch);
    writeFileSync(refFile(worktree, taskBranch), `${below}\n`);
    const hint = await expectRefused('lib', taskBranch, 'moved', /^$/, tip);
    // The other branches of the mirror stay when the worktree is deleted.
    follow(hint, 'update-ref --no-deref refs/', { '<new-name>': 'saved' });
    expect([git(['rev-parse', 'saved'], worktree).stdout.trim(), (await plan('lib')).errors]).toEqual([tip, []]);
    git(['branch', '-q', '-D', 'saved'], worktree);
    follow(hint, 'rm ');
    expect(await plan('lib')).toMatchObject({ block: [], errors: [], unpushed: [{ sha: below }] });
  }, externalTimeout(60_000));

  it('finds the commits of a branch that was lost and made anew, also when more was lost than its file', async () => {
    const { tip, below } = work(clone, 'side');
    const again = () => {
      rmSync(refFile(clone, 'side'));
      git(['checkout', '-q', '-b', 'side', 'origin/main'], clone);
      const other = commit(clone, 'side anew');
      git(['checkout', '-q', taskBranch], clone);
      return other;
    };
    again();
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'moved', commit: tip, lastSeen: null })]);
    renameSync(objectFile(clone, tip), path.join(base, 'object'));
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'moved', commit: null, lastSeen: below })]);
    expect(hint).toContain(LATER);
    follow(hint, 'update-ref --no-deref refs/', { '<new-name>': 'saved', '<commit>': below });
    expect((await plan('app')).errors).toEqual([]);

    // Two lines that ran together, of which the second does not go on from the first.
    const next = work(clone, 'other');
    const log = readFileSync(logFile(clone, 'other'), 'utf8').trimEnd();
    const main = at('origin/main');
    git(['checkout', '-q', '-B', 'other', main], clone);
    const last = commit(clone, 'other anew');
    git(['checkout', '-q', taskBranch], clone);
    writeFileSync(logFile(clone, 'other'), `${log}${main} ${last} Fixture <fixture@example.local> 1700000000 +0000\tcommit: other anew\n`);
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'other', cause: 'moved', commit: next.tip })]);
  }, externalTimeout(60_000));

  it.each([
    ['a symbolic ref', () => writeFileSync(refFile(clone, 'side'), 'ref: refs/heads/other\n')],
    ['a link', () => {
      rmSync(refFile(clone, 'side'));
      symlinkSync(refFile(clone, 'other'), refFile(clone, 'side'));
    }]
  ])('finds the commits of a branch whose file became %s to another branch, also while that one is damaged', async (_name, lead) => {
    const { tip, below } = work(clone, 'side');
    const other = work(clone, 'other');
    lead();
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'moved', commit: tip })]);
    // With a log that is damaged, too, it is refused also when what can be read is kept.
    logLines('side', (lines) => [...lines.slice(0, 2), lines[2]!.slice(0, 60)]);
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'moved', commit: null, lastSeen: below })]);
    git(['branch', 'kept', below], clone);
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'moved', commit: null, lastSeen: null })]);
    expect(hint).toContain(`side: it leads to another branch, at ${other.tip}, and has a log of its own. `);
    writeFileSync(refFile(clone, 'other'), '');
    const both = unreadableOf(await plan('app'));
    expect(both.branches.map((one: { branch: string }) => one.branch).sort()).toEqual(['other', 'side']);
    follow(both.hint.slice(both.hint.indexOf(' other: ')), 'echo ');
    expect(unreadableOf(await plan('app')).branches).toEqual(branches);
    expect(follow(hint, 'fsck ')).toContain(`dangling commit ${tip}\n`);
    follow(hint, 'update-ref --no-deref refs/', { '<commit>': tip });
    expect([at('side'), at('other'), (await plan('app')).errors]).toEqual([tip, other.tip, []]);
    lead();
    const kept = readFileSync(logFile(clone, 'side'));
    writeFileSync(logFile(clone, 'side'), Buffer.alloc(300));
    expect(unreadableOf(await plan('app')).branches).toEqual(branches);
    writeFileSync(logFile(clone, 'side'), kept);
    rmSync(logFile(clone, 'other'));
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'moved', commit: tip })]);
  }, externalTimeout(60_000));

  /** After `git gc` there is one more commit, and a power loss: the new file of the branch is gone, and of its line `left` is there. */
  const powerLoss = (repo: string, branch: string, left: (line: string) => string) => {
    const before = readFileSync(logFile(repo, branch), 'latin1');
    git(['pack-refs', '--all'], repo);
    git(['checkout', '-q', branch], repo);
    const last = commit(repo, `${branch} three`);
    git(['checkout', '-q', '--detach', 'HEAD~3'], repo);
    writeFileSync(logFile(repo, branch), before + left(readFileSync(logFile(repo, branch), 'latin1').slice(before.length)), 'latin1');
    rmSync(refFile(repo, branch));
    return last;
  };

  it.each([
    ['NULs', (line: string) => '\0'.repeat(line.length)],
    ['NULs and an end', (line: string) => `${'\0'.repeat(line.length - 1)}\n`],
    ['a part of the first commit', (line: string) => line.slice(0, 20)],
    ['a part of the second commit', (line: string) => line.slice(0, 60)]
  ])('refuses a clone when an older commit came back and the log goes on after that with %s', async (_name, left) => {
    const { tip } = work(clone, 'side');
    const last = powerLoss(clone, 'side', left);
    const hint = await expectRefused('app', 'side', 'moved', /^$/, null, tip);
    expect(hint).toContain(`side: it is at ${tip}, but its log goes on after that with something that cannot be read. ${LATER}${tip}, the last one in it that Git can read. Look for them first: `);
    expect(follow(hint, 'fsck ')).toContain(`dangling commit ${last}\n`);
    // Whoever stops after a command is still refused, or has the commit.
    follow(hint, 'update-ref --no-deref refs/', { '<new-name>': 'saved', '<commit>': last });
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'moved', commit: null, lastSeen: tip })]);
    follow(hint, 'rm ');
    expect(await plan('app')).toMatchObject({ block: [], errors: [], unpushed: [{ sha: last }, { sha: tip }, {}] });
    const ended = (await endTask(root, taskRoot, true, { archiveUnpushed: true, reclaim: 'sync' })) as any;
    expect(ended.unpushedBundles[0].commits).toContain(last);
  }, externalTimeout(60_000));

  it('refuses a worktree for the same, and names first what it can name', async () => {
    const { tip } = work(worktree, taskBranch);
    powerLoss(worktree, taskBranch, (line) => '\0'.repeat(line.length));
    follow(await expectRefused('lib', taskBranch, 'moved', /^$/, null, tip), 'rm ');
    expect((await plan('lib')).errors).toEqual([]);

    // The log names a commit from before the branch was made anew. It is not deleted before that one is kept.
    const lost = work(clone, 'side');
    rmSync(refFile(clone, 'side'));
    git(['branch', 'side', 'origin/main'], clone);
    appendFileSync(logFile(clone, 'side'), Buffer.alloc(150));
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'moved', commit: null, lastSeen: lost.tip })]);
    expect(hint).toContain('before something other than Git changed it');
    follow(hint, 'update-ref --no-deref refs/', { '<new-name>': 'saved', '<commit>': lost.tip });
    const { hint: then } = unreadableOf(await plan('app'));
    expect(then).toContain('its log goes on after that with something that cannot be read');
    follow(then, 'rm ');
    expect((await plan('app')).errors).toEqual([]);
  }, externalTimeout(60_000));

  it('gives the commands that lose nothing as the example for many', async () => {
    for (const branch of ['a-after', 'b-leads', 'c-before']) work(clone, branch);
    git(['pack-refs', '--all'], clone);
    work(clone, 'other');
    appendFileSync(logFile(clone, 'a-after'), Buffer.alloc(150));
    symlinkSync(refFile(clone, 'other'), refFile(clone, 'b-leads'));
    logLines('b-leads', (lines) => [...lines, 'x']);
    git(['checkout', '-q', 'c-before'], clone);
    commit(clone, 'c-before three');
    git(['checkout', '-q', taskBranch], clone);
    rmSync(refFile(clone, 'c-before'));
    logLines('c-before', (lines) => [...lines, 'x']);
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches.map((one: { branch: string }) => one.branch)).toEqual(['c-before', 'a-after', 'b-leads']);
    expect(hint).toContain(' Cause moved, commit not known (3 of 3), for example c-before: ');
    git(['branch', '-q', '-D', 'c-before'], clone);
    expect(unreadableOf(await plan('app')).branches.map((one: { branch: string }) => one.branch)).toEqual(['a-after', 'b-leads']);
  }, externalTimeout(60_000));

  it('takes no example for a branch with commits of its own from one that leads to another', async () => {
    const [lead, other, anew] = [work(clone, 'lead'), work(clone, 'other'), work(clone, 'z-anew')];
    writeFileSync(refFile(clone, 'lead'), 'ref: refs/heads/other\n');
    rmSync(refFile(clone, 'z-anew'));
    git(['checkout', '-q', '-b', 'z-anew', 'origin/main'], clone);
    const own = commit(clone, 'z-anew own');
    git(['checkout', '-q', taskBranch], clone);
    logLines('lead', (lines) => [...lines, 'x']);
    logLines('z-anew', (lines) => [...lines.slice(0, 3), 'x', ...lines.slice(3)]);
    writeFileSync(refFile(clone, 'other'), '');
    const tips = new Map([['lead', lead.tip], ['z-anew', anew.tip]]);
    expect(causesOf(unreadableOf(await plan('app')).hint)).toEqual(['file: 1 of 3', 'gone, commit not known: 1 of 3', 'moved, commit not known: 1 of 3']);
    follow(unreadableOf(await plan('app')).hint, 'echo ');
    work(clone, 'third');
    writeFileSync(refFile(clone, 'third'), '');
    const { hint } = unreadableOf(await plan('app'));
    expect(hint).toContain(' Cause moved, commit not known (2 of 3), for example z-anew: ');
    await mendAll('app', (example, { stem, cause }) => {
      if (cause === 'file') follow(example, 'echo ');
      else follow(example, 'update-ref --no-deref refs/', { '<new-name>': `saved-${stem}`, '<commit>': tips.get(stem)! });
    });
    const { unpushed } = await plan('app');
    expect(unpushed.map((one: { sha: string }) => one.sha)).toEqual(expect.arrayContaining([own, lead.tip, other.tip, anew.tip]));
  }, externalTimeout(60_000));

  it('mends the file of a branch that is checked out and has an older commit in the file of all branches', async () => {
    work(clone, 'side');
    git(['pack-refs', '--all'], clone);
    git(['checkout', '-q', 'side'], clone);
    const last = commit(clone, 'side three');
    writeFileSync(refFile(clone, 'side'), '');
    follow(await expectRefused('app', 'side', 'file', /ignoring broken ref/, last), 'echo ');
    expect([at('HEAD'), git(['status', '--porcelain'], clone).stdout, (await plan('app')).errors]).toEqual([last, '', []]);

    // What a link leads to is not written, and says nothing of this branch.
    const target = path.join(base, 'target');
    const cut = at('origin/main').slice(0, 20);
    writeFileSync(target, cut);
    rmSync(refFile(clone, 'side'));
    symlinkSync(target, refFile(clone, 'side'));
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'file', commit: last })]);
    follow(hint, 'echo ');
    expect([at('side'), readFileSync(target, 'utf8')]).toEqual([last, cut]);
  }, externalTimeout(60_000));

  it('does not take the commit in the file of all branches for the last one when a link hides it', async () => {
    const { tip } = work(clone, 'side');
    git(['pack-refs', '--all'], clone);
    git(['checkout', '-q', 'side'], clone);
    const last = commit(clone, 'side three');
    git(['checkout', '-q', taskBranch], clone);
    rmSync(refFile(clone, 'side'));
    symlinkSync('/nowhere/x', refFile(clone, 'side'));
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches).toEqual([expect.objectContaining({ branch: 'side', cause: 'commit', commit: last })]);
    expect(hint).toContain(`side: Git lists it at ${tip}, but does not find it by its name, because its file is damaged. That can be an older commit. `);
    const kept = readFileSync(logFile(clone, 'side'));
    logLines('side', (lines) => [lines[0]!, 'x']);
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ commit: null, lastSeen: tip })]);
    logLines('side', () => [...kept.toString().trimEnd().split('\n'), 'x']);
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ commit: null, lastSeen: last })]);
    rmSync(logFile(clone, 'side'));
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ commit: tip, lastSeen: null })]);
    writeFileSync(logFile(clone, 'side'), kept);
    follow(hint, 'update-ref --no-deref refs/');
    expect([at('side'), (await plan('app')).errors]).toEqual([last, []]);
  }, externalTimeout(60_000));

  it('is not what a branch looks like that Git changed', async () => {
    const run_ = (...args: string[]) => git([...identity, ...args], clone);
    const none = async (what: string) => expect((await plan('app')).errors, what).toEqual([]);
    const { tip, below } = work(clone, 'side');
    run_('checkout', '-q', 'side');
    run_('commit', '-q', '--allow-empty', '--amend', '-m', 'again');
    run_('reset', '-q', '--hard', below);
    run_('rebase', '-q', '--force-rebase', '--keep-empty', 'origin/main');
    await none('rewritten');
    run_('update-ref', 'refs/heads/side', tip);
    run_('branch', '-m', 'side', 'team/side');
    run_('branch', '-c', 'team/side', 'copy');
    run_('branch', '-f', 'copy', 'origin/main');
    run_('fetch', '-q', '.', '+origin/main:refs/heads/copy');
    run_('commit', '-q', '--allow-empty', '--amend', '-m', 'once more');
    await none('moved, copied and fetched');
    run_('reflog', 'expire', '--expire-unreachable=now', '--all');
    await none('expired in part');
    run_('gc', '-q', '--prune=now');
    run_('branch', '-q', '-D', 'copy');
    run_('branch', 'copy', 'origin/main');
    run_('reflog', 'expire', '--expire=now', 'refs/heads/team/side');
    await none('made anew and expired');
    // What is committed through another name is in both logs, and only one of them has what comes after that.
    run_('symbolic-ref', 'refs/heads/alias', 'refs/heads/copy');
    run_('checkout', '-q', 'alias');
    commit(clone, 'through the other name');
    run_('checkout', '-q', 'copy');
    run_('commit', '-q', '--allow-empty', '--amend', '-m', 'and changed');
    await none('through another name');
    run_('branch', '-m', 'copy', 'renamed');
    run_('branch', 'copy', 'origin/main');
    await none('through another name, for a branch that has a new one');
    run_('branch', '-q', '-D', 'copy');
    run_('symbolic-ref', 'refs/heads/alias', 'refs/heads/team/side');
    await none('through another name, which leads to another branch now');
  }, externalTimeout(60_000));

  // A power loss: the branch was written, and the line in its log was not, or not to its end.
  it.each([
    ['a commit', ['commit', '-q', '--allow-empty', '-m', 'side three']],
    ['a commit that replaces another', ['commit', '-q', '--allow-empty', '--amend', '-m', 'side two again']]
  ])('is not one that is newer than what is left of its log after %s', async (_name, change) => {
    work(clone, 'side');
    git(['checkout', '-q', 'side'], clone);
    git([...identity, ...change], clone);
    const text = readFileSync(logFile(clone, 'side'));
    const last = text.lastIndexOf('\n', text.length - 2) + 1;
    for (const length of [1, 20, 41, 60, 81, 100, text.indexOf('\t', last) - last, text.length - last - 4, text.length - last - 1]) {
      const left = text.subarray(0, last + length);
      for (const more of [0, text.length - last - length]) {
        writeFileSync(logFile(clone, 'side'), Buffer.concat([left, Buffer.alloc(more)]));
        expect((await plan('app')).errors, `${length} and ${more} NULs`).toEqual([]);
      }
    }
  }, externalTimeout(60_000));
});

describe('a branch that holds nothing', () => {
  it('does not block: one that was deleted, a new one, a symbolic ref to one that is gone, and those of other tasks', async () => {
    git(['checkout', '-q', '--detach'], clone);
    git(['branch', '-D', '-q', taskBranch], clone);
    git(['symbolic-ref', 'refs/heads/alias', 'refs/heads/gone'], clone);
    git(['symbolic-ref', 'refs/heads/round', 'refs/heads/round'], clone);
    git(['checkout', '-q', '--detach'], worktree);
    git(['branch', '-D', '-q', taskBranch], worktree);
    writeFileSync(path.join(gitDirectory(worktree), 'refs/heads/other-task'), '');
    expect((await plan('app')).errors).toEqual([]);
    expect((await plan('lib')).errors).toEqual([]);
    for (const repo of [clone, worktree]) git(['checkout', '-q', '--orphan', 'new'], repo);
    git(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '.'], clone);
    expect((await plan('app')).errors).toEqual([]);
    expect((await plan('lib')).errors).toEqual([]);
    // With all of them in one file there need be no directory for them.
    git(['pack-refs', '--all'], clone);
    rmSync(path.join(gitDirectory(clone), 'refs/heads'), { recursive: true });
    expect((await plan('app')).errors).toEqual([]);
  }, externalTimeout(60_000));

  it('does not make a name odd that has the replacement character itself, also next to one that only looks the same', async () => {
    const { tip } = work(clone, 'x\uFFFD');
    expect(await plan('app')).toMatchObject({ block: [], unpushed: [{ sha: tip }, {}] });
    git(['branch', 'x', tip], clone);
    renameSync(refFile(clone, 'x'), bytes(refFile(clone, 'x'), 0xfe));
    const { branches, hint } = unreadableOf(await plan('app'));
    expect(branches).toEqual([expect.objectContaining({ branch: 'x\uFFFD' })]);
    follow(hint, 'update-ref --no-deref -d ');
    expect(await plan('app')).toMatchObject({ block: [], unpushed: [{ sha: tip }, {}] });
  });

  it('is not taken for one that is damaged and checked out, whose name Git does not give', async () => {
    for (const [name, repo] of [['app', clone], ['lib', worktree]] as const) {
      git(['checkout', '-q', '-b', 'mine'], repo);
      const tip = commit(repo, 'mine');
      writeFileSync(refFile(repo, 'mine'), '');
      const { branches, hint } = unreadableOf(await plan(name));
      expect(branches).toEqual([expect.objectContaining({ branch: 'mine', stderr: 'warning: ignoring broken ref refs/heads/mine' })]);
      expect(unreadable(await removeReposFromTask(root, taskRoot, [name], { dryRun: true }), name)).toMatchObject({ detail: branches });
      follow(hint, 'echo ');
      expect(await plan(name)).toMatchObject({ block: [], unpushed: [{ sha: tip }] });
    }
  }, externalTimeout(60_000));
});

describe('a Git that gives no answer', () => {
  /** Puts a `git` first on PATH that does `instead` for a command that contains `match`. */
  async function standIn(match: string, instead: string): Promise<void> {
    const bin = path.join(base, 'bin');
    mkdirSync(bin, { recursive: true });
    const real = run('sh', ['-c', 'command -v git']).stdout.trim();
    writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"${match}"*) ${instead};; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
  }

  it.each([
    ['is killed when it is asked for a branch', 'rev-parse --verify --quiet refs/heads/side^{commit}', 'kill -9 $$'],
    ['fails to list the branches', 'for-each-ref --format=%(refname) refs/heads', 'exit 128'],
    ['is killed when it is asked what is lost with a log', '-c core.commitGraph=false rev-list --ignore-missing --not --remotes --not --stdin', 'kill -9 $$'],
    ['is killed when it is asked for the commits in a log', '-c core.commitGraph=false rev-list --ignore-missing --no-walk --stdin', 'kill -9 $$']
  ])('makes both commands fail when it %s', async (_name, match, instead) => {
    const { tip } = work(clone, 'side');
    work(clone, 'gone');
    rmSync(refFile(clone, 'gone'));
    // One process is asked about all branches. Only one that it does not say yes to is asked about alone.
    if (match.includes('refs/heads/side')) renameSync(objectFile(clone, tip), path.join(base, 'object'));
    await standIn(match, instead);
    for (const call of [() => endTask(root, taskRoot, false), () => endTask(root, taskRoot, true, { archiveUnpushed: true }), () => removeReposFromTask(root, taskRoot, ['app'], { force: true })]) {
      const { code, details } = await caught(call());
      expect([code, details.args.join(' ')]).toEqual(['GIT_CACHE_ERROR', match]);
    }
    expect(existsSync(clone)).toBe(true);
  });

  it('is not needed to see a damaged branch when Git speaks another language', async () => {
    work(clone, 'side');
    writeFileSync(refFile(clone, 'side'), '');
    vi.stubEnv('LC_ALL', 'xx_XX.UTF-8');
    // Stands for the translations, which need not be installed: what Git says is only known in English.
    await standIn('for-each-ref --format=%(refname) refs/heads', '[ "$LC_ALL" = C ] || { echo "translated: refs/heads/side" >&2; exit 0; }');
    expect(unreadableOf(await plan('app')).branches).toEqual([expect.objectContaining({ branch: 'side' })]);
  });

  it('makes end fail instead of taking a clone without its plugin for a worktree, whose other branches are not looked at', async () => {
    const { tip } = work(clone, 'side');
    resetTestDistribution();
    expect((await plan('app')).unpushed[0].sha).toBe(tip);
    await standIn('rev-parse --git-dir --git-common-dir', 'exit 1');
    expect(await caught(endTask(root, taskRoot, false))).toMatchObject({ code: 'GIT_CACHE_ERROR' });
  });

  it('makes the check fail when it does not know what is checked out, or when the branches change under it', () => {
    git(['checkout', '-q', '--detach'], clone);
    const nothing: UnpushedRevisions = { tips: [], exclusions: [], without: ['HEAD'], branches: null };
    expect(() => unreadableBranches(clone, nothing)).toThrow('git symbolic-ref HEAD failed');
    const args = ['for-each-ref', '--format=%(refname)', 'refs/heads'];
    const gone: UnpushedRevisions = { ...nothing, without: ['refs/heads/\uFFFD'], branches: { args, result: { stdout: 'refs/heads/\uFFFD\n', stderr: '', status: 0 } } };
    expect(() => unreadableBranches(clone, gone)).toThrow(`The branches of ${clone} changed while they were read.`);
  });
});

describe('a branch that becomes unreadable after the plan', () => {
  it('stops end and remove-repo before they write a bundle without it', async () => {
    const { tip } = work(clone, 'side');
    const manifest = await readManifest(taskRoot);
    const { app } = ((await endTask(root, taskRoot, false)) as any).plan;
    renameSync(objectFile(clone, tip), path.join(base, 'object'));
    const staging = path.join(base, 'staging');
    const error = await caught(bundleUnpushedCommits(taskRoot, manifest, { app }, staging, path.join(rootPaths(root).archive, 'x')));
    expect(error).toMatchObject({
      code: 'BLOCKING_STATE',
      message: 'A branch became unreadable before its commits were saved.',
      hint: expect.stringMatching(/^The commits of branch side of app cannot be read\. The checkout was not removed\. side: it is at /),
      details: { repo: 'app', branches: [expect.objectContaining({ branch: 'side' })] }
    });
    expect(readdirSync(path.join(staging, 'unpushed'))).toEqual([]);
    for (const branch of ['one', 'two']) {
      work(clone, branch);
      writeFileSync(refFile(clone, branch), '');
    }
    const several = await caught(bundleUnpushedCommits(taskRoot, manifest, { app }, staging, path.join(rootPaths(root).archive, 'x')));
    expect(several.details.branches).toHaveLength(3);
    expect(several.hint).toMatch(/^The commits of 3 branches of app cannot be read\. The checkout was not removed\. Cause commit \(1 of 3\), for example side: it is at .* cause file \(2 of 3\).* All 3 are in details\.branches, each with its cause and its commit, .*\. Then run the command again\.$/i);
    const fine: UnpushedRevisions = { tips: ['HEAD'], exclusions: [], without: [], branches: null };
    expect(requireReadable('app', clone, fine)).toBe(fine);
  });

  it('leaves no restore point and no temporary ref of a stash entry behind', async () => {
    const { tip } = work(clone, 'side');
    writeFileSync(path.join(clone, 'wip.txt'), 'wip\n');
    git([...identity, 'stash', 'push', '-q', '--include-untracked'], clone);
    vi.resetModules();
    vi.doMock('./shell.js', async () => {
      const actual = await vi.importActual<typeof import('./shell.js')>('./shell.js');
      return {
        ...actual,
        git: (...given: Parameters<typeof actual.git>) => {
          // The restore point gets a ref for each stash entry first, and then reads the branches again.
          if (given[0][0] === 'update-ref' && !given[0].includes('-d')) renameSync(objectFile(clone, tip), path.join(base, 'object'));
          return actual.git(...given);
        }
      };
    });
    try {
      const testing = await import('./testing/index.js');
      testing.useFakeCheckoutProvider();
      expect(await caught(testing.removeReposFromTask(root, taskRoot, ['app'], { force: true }))).toMatchObject({ code: 'BLOCKING_STATE', message: 'A branch became unreadable before its commits were saved.' });
    } finally {
      vi.doUnmock('./shell.js');
      vi.resetModules();
    }
    expect(readdirSync(path.join(taskRoot, 'context/restore-points/app'))).toEqual([]);
    expect(git(['for-each-ref', '--format=%(refname)', 'refs/betty'], clone).stdout).toBe('');
    expect(existsSync(clone)).toBe(true);
  }, externalTimeout(60_000));
});
