// Which revisions count when `end` and `remove-repo` look for unpushed commits. One Git process is asked about all of
// them, and an answer that it does not give, for whatever reason, must not pass for "there is no such commit": the
// commits would be left out of the list, and be lost when the clone is deleted.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repoDelivery } from './repo-delivery.js';
import { countCommits, listUnpushedCommits, unpushedRevisions } from './repo-reclaim.js';
import { git, makeTempDir, writeExecutable } from './testing/index.js';
import type { ManifestRepo } from './types.js';

const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];
const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
let base: string;
let repo: string;
let start: string;

beforeEach(async () => {
  base = await makeTempDir('betty-unpushed-revisions-');
  repo = path.join(base, 'repo');
  git(['init', '-q', '-b', 'main', repo]);
  start = commit('start');
  git(['update-ref', 'refs/remotes/origin/main', start], repo);
  for (const name of ['a-first', 'middle', 'z-last', 'work']) branch(name);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function commit(subject: string): string {
  git([...identity, 'commit', '-q', '--allow-empty', '-m', subject], repo);
  return git(['rev-parse', 'HEAD'], repo).stdout.trim();
}

/** A branch from the start commit with one commit, whose subject is the name of the branch. */
function branch(name: string): void {
  git(['checkout', '-q', '--detach', start], repo);
  git(['update-ref', `refs/heads/${name}`, commit(name)], repo);
  git(['symbolic-ref', 'HEAD', `refs/heads/${name}`], repo);
}

/** A clone of a checkout type that no plugin provides, on which every local branch counts. */
const entry = (baseSha: string | null = start): ManifestRepo => ({
  task_branch: 'middle', base_ref_resolved_sha: baseSha, runtime: { checkout: { type: 'other' }, materialization: { type: 'other' } }
} as unknown as ManifestRepo);

function listed(baseSha?: string | null): string[] {
  const { commits, error } = listUnpushedCommits(repo, entry(baseSha), { includeLocalBranches: true });
  expect(error).toBeNull();
  return commits.map(({ subject }) => subject).sort();
}

/** What is asked about, in order, and whether Git says yes when it is asked about that alone. */
function askedAlone(baseSha: string): string[] {
  const branches = git(['for-each-ref', '--format=%(refname)', 'refs/heads'], repo).stdout.trim().split('\n');
  return [...new Set(['HEAD', 'refs/heads/middle', ...branches]), baseSha].filter((revision) => git(['rev-parse', '--verify', '--quiet', `${revision}^{commit}`], repo, true).status === 0);
}

async function damage(revision: string, how: string): Promise<void> {
  const sha = git(['rev-parse', revision], repo).stdout.trim();
  const file = path.join(repo, '.git/objects', sha.slice(0, 2), sha.slice(2));
  const content = await fs.readFile(file);
  await fs.chmod(file, 0o644);
  if (how === 'missing') await fs.rm(file);
  if (how === 'empty') await fs.writeFile(file, '');
  if (how === 'garbage') await fs.writeFile(file, 'garbage!');
  if (how === 'truncated') await fs.writeFile(file, content.subarray(0, 30));
  if (how === 'unreadable') await fs.chmod(file, 0);
}

/** Puts a `git` first on PATH that runs `script` for one subcommand, with the real one in $GIT, and logs every call. */
async function fakeGit(subcommand: string, script: string): Promise<() => Promise<string[]>> {
  const log = path.join(base, 'calls');
  const bin = path.join(base, 'bin');
  await writeExecutable(bin, 'git', `#!/bin/sh\nGIT='${realGit}'\necho "$*" >> '${log}'\nif [ "$1" = '${subcommand}' ]; then\n${script}\nfi\nexec "$GIT" "$@"\n`);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  return async () => (await fs.readFile(log, 'utf8')).trim().split('\n');
}

describe('a damaged commit', () => {
  const kinds = ['missing', 'empty', 'garbage', 'truncated', ...(process.getuid?.() === 0 ? [] : ['unreadable'])];

  it.each(kinds.flatMap((how) => ['a-first', 'middle', 'z-last', 'work'].map((name) => [how, name] as const)))('that is %s, of %s, hides no other branch', async (how, name) => {
    await damage(name, how);
    // `work` is checked out, so HEAD is damaged with it, which is the first that is asked about.
    expect(listed()).toEqual(['a-first', 'middle', 'work', 'z-last'].filter((other) => other !== name));
    const { tips, exclusions } = unpushedRevisions(repo, entry(), { includeLocalBranches: true });
    expect([...tips, ...exclusions.slice(1)]).toEqual(askedAlone(start));
  });

  it.each(kinds)('that is %s, at the start of the task, fails the list as before instead of emptying it', async (how) => {
    git(['update-ref', '-d', 'refs/remotes/origin/main'], repo);
    git(['update-ref', '-d', 'refs/heads/main'], repo);
    await damage(start, how);
    const { commits, error } = listUnpushedCommits(repo, entry(), { includeLocalBranches: true });
    expect(commits).toEqual([]);
    expect(error).toMatchObject({ command: expect.stringContaining('git log'), status: 128 });
  });

  it('hides nothing when Git stops reading a long question, either', async () => {
    const names = Array.from({ length: 400 }, (_, index) => `${'long-'.repeat(40)}${index}`);
    const sha = git(['rev-parse', 'z-last'], repo).stdout.trim();
    execFileSync('git', ['update-ref', '--stdin'], { cwd: repo, input: names.map((name) => `create refs/heads/${name} ${sha}\n`).join('') });
    await damage('work', 'garbage');
    const { tips } = unpushedRevisions(repo, entry(), { includeLocalBranches: true });
    // With main, a-first, middle and z-last.
    expect(tips).toHaveLength(names.length + 4);
    expect(tips).not.toContain('HEAD');
  });
});

describe('an answer that is not the expected one', () => {
  // With these there are eleven questions and more, so that the last number has two digits.
  const more = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];

  it.each<[string, string]>([
    ['nothing, and success', 'exit 0'],
    ['nothing, and failure', 'exit 1'],
    ['everything, and failure', '"$GIT" "$@"; exit 3'],
    ['the first line, and then it is killed', '"$GIT" "$@" | head -n 1; kill -9 $$'],
    ['the first lines, and then it is terminated', '"$GIT" "$@" | head -n 5; kill -15 $$'],
    ['no last line break', 'printf %s "$("$GIT" "$@")"; exit 0'],
    ['a last line that is cut', 'all=$("$GIT" "$@"); printf %s "${all%?}"; exit 0'],
    ['lines of something else in between', 'echo hello; echo; "$GIT" "$@" | sed "s/^/note: commit 1\\n/"; echo commit; echo "commit 1 2"; echo "commit 999"; exit 0'],
    ['another order', '"$GIT" "$@" | sort -r; exit 0'],
    ['more than fits into the buffer', '"$GIT" "$@"; head -c 70000000 /dev/zero; exit 0']
  ])('%s: the list is complete and right all the same', async (_what, script) => {
    for (const name of more) branch(name);
    await damage('middle', 'missing');
    const expected = askedAlone(start);
    const calls = await fakeGit('cat-file', script);
    expect(listed()).toEqual(['a-first', ...more, 'work', 'z-last']);
    const { tips, exclusions } = unpushedRevisions(repo, entry(), { includeLocalBranches: true });
    expect([...tips, ...exclusions.slice(1)]).toEqual(expected);
    expect((await calls()).filter((call) => call.startsWith('cat-file')).length).toBe(2);
  });

  it('fails when Git does not start, where the branches cannot be listed', () => {
    vi.stubEnv('PATH', base);
    expect(() => listUnpushedCommits(repo, entry(), { includeLocalBranches: true })).toThrow(expect.objectContaining({ code: 'GIT_CACHE_ERROR' }));
  });
});

describe('names', () => {
  const odd = ["it's", 'a"b', 'c$d', 'e&f;g', 'h{i}', 'j|k', '(l)', '%(rest)', '%(objecttype)', 'commit', 'missing', 'HEAD', '\u00e9t\u00e9', 'nb\u00a0sp', 'ls\u2028x', 'refs/heads/middle'];

  it('of every kind are found, also ambiguous ones, and only those with white space cost a process of their own', async () => {
    // Like a commit that is not its own.
    const all = [...odd, git(['rev-parse', 'a-first'], repo).stdout.trim()];
    for (const name of all) branch(name);
    git(['checkout', '-q', 'work'], repo);
    for (const name of ['HEAD', 'middle', 'heads/middle']) git(['update-ref', `refs/tags/${name}`, start], repo);
    const calls = await fakeGit('none', ':');
    expect(listed()).toEqual(['a-first', 'middle', 'work', 'z-last', ...all].sort());
    const asked = (await calls()).filter((call) => call.startsWith('rev-parse') || call.startsWith('cat-file'));
    expect(asked).toHaveLength(3);
    // Git refuses these, so no branch has them.
    for (const name of ['a b', 'a\tb', 'a\nb', 'a:b', 'a^b', 'a~b']) expect(git(['check-ref-format', `refs/heads/${name}`], repo, true).status, name).not.toBe(0);
  });

  it('that somebody edited into the manifest do not shift the answers', () => {
    const everything = ['a-first', 'middle', 'start', 'work', 'z-last'];
    git(['update-ref', '-d', 'refs/remotes/origin/main'], repo);
    expect(listed()).toEqual(everything.filter((subject) => subject !== 'start'));
    for (const text of [`x\n${start}`, `${start}\n`, `${start} 0`, `${start}\n${start}`, ' ', '\n']) expect(listed(text), JSON.stringify(text)).toEqual(everything);
  });
});

describe('a count', () => {
  it('is no 0 when Git says nothing or something else', async () => {
    const revisions = unpushedRevisions(repo, entry(), { includeLocalBranches: true });
    expect(countCommits(repo, revisions)).toEqual({ count: 4, error: null });
    for (const script of ['exit 0', 'echo; exit 0', 'printf 4; exit 0', 'echo 4; kill -9 $$', 'echo warning; echo 4; exit 0']) {
      await fakeGit('rev-list', script);
      expect(countCommits(repo, revisions), script).toEqual({ count: null, error: { command: expect.stringContaining('git rev-list --count HEAD'), status: expect.any(Number), stderr: expect.any(String), stdout: expect.any(String) } });
    }
  });

  it('is not known, and does not fail status, when the branches of a clone cannot be listed', async () => {
    const args = ['status', '--porcelain'];
    const status = git(args, repo);
    expect(repoDelivery(repo, entry(), args, status)).toEqual({ commits: 1, unpushed: 4 });
    await fakeGit('for-each-ref', 'echo no refs >&2; exit 128');
    expect(repoDelivery(repo, entry(), args, status)).toEqual({ commits: null, unpushed: null, error: { command: 'git for-each-ref --format=%(refname) refs/heads', status: 128, stderr: 'no refs', stdout: '' } });
  });
});
