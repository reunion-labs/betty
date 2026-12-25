import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitPath, hasMidGitState, probeRepoGit } from './git-state.js';
import { git } from './shell.js';
import { makeTempDir } from './testing/index.js';

let base = '';
let plain = '';
let mirror = '';
let linked = '';
let trace = '';

// The git processes started since the last call, from Git's own trace (one `start` event per process).
async function gitProcesses(): Promise<string[][]> {
  const events = await fs.readFile(trace, 'utf8').catch(() => '');
  await fs.rm(trace, { force: true });
  return events
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
    .filter((event) => event.event === 'start')
    .map((event) => (event.argv ?? []).slice(1));
}

beforeEach(async () => {
  base = await makeTempDir('betty-git-state-');
  plain = path.join(base, 'plain');
  mirror = path.join(base, 'mirror.git');
  linked = path.join(base, 'linked');
  await fs.mkdir(plain);
  git(['init', '-q', '-b', 'main'], plain);
  git(['commit', '-q', '--allow-empty', '-m', 'init'], plain);
  git(['clone', '-q', '--bare', plain, mirror]);
  git(['--git-dir', mirror, 'worktree', 'add', '-q', linked, 'main']);
  trace = path.join(base, 'trace.json');
  vi.stubEnv('GIT_TRACE2_EVENT', trace);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('hasMidGitState', () => {
  it('asks Git for all six state paths in one process', async () => {
    expect(hasMidGitState(plain)).toBe(false);
    expect(await gitProcesses()).toEqual([
      [
        'rev-parse',
        '--git-path', 'MERGE_HEAD',
        '--git-path', 'rebase-merge',
        '--git-path', 'rebase-apply',
        '--git-path', 'CHERRY_PICK_HEAD',
        '--git-path', 'REVERT_HEAD',
        '--git-path', 'BISECT_START'
      ]
    ]);
  });

  it('finds each state in a repository (relative paths) and in a linked worktree (absolute paths)', async () => {
    for (const item of ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START']) {
      for (const repo of [plain, linked]) {
        const marker = gitPath(repo, item);
        await fs.writeFile(marker, 'state\n');
        expect(hasMidGitState(repo)).toBe(true);
        await fs.rm(marker);
        expect(hasMidGitState(repo)).toBe(false);
      }
    }
    expect(gitPath(linked, 'MERGE_HEAD')).toBe(path.join(await fs.realpath(mirror), 'worktrees', 'linked', 'MERGE_HEAD'));
  });

  it('falls back to <repo>/.git/<item> when Git cannot answer', async () => {
    const notARepo = path.join(base, 'not-a-repo');
    await fs.mkdir(path.join(notARepo, '.git'), { recursive: true });
    expect(hasMidGitState(notARepo)).toBe(false);
    await fs.writeFile(path.join(notARepo, '.git', 'REVERT_HEAD'), 'state\n');
    expect(hasMidGitState(notARepo)).toBe(true);
  });

  it('asks for each path separately when a path spans lines', async () => {
    const odd = path.join(base, 'odd\nmirror.git');
    const oddLinked = path.join(base, 'odd-linked');
    git(['clone', '-q', '--bare', plain, odd]);
    git(['--git-dir', odd, 'worktree', 'add', '-q', oddLinked, 'main']);
    await gitProcesses();
    await fs.writeFile(path.join(odd, 'worktrees', 'odd-linked', 'BISECT_START'), 'state\n');
    expect(hasMidGitState(oddLinked)).toBe(true);
    // One batched call that cannot be split, then the separate calls up to the state that exists.
    expect((await gitProcesses()).map((argv) => argv.slice(0, 3))).toEqual([
      ['rev-parse', '--git-path', 'MERGE_HEAD'],
      ['rev-parse', '--git-path', 'MERGE_HEAD'],
      ['rev-parse', '--git-path', 'rebase-merge'],
      ['rev-parse', '--git-path', 'rebase-apply'],
      ['rev-parse', '--git-path', 'CHERRY_PICK_HEAD'],
      ['rev-parse', '--git-path', 'REVERT_HEAD'],
      ['rev-parse', '--git-path', 'BISECT_START']
    ]);
  });
});

describe('probeRepoGit', () => {
  const queries = ['--git-dir', '--show-toplevel', '--git-common-dir', '--is-bare-repository'] as const;

  function answers(results: Array<{ status: number; stdout: string }>): Array<{ status: number; stdout: string }> {
    return results.map((result) => ({ status: result.status, stdout: result.stdout.trim() }));
  }

  it('answers every query and the mid-state check from one git process, as the separate calls would', async () => {
    // A subdirectory gets relative answers (`../.git`, `../.git/<item>`), which must resolve against the repo path.
    const sub = path.join(plain, 'sub');
    await fs.mkdir(sub);
    for (const repo of [plain, sub, linked]) {
      const expected = answers(queries.map((query) => git(['rev-parse', query], repo, true)));
      const markers = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START'].map((item) => gitPath(repo, item));
      await gitProcesses();
      const probe = probeRepoGit(repo);
      expect(answers(queries.map((query) => probe.revParse(query)))).toEqual(expected);
      expect(probe.midGitState()).toBe(false);
      // Each state on its own, so every one of the six answers is read from its own line.
      for (const marker of markers) {
        await fs.writeFile(marker, 'state\n');
        expect({ marker, midGitState: probe.midGitState() }).toEqual({ marker, midGitState: true });
        await fs.rm(marker);
      }
      expect(probe.midGitState()).toBe(false);
      expect(await gitProcesses()).toEqual([
        ['rev-parse', ...queries, ...['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START'].flatMap((item) => ['--git-path', item])]
      ]);
    }
  });

  it('falls back to the separate calls when the batched one fails, and still finds a mid-state', async () => {
    // `--show-toplevel` fails outside a work tree, so the batched call exits non-zero.
    const notARepo = path.join(base, 'not-a-repo');
    await fs.mkdir(notARepo);
    // In the bare mirror Git still answers `--git-path`; outside a repository the answer is `<repo>/.git/<item>`.
    const markers = new Map([
      [mirror, gitPath(mirror, 'MERGE_HEAD')],
      [notARepo, path.join(notARepo, '.git', 'REVERT_HEAD')]
    ]);
    for (const [repo, marker] of markers) {
      const expected = answers(queries.map((query) => git(['rev-parse', query], repo, true)));
      await gitProcesses();
      const probe = probeRepoGit(repo);
      expect(answers(queries.map((query) => probe.revParse(query)))).toEqual(expected);
      expect(probe.midGitState()).toBe(false);
      const processes = await gitProcesses();
      expect(processes[0]?.slice(0, 5)).toEqual(['rev-parse', ...queries]);
      expect(processes.slice(1, 5)).toEqual(queries.map((query) => ['rev-parse', query]));
      // The mid-state check then asks as hasMidGitState does on its own.
      expect(processes[5]?.slice(0, 3)).toEqual(['rev-parse', '--git-path', 'MERGE_HEAD']);
      await fs.mkdir(path.dirname(marker), { recursive: true });
      await fs.writeFile(marker, 'state\n');
      expect(probe.midGitState()).toBe(true);
      await fs.rm(marker);
    }
  });

  it('falls back to the separate calls when an answer spans lines', async () => {
    // The batched call succeeds, but the work tree path has a newline in it, so its lines cannot be told apart.
    const oddLinked = path.join(base, 'odd\nlinked');
    git(['--git-dir', mirror, 'worktree', 'add', '-q', '--detach', oddLinked, 'main']);
    const batched = git(['rev-parse', ...queries], oddLinked);
    expect(batched.stdout.split('\n').filter(Boolean)).toHaveLength(queries.length + 1);
    const expected = answers(queries.map((query) => git(['rev-parse', query], oddLinked, true)));
    expect(expected[1]).toEqual({ status: 0, stdout: await fs.realpath(oddLinked) });
    const marker = gitPath(oddLinked, 'BISECT_START');
    await gitProcesses();
    const probe = probeRepoGit(oddLinked);
    expect(answers(queries.map((query) => probe.revParse(query)))).toEqual(expected);
    expect(probe.midGitState()).toBe(false);
    await fs.writeFile(marker, 'state\n');
    expect(probe.midGitState()).toBe(true);
    await fs.rm(marker);
    // The batched probe, the four separate queries, then the mid-state check's own batched call (twice), which
    // splits: the worktree's state paths have no newline.
    const states = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START'].flatMap((item) => ['--git-path', item]);
    expect(await gitProcesses()).toEqual([
      ['rev-parse', ...queries, ...states],
      ...queries.map((query) => ['rev-parse', query]),
      ['rev-parse', ...states],
      ['rev-parse', ...states]
    ]);
  });
});
