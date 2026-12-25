import { Ajv2020 } from 'ajv/dist/2020.js';
import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initRoot } from './init.js';
import { readManifest, writeManifest } from './manifest.js';
import { scanRepos } from './registry.js';
import { removeReposFromTask, restoreReposToTask } from './repo-removal.js';
import { latestRestorePoint, saveRestorePoint } from './restore-points.js';
import { git, run } from './shell.js';
import { addReposToTask, endTask, startTask } from './task.js';
import { jsonSchemaDirectory, makeTempDir } from './testing/index.js';

// What a command that moves checkouts into quarantine/ on the way reports about them.

const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const file of readdirSync(jsonSchemaDirectory()).filter((name) => name.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
}

function expectValid(schema: string, value: unknown): void {
  const validate = ajv.getSchema(schema);
  if (!validate || !validate(value)) {
    throw new Error(`${schema} rejected ${JSON.stringify(value)}: ${JSON.stringify(validate?.errors)}`);
  }
}

async function caught(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the command to fail');
}

let base = '';
let root = '';
let taskRoot = '';

beforeEach(async () => {
  base = await makeTempDir('betty-quarantine-report-');
  root = path.join(base, 'root');
  vi.stubEnv('BETTY_CONFIG_HOME', path.join(base, 'config'));
  for (const name of ['one', 'two', 'three']) {
    const dir = path.join(base, 'sources', name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'README.md'), name);
    git(['init', '-q', '-b', 'main'], dir);
    git(['add', '.'], dir);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'fixture'], dir);
  }
  await initRoot(root);
  await scanRepos(root, path.join(base, 'sources'), true);
  taskRoot = (await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false })).taskRoot as string;
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

function branchOf(directory: string): string {
  return git(['branch', '--show-current'], directory).stdout.trim();
}

// The task branch of `repo` is checked out in a worktree outside the task, so a fresh checkout of it fails.
async function blockCheckoutOf(repo: string): Promise<void> {
  const manifest = await readManifest(taskRoot);
  const entry = manifest.repos[repo];
  await fs.rm(path.join(taskRoot, entry.path), { recursive: true });
  git(['--git-dir', entry.cache, 'worktree', 'prune']);
  git(['--git-dir', entry.cache, 'worktree', 'add', '-q', path.join(base, `elsewhere-${repo}`), entry.task_branch]);
}

it('a resumed start names each checkout it quarantined, where it went and the branch it was given', async () => {
  const manifest = await readManifest(taskRoot);
  const [one, two, three] = ['one', 'two', 'three'].map((name) => path.join(taskRoot, manifest.repos[name].path));
  // one is off its task branch and keeps its own (detached) HEAD; two is on its task branch, which is renamed; three is
  // not a Git checkout any more and is moved as a directory.
  git(['checkout', '-q', '--detach'], one);
  git(['config', '--worktree', 'core.hooksPath', path.join(base, 'wrong-hooks')], two);
  await fs.rm(path.join(three, '.git'));

  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  expect(resumed).toMatchObject({ resumed: true, doctor: { ok: true } });
  expectValid('start-result.schema.json', { ok: true, command: 'start', data: resumed });
  const quarantined = resumed.quarantined as Array<{ repo: string; path: string; quarantineBranch: string | null }>;
  expect(quarantined).toEqual([
    { repo: 'one', path: expect.stringMatching(new RegExp(`^${path.join(taskRoot, 'quarantine', 'one-')}\\d+-[0-9a-f]+$`)), quarantineBranch: null },
    { repo: 'two', path: expect.stringMatching(new RegExp(`^${path.join(taskRoot, 'quarantine', 'two-')}\\d+-[0-9a-f]+$`)), quarantineBranch: expect.stringMatching(/^quarantine\/report\/two\//) },
    { repo: 'three', path: expect.stringMatching(new RegExp(`^${path.join(taskRoot, 'quarantine', 'three-')}\\d+-[0-9a-f]+$`)), quarantineBranch: null }
  ]);
  expect((await fs.readdir(path.join(taskRoot, 'quarantine'))).sort()).toEqual(quarantined.map((entry) => path.basename(entry.path)).sort());
  // The directory and the branch it was given share their suffix.
  expect(quarantined[1].quarantineBranch).toBe(`quarantine/report/two/${path.basename(quarantined[1].path).slice('two-'.length)}`);
  expect(branchOf(quarantined[1].path)).toBe(quarantined[1].quarantineBranch);
  expect(branchOf(quarantined[0].path)).toBe('');
  expect(await fs.readFile(path.join(quarantined[2].path, 'README.md'), 'utf8')).toBe('three');

  // A healthy task resumes without the field.
  expect(await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false })).not.toHaveProperty('quarantined');

  // Once quarantine/ is emptied, end lists the branch it was given among the quarantine branches it keeps.
  git(['--git-dir', manifest.repos.one.cache, 'worktree', 'remove', '--force', quarantined[0].path]);
  git(['--git-dir', manifest.repos.two.cache, 'worktree', 'remove', '--force', quarantined[1].path]);
  await fs.rm(quarantined[2].path, { recursive: true });
  const ended = await endTask(root, taskRoot, true, { reclaim: 'sync' });
  const prune = ended.worktreePrune as Array<{ quarantineBranches: string[] }>;
  expect(prune.flatMap((entry) => entry.quarantineBranches)).toEqual([quarantined[1].quarantineBranch]);
});

it('a resumed start that fails after it quarantined a checkout names it in the error details', async () => {
  const manifest = await readManifest(taskRoot);
  git(['checkout', '-q', '--detach'], path.join(taskRoot, manifest.repos.one.path));
  await blockCheckoutOf('two');

  const error = await caught(startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false }));
  expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { taskRoot } });
  expect(error.details.quarantined).toEqual([{ repo: 'one', path: expect.stringContaining(path.join(taskRoot, 'quarantine', 'one-')), quarantineBranch: null }]);
});

it('add-repo reports the unfinished checkouts it quarantined, on success and on failure', async () => {
  const manifest = await readManifest(taskRoot);
  // A checkout without a recorded baseline is unfinished; off its task branch it is also unhealthy.
  git(['checkout', '-q', '--detach'], path.join(taskRoot, manifest.repos.one.path));
  manifest.repos.one.base_ref_resolved_sha = null;
  await writeManifest(taskRoot, manifest);

  const added = await addReposToTask(root, taskRoot, ['one'], {}, { refreshLocal: false });
  expect(added).toMatchObject({ addedRepos: ['one'], quarantined: [{ repo: 'one', path: expect.stringContaining(path.join(taskRoot, 'quarantine', 'one-')), quarantineBranch: null }] });
  expectValid('add-repo-result.schema.json', { ok: true, command: 'add-repo', data: added });
  expect(await addReposToTask(root, taskRoot, ['one'], {}, { refreshLocal: false })).not.toHaveProperty('quarantined');

  // one is unfinished and unhealthy again, now on its task branch; two cannot be checked out again.
  const again = await readManifest(taskRoot);
  git(['config', '--worktree', 'core.hooksPath', path.join(base, 'wrong-hooks')], path.join(taskRoot, again.repos.one.path));
  again.repos.one.base_ref_resolved_sha = null;
  await writeManifest(taskRoot, again);
  await blockCheckoutOf('two');
  // A failure before anything moved names nothing.
  const error = await caught(addReposToTask(root, taskRoot, ['two'], {}, { refreshLocal: false }));
  expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR' });
  expect(error.details).not.toHaveProperty('quarantined');

  const failed = await caught(addReposToTask(root, taskRoot, ['one', 'two'], {}, { refreshLocal: false }));
  expect(failed).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { failureHooks: expect.any(Object) } });
  expect(failed.details.quarantined).toEqual([
    { repo: 'one', path: expect.stringContaining(path.join(taskRoot, 'quarantine', 'one-')), quarantineBranch: expect.stringMatching(/^quarantine\/report\/one\//) }
  ]);
});

it('restore-repo reports the leftover it quarantined before it provisioned a repo that had no checkout', async () => {
  const manifest = await readManifest(taskRoot);
  const repoPath = path.join(taskRoot, manifest.repos.two.path);
  await fs.rm(repoPath, { recursive: true });
  await removeReposFromTask(root, taskRoot, ['two'], { force: true });
  // An interrupted restore left something at the checkout path that is not a checkout.
  const point = (await latestRestorePoint(taskRoot, 'two'))!;
  point.state = 'restoring';
  await saveRestorePoint(taskRoot, point);
  await fs.mkdir(repoPath, { recursive: true });
  await fs.writeFile(path.join(repoPath, 'left-behind.txt'), 'partial');

  const restored = await restoreReposToTask(root, taskRoot, ['two']);
  expect(restored).toMatchObject({ restoredRepos: ['two'], quarantined: [{ repo: 'two', path: expect.stringContaining(path.join(taskRoot, 'quarantine', 'two-')), quarantineBranch: null }] });
  expectValid('restore-repo-result.schema.json', { ok: true, command: 'restore-repo', data: restored });
  const [moved] = restored.quarantined as Array<{ path: string }>;
  expect(await fs.readFile(path.join(moved.path, 'left-behind.txt'), 'utf8')).toBe('partial');
  expect(branchOf(repoPath)).toBe(manifest.repos.two.task_branch);
});

// A worktree whose checkout holds a submodule: Git refuses to move such a worktree, also with --force.
async function addSubmodule(checkout: string): Promise<string> {
  const sub = path.join(base, 'submodule-source');
  await fs.mkdir(sub, { recursive: true });
  await fs.writeFile(path.join(sub, 'lib.txt'), 'lib');
  git(['init', '-q', '-b', 'main'], sub);
  git(['add', '.'], sub);
  git(['commit', '-q', '-m', 'lib'], sub);
  git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor/lib'], checkout);
  git(['commit', '-q', '-m', 'add the submodule'], checkout);
  return git(['rev-parse', '--git-path', 'modules'], checkout).stdout.trim();
}

it('refuses to quarantine a worktree that holds submodule repositories instead of failing the move every time', async () => {
  const manifest = await readManifest(taskRoot);
  const one = path.join(taskRoot, manifest.repos.one.path);
  const modules = path.resolve(one, await addSubmodule(one));
  git(['config', '--worktree', 'core.hooksPath', path.join(base, 'wrong-hooks')], one);
  const task = path.basename(taskRoot);

  const error = await caught(startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false }));
  expect(error).toMatchObject({
    code: 'BLOCKING_STATE',
    message: 'Cannot move the checkout of one into quarantine/: Git cannot move a worktree that holds submodule repositories.',
    details: { repo: 'one', path: one, reason: 'submodules-initialized', modules, submodules: [expect.stringMatching(/^ [0-9a-f]{40} vendor\/lib/)], gitlinks: ['vendor/lib'], taskRoot }
  });
  expect(error.hint).toContain(`\`betty doctor ${task} --json\``);
  expect(error.hint).toContain(`\`betty doctor ${task} --repair --execute --json\``);
  expect(error.hint).toContain(`\`git submodule deinit --all --force\` in ${one} for those that .gitmodules registers and delete ${modules}`);
  expect(error.details).not.toHaveProperty('quarantined');
  // Nothing moved and nothing stays locked; the checkout keeps its task branch and its submodule.
  expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toEqual([]);
  expect(branchOf(one)).toBe(manifest.repos.one.task_branch);
  expect(await fs.readFile(path.join(one, 'vendor', 'lib', 'lib.txt'), 'utf8')).toBe('lib');
  expect(git(['--git-dir', manifest.repos.one.cache, 'worktree', 'list', '--porcelain']).stdout).not.toContain('locked');

  // After deinit the submodule is no longer checked out, but its repository is still in modules/, and Git still refuses.
  git(['submodule', 'deinit', '-q', '--all', '--force'], one);
  const again = await caught(startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false }));
  expect(again).toMatchObject({ code: 'BLOCKING_STATE', details: { reason: 'submodules-initialized', modules, submodules: [], gitlinks: [] } });

  // Without modules/ the checkout is quarantined as any other.
  await fs.rm(modules, { recursive: true });
  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  expect(resumed).toMatchObject({ resumed: true, quarantined: [{ repo: 'one', quarantineBranch: expect.stringMatching(/^quarantine\/report\/one\//) }] });
});

it('moves a checkout into quarantine under a worktree lock, so a prune of the mirror meanwhile cannot drop it', async () => {
  const manifest = await readManifest(taskRoot);
  const one = path.join(taskRoot, manifest.repos.one.path);
  git(['checkout', '-q', '--detach'], one);
  await fs.writeFile(path.join(one, 'work.txt'), 'kept');
  // A git whose `worktree move` lets another process's `git worktree prune` run between the rename of the directory
  // and the update of the mirror's record of it: the window in which a real prune of the shared mirror (an `end` of
  // another task, a pool fill, another start) removes the record of a worktree that is not locked. It records the
  // locks in force when the move runs.
  const realGit = run('sh', ['-c', 'command -v git']).stdout.trim();
  const bin = path.join(base, 'bin');
  await fs.mkdir(bin);
  const seen = path.join(base, 'locks.txt');
  await fs.writeFile(path.join(bin, 'git'), [
    '#!/bin/sh',
    'case " $* " in *" worktree move "*)',
    `  '${realGit}' --git-dir "$2" worktree list --porcelain > '${seen}'`,
    '  for arg; do from=$to; to=$arg; done',
    `  mv "$from" "$to" && '${realGit}' --git-dir "$2" worktree prune; mv "$to" "$from";;`,
    'esac',
    `exec '${realGit}' "$@"`,
    ''
  ].join('\n'));
  await fs.chmod(path.join(bin, 'git'), 0o755);
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);

  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  const [moved] = resumed.quarantined as Array<{ path: string }>;
  expect(await fs.readFile(seen, 'utf8')).toMatch(new RegExp(`locked betty quarantine one pid ${process.pid} at \\d+`));
  // The quarantined checkout is still a worktree of the mirror, with its HEAD and files, and no lock is left.
  expect(git(['status', '--porcelain'], moved.path).stdout).toBe('?? work.txt\n');
  expect(git(['--git-dir', manifest.repos.one.cache, 'worktree', 'list', '--porcelain']).stdout).not.toContain('locked');
});

// A gitlink entry pointing at a commit, as a submodule records it, without a checkout of the submodule.
function setGitlink(checkout: string, sha: string, message: string): void {
  git(['update-index', '--add', '--cacheinfo', `160000,${sha},vendor/lib`], checkout);
  git(['commit', '-q', '-m', message], checkout);
}

it('quarantines a checkout in the middle of a merge whose submodule conflicts but was never checked out, as Git can move it', async () => {
  const manifest = await readManifest(taskRoot);
  const one = path.join(taskRoot, manifest.repos.one.path);
  await fs.writeFile(path.join(one, '.gitmodules'), '[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = ../lib\n');
  git(['add', '.gitmodules'], one);
  setGitlink(one, '1'.repeat(40), 'add the submodule');
  git(['checkout', '-q', '-b', 'side'], one);
  setGitlink(one, '2'.repeat(40), 'move the submodule on side');
  git(['checkout', '-q', manifest.repos.one.task_branch], one);
  setGitlink(one, '3'.repeat(40), 'move the submodule on the task branch');
  // The merge stops on the submodule: `git submodule status` lists it as `U...`, but it has no checkout and no
  // repository under modules/, and `git worktree move` moves the checkout.
  expect(git(['merge', '-q', 'side'], one, true).status).not.toBe(0);
  expect(git(['submodule', 'status', '--recursive'], one).stdout).toMatch(/^U0{40} vendor\/lib$/m);

  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  expect(resumed).toMatchObject({ resumed: true, doctor: { ok: true }, quarantined: [{ repo: 'one', quarantineBranch: expect.stringMatching(/^quarantine\/report\/one\//) }] });
  const [moved] = resumed.quarantined as Array<{ path: string }>;
  expect(git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], moved.path).stdout.trim()).toBe(git(['rev-parse', 'side'], moved.path).stdout.trim());
});

it('restore-repo that fails after it quarantined a leftover names it in the error details', async () => {
  const manifest = await readManifest(taskRoot);
  const entry = manifest.repos.two;
  const repoPath = path.join(taskRoot, entry.path);
  await fs.rm(repoPath, { recursive: true });
  await removeReposFromTask(root, taskRoot, ['two'], { force: true });
  const point = (await latestRestorePoint(taskRoot, 'two'))!;
  point.state = 'restoring';
  await saveRestorePoint(taskRoot, point);
  await fs.mkdir(repoPath, { recursive: true });
  await fs.writeFile(path.join(repoPath, 'left-behind.txt'), 'partial');
  // The task branch is checked out in a worktree outside the task, so the fresh checkout after the quarantine fails.
  git(['--git-dir', entry.cache, 'worktree', 'prune']);
  git(['--git-dir', entry.cache, 'worktree', 'add', '-q', '-B', entry.task_branch, path.join(base, 'elsewhere-two'), 'main']);

  const error = await caught(restoreReposToTask(root, taskRoot, ['two']));
  expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { failedRepo: 'two', restoredRepos: [] } });
  expect(error.details.quarantined).toEqual([{ repo: 'two', path: expect.stringContaining(path.join(taskRoot, 'quarantine', 'two-')), quarantineBranch: null }]);
  expect(await fs.readFile(path.join(error.details.quarantined[0].path, 'left-behind.txt'), 'utf8')).toBe('partial');
});

// Git counts every gitlink of the index whose repository is there, also one that .gitmodules does not register (an
// embedded repository added with `git add`), on which `git submodule status` fails.
it('refuses to quarantine a worktree whose embedded repository Git counts as a submodule', async () => {
  const manifest = await readManifest(taskRoot);
  const one = path.join(taskRoot, manifest.repos.one.path);
  git(['clone', '-q', path.join(base, 'sources', 'two'), path.join(one, 'nested')]);
  git(['add', 'nested'], one);
  git(['commit', '-q', '-m', 'embed a repository'], one);
  git(['config', '--worktree', 'core.hooksPath', path.join(base, 'wrong-hooks')], one);

  const error = await caught(startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false }));
  expect(error).toMatchObject({ code: 'BLOCKING_STATE', details: { repo: 'one', reason: 'submodules-initialized', submodules: [], gitlinks: ['nested'] } });
  expect(error.hint).toContain('move any other repository that details.gitlinks lists out of the checkout');
  expect(await fs.readdir(path.join(taskRoot, 'quarantine'))).toEqual([]);

  // A `.git` that names no repository does not count, for Git either: the checkout is quarantined.
  await fs.rename(path.join(one, 'nested', '.git'), path.join(base, 'nested.git'));
  await fs.writeFile(path.join(one, 'nested', '.git'), 'not a repository\n');
  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  expect(resumed).toMatchObject({ resumed: true, quarantined: [{ repo: 'one' }] });
});

// A resume killed inside `git worktree move`: Git renamed the checkout into quarantine/ but had not yet recorded the
// new path, so the mirror's record still names the repo path, locked by the move.
async function killInsideMove(repo: string, copyName: string): Promise<{ checkout: string; copy: string }> {
  const manifest = await readManifest(taskRoot);
  const checkout = path.join(taskRoot, manifest.repos[repo].path);
  const copy = path.join(taskRoot, 'quarantine', copyName);
  git(['--git-dir', manifest.repos[repo].cache, 'worktree', 'lock', '--reason', `betty quarantine ${repo} pid 999999999 at ${Date.now()}`, checkout]);
  await fs.rename(checkout, copy);
  return { checkout, copy };
}

// The reason of the lock on `worktree` in a `git worktree list --porcelain` listing, null when it is not locked.
function lockIn(listing: string, worktree: string): string | null {
  const entry = listing.split('\n\n').find((block) => block.startsWith(`worktree ${worktree}\n`));
  return entry === undefined ? 'unregistered' : (/^locked ?(.*)$/m.exec(entry)?.[1] ?? null);
}

function lockOf(mirror: string, worktree: string): string | null {
  return lockIn(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout, worktree);
}

it('a resume killed inside the quarantine move does not keep every later resume from checking the repo out again', async () => {
  const manifest = await readManifest(taskRoot);
  const mirror = manifest.repos.one.cache;
  await fs.writeFile(path.join(taskRoot, manifest.repos.one.path, 'work.txt'), 'kept');
  // An older copy of one that is a plain directory, one that names the same administrative directory (its record was
  // dropped by a prune before moves were locked), and the quarantine lock of a checkout of another task.
  const plain = path.join(taskRoot, 'quarantine', 'one-0-00000000');
  await fs.mkdir(plain);
  const orphan = path.join(taskRoot, 'quarantine', 'one-0-0000000a');
  await fs.mkdir(orphan);
  await fs.copyFile(path.join(taskRoot, manifest.repos.one.path, '.git'), path.join(orphan, '.git'));
  const other = path.join(await fs.realpath(base), 'other-task-checkout');
  git(['--git-dir', mirror, 'worktree', 'add', '-q', '--detach', other]);
  git(['--git-dir', mirror, 'worktree', 'lock', '--reason', 'betty quarantine one pid 1 at 1', other]);
  const { checkout, copy } = await killInsideMove('one', 'one-1-deadbeef');
  const realCopy = await fs.realpath(copy);

  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  expect(resumed).toMatchObject({ resumed: true, doctor: { ok: true } });
  // The resume finished the quarantine: the copy is registered where it is, with its HEAD, index and files, unlocked,
  // and its task branch renamed, as the killed run would have left it, and it is listed.
  expect(resumed.quarantined).toEqual([{ repo: 'one', path: copy, quarantineBranch: 'quarantine/report/one/1-deadbeef' }]);
  expect(branchOf(copy)).toBe('quarantine/report/one/1-deadbeef');
  expect(git(['status', '--porcelain'], copy).stdout).toBe('?? work.txt\n');
  expect(lockOf(mirror, realCopy)).toBeNull();
  expect(branchOf(checkout)).toBe(manifest.repos.one.task_branch);
  // The other task's lock is left alone, and so are the older copies.
  expect(lockOf(mirror, other)).toBe('betty quarantine one pid 1 at 1');
  expect(await fs.readdir(plain)).toEqual([]);
});

// Git 2.48 and later can record a worktree with relative paths (`worktree.useRelativePaths`). The Git of this machine
// cannot write them, so the two records of a worktree are rewritten by hand, as Git 2.48 writes them from the real
// paths: the `gitdir` file of the administrative directory holds the path of `<worktree>/.git` relative to the
// directory, and the `.git` file of the worktree holds the path of the directory relative to the worktree.
async function relativeRecords(copy: string, recordedWorktree: string): Promise<void> {
  const admin = await fs.realpath(/^gitdir: (.*)$/m.exec(await fs.readFile(path.join(copy, '.git'), 'utf8'))![1]!);
  const realCopy = await fs.realpath(copy);
  const named = path.join(await fs.realpath(path.dirname(recordedWorktree)), path.basename(recordedWorktree));
  await fs.writeFile(path.join(admin, 'gitdir'), `${path.relative(admin, path.join(named, '.git'))}\n`);
  await fs.writeFile(path.join(copy, '.git'), `gitdir: ${path.relative(realCopy, admin)}\n`);
}

it('a resume killed inside the quarantine move finishes it also when the records are relative', async () => {
  const manifest = await readManifest(taskRoot);
  const mirror = manifest.repos.one.cache;
  await fs.writeFile(path.join(taskRoot, manifest.repos.one.path, 'work.txt'), 'kept');
  const { checkout, copy } = await killInsideMove('one', 'one-1-deadbeef');
  await relativeRecords(copy, checkout);
  expect(await fs.readFile(path.join(copy, '.git'), 'utf8')).toMatch(/^gitdir: \.\.\//);
  const realCopy = await fs.realpath(copy);

  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  expect(resumed).toMatchObject({ resumed: true, doctor: { ok: true } });
  expect(resumed.quarantined).toEqual([{ repo: 'one', path: copy, quarantineBranch: 'quarantine/report/one/1-deadbeef' }]);
  expect(branchOf(copy)).toBe('quarantine/report/one/1-deadbeef');
  expect(git(['status', '--porcelain'], copy).stdout).toBe('?? work.txt\n');
  expect(lockOf(mirror, realCopy)).toBeNull();
  expect(branchOf(checkout)).toBe(manifest.repos.one.task_branch);
});

// Git moves the directory first and rewrites the two records afterwards, so a resume killed inside `git worktree move`
// finds the `.git` file of the copy still holding the path Git wrote for the old place of the checkout. A repo path with
// more levels than quarantine/<copy> (repos/<group>/<repo>, the usual layout) makes that path wrong from the copy.
it('a resume killed inside the quarantine move finishes it when the records are relative and the checkout was deeper than the copy', async () => {
  const manifest = await readManifest(taskRoot);
  const mirror = manifest.repos.one.cache;
  const flat = path.join(taskRoot, manifest.repos.one.path);
  const deep = path.join(taskRoot, 'repos', 'group', 'one');
  await fs.mkdir(path.dirname(deep), { recursive: true });
  git(['--git-dir', mirror, 'worktree', 'move', flat, deep]);
  manifest.repos.one.path = 'repos/group/one';
  await writeManifest(taskRoot, manifest);
  await fs.writeFile(path.join(deep, 'work.txt'), 'kept');
  const copy = path.join(taskRoot, 'quarantine', 'one-1-deadbeef');
  git(['--git-dir', mirror, 'worktree', 'lock', '--reason', `betty quarantine one pid 999999999 at ${Date.now()}`, deep]);
  await fs.rename(deep, copy);
  // Relative records as Git 2.48 wrote them for the checkout at its old place.
  const admin = await fs.realpath(/^gitdir: (.*)$/m.exec(await fs.readFile(path.join(copy, '.git'), 'utf8'))![1]!);
  const oldPlace = path.join(await fs.realpath(path.dirname(deep)), 'one');
  await fs.writeFile(path.join(admin, 'gitdir'), `${path.relative(admin, path.join(oldPlace, '.git'))}\n`);
  await fs.writeFile(path.join(copy, '.git'), `gitdir: ${path.relative(oldPlace, admin)}\n`);

  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  expect(resumed.quarantined).toEqual([{ repo: 'one', path: copy, quarantineBranch: 'quarantine/report/one/1-deadbeef' }]);
  expect(branchOf(copy)).toBe('quarantine/report/one/1-deadbeef');
  expect(git(['status', '--porcelain'], copy).stdout).toBe('?? work.txt\n');
});

it('a resume killed after the quarantine move and before its unlock finishes it also when the record is relative', async () => {
  const manifest = await readManifest(taskRoot);
  const checkout = path.join(taskRoot, manifest.repos.one.path);
  const moved = path.join(taskRoot, 'quarantine', 'one-2-cafebabe');
  git(['--git-dir', manifest.repos.one.cache, 'worktree', 'lock', '--reason', `betty quarantine one pid 999999999 at ${Date.now()}`, checkout]);
  git(['--git-dir', manifest.repos.one.cache, 'worktree', 'move', '-f', '-f', checkout, moved]);
  await relativeRecords(moved, moved);

  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  expect(resumed).toMatchObject({ resumed: true, doctor: { ok: true } });
  expect(resumed.quarantined).toEqual([{ repo: 'one', path: moved, quarantineBranch: 'quarantine/report/one/2-cafebabe' }]);
  // The copy was given its quarantine branch, which frees the task branch for the new checkout. Whether the unlock that
  // follows finds a relative record is up to Git, and the Git of this machine (2.47) does not, so the lock is not read.
  expect(branchOf(moved)).toBe('quarantine/report/one/2-cafebabe');
  expect(branchOf(checkout)).toBe(manifest.repos.one.task_branch);
});

it('a resume killed after the quarantine move and before its unlock finishes the quarantine on the next resume', async () => {
  const manifest = await readManifest(taskRoot);
  // one was killed before its task branch was renamed, two after.
  const moved: Record<string, string> = {};
  for (const [repo, name] of [['one', 'one-2-cafebabe'], ['two', 'two-3-0badf00d']]) {
    const checkout = path.join(taskRoot, manifest.repos[repo].path);
    moved[repo] = path.join(taskRoot, 'quarantine', name);
    git(['--git-dir', manifest.repos[repo].cache, 'worktree', 'lock', '--reason', `betty quarantine ${repo} pid 999999999 at ${Date.now()}`, checkout]);
    git(['--git-dir', manifest.repos[repo].cache, 'worktree', 'move', '-f', '-f', checkout, moved[repo]]);
  }
  git(['branch', '-m', 'quarantine/report/two/3-0badf00d'], moved.two);
  // The moved copy of one still has the task branch, which the new checkout needs.
  expect(branchOf(moved.one)).toBe(manifest.repos.one.task_branch);

  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  expect(resumed).toMatchObject({ resumed: true, doctor: { ok: true } });
  expect(resumed.quarantined).toEqual([
    { repo: 'one', path: moved.one, quarantineBranch: 'quarantine/report/one/2-cafebabe' },
    { repo: 'two', path: moved.two, quarantineBranch: 'quarantine/report/two/3-0badf00d' }
  ]);
  for (const repo of ['one', 'two']) {
    expect(lockOf(manifest.repos[repo].cache, await fs.realpath(moved[repo]))).toBeNull();
    expect(branchOf(path.join(taskRoot, manifest.repos[repo].path))).toBe(manifest.repos[repo].task_branch);
  }
});

it('gives a quarantined checkout its quarantine branch before it unlocks it, so that a resume killed in between leaves the lock', async () => {
  const manifest = await readManifest(taskRoot);
  git(['config', '--worktree', 'core.hooksPath', path.join(base, 'wrong-hooks')], path.join(taskRoot, manifest.repos.one.path));
  // A git that records the worktrees and their locks when the task branch of the moved checkout is renamed.
  const realGit = run('sh', ['-c', 'command -v git']).stdout.trim();
  const bin = path.join(base, 'bin');
  await fs.mkdir(bin);
  const seen = path.join(base, 'rename.txt');
  await fs.writeFile(path.join(bin, 'git'), [
    '#!/bin/sh',
    `case " $* " in *" branch -m "*) '${realGit}' worktree list --porcelain > '${seen}';; esac`,
    `exec '${realGit}' "$@"`,
    ''
  ].join('\n'));
  await fs.chmod(path.join(bin, 'git'), 0o755);
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);

  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  const [moved] = resumed.quarantined as Array<{ path: string; quarantineBranch: string }>;
  expect(moved.quarantineBranch).toMatch(/^quarantine\/report\/one\//);
  const copy = await fs.realpath(moved.path);
  expect(lockIn(await fs.readFile(seen, 'utf8'), copy)).toMatch(new RegExp(`^betty quarantine one pid ${process.pid} at \\d+$`));
  expect(lockOf(manifest.repos.one.cache, copy)).toBeNull();
});

it('a resume killed inside the quarantine move whose copy is gone unlocks the record, so the prune drops it', async () => {
  const manifest = await readManifest(taskRoot);
  const mirror = manifest.repos.one.cache;
  const { checkout } = await killInsideMove('one', 'one-1-deadbeef');
  await fs.rm(path.join(taskRoot, 'quarantine'), { recursive: true });

  const added = await addReposToTask(root, taskRoot, ['one'], {}, { refreshLocal: false });
  expect(added).toMatchObject({ addedRepos: ['one'] });
  expect(added).not.toHaveProperty('quarantined');
  expect(lockOf(mirror, await fs.realpath(checkout))).toBeNull();
  expect(branchOf(checkout)).toBe(manifest.repos.one.task_branch);
});

it('a resume killed after the quarantine move and before the branch rename whose copy is gone unlocks the record, so the prune drops it', async () => {
  const manifest = await readManifest(taskRoot);
  const mirror = manifest.repos.one.cache;
  const checkout = path.join(taskRoot, manifest.repos.one.path);
  const copy = path.join(taskRoot, 'quarantine', 'one-2-cafebabe');
  // A worktree under quarantine/ that carries a lock this code did not write, deleted too.
  const foreign = path.join(taskRoot, 'quarantine', 'one-1-0000000b');
  git(['--git-dir', mirror, 'worktree', 'add', '-q', '--detach', foreign]);
  git(['--git-dir', mirror, 'worktree', 'lock', '--reason', 'kept by hand', foreign]);
  git(['--git-dir', mirror, 'worktree', 'lock', '--reason', `betty quarantine one pid 999999999 at ${Date.now()}`, checkout]);
  git(['--git-dir', mirror, 'worktree', 'move', '-f', '-f', checkout, copy]);
  // The moved copy still has the task branch, and its record holds it after the user empties quarantine/.
  expect(branchOf(copy)).toBe(manifest.repos.one.task_branch);
  const [realCopy, realForeign] = [await fs.realpath(copy), await fs.realpath(foreign)];
  await fs.rm(path.join(taskRoot, 'quarantine'), { recursive: true });

  const resumed = await startTask(root, 'report', ['one', 'two', 'three'], {}, { refreshLocal: false });
  expect(resumed).toMatchObject({ resumed: true, doctor: { ok: true } });
  expect(resumed).not.toHaveProperty('quarantined');
  expect(branchOf(checkout)).toBe(manifest.repos.one.task_branch);
  // The record of the deleted copy was unlocked and pruned; only the lock this code did not write is left.
  expect(lockOf(mirror, realCopy)).toBe('unregistered');
  expect(lockOf(mirror, await fs.realpath(checkout))).toBeNull();
  expect(lockOf(mirror, realForeign)).toBe('kept by hand');
  expect(git(['--git-dir', mirror, 'worktree', 'list', '--porcelain']).stdout.match(/^locked.*$/gm)).toEqual(['locked kept by hand']);
});

it('restore-repo whose final doctor check fails after it quarantined a leftover names it in the error details', async () => {
  const manifest = await readManifest(taskRoot);
  const repoPath = path.join(taskRoot, manifest.repos.two.path);
  await fs.rm(repoPath, { recursive: true });
  await removeReposFromTask(root, taskRoot, ['two'], { force: true });
  const point = (await latestRestorePoint(taskRoot, 'two'))!;
  point.state = 'restoring';
  await saveRestorePoint(taskRoot, point);
  await fs.mkdir(repoPath, { recursive: true });
  await fs.writeFile(path.join(repoPath, 'left-behind.txt'), 'partial');
  // Another repo of the task fails a doctor check that restore-repo does not touch.
  git(['config', '--worktree', 'core.hooksPath', path.join(base, 'wrong-hooks')], path.join(taskRoot, manifest.repos.one.path));

  const error = await caught(restoreReposToTask(root, taskRoot, ['two']));
  expect(error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Task doctor failed after restore-repo.', details: { taskRoot, doctor: expect.any(Object) } });
  expect(error.details.quarantined).toEqual([{ repo: 'two', path: expect.stringContaining(path.join(taskRoot, 'quarantine', 'two-')), quarantineBranch: null }]);
  expect(branchOf(repoPath)).toBe(manifest.repos.two.task_branch);
});
