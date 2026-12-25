import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitPath } from './git-state.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { doctorTask, startTask } from './task.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeSourceRepo, makeTempDir, makeTestRoot } from './testing/index.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

// The git processes a call starts, from Git's own trace (one `start` event per process), with their working directories.
async function tracedGitProcesses<T>(action: () => Promise<T>): Promise<{ result: T; processes: string[][] }> {
  const trace = path.join(await makeTempDir('chora-doctor-trace-'), 'trace.json');
  vi.stubEnv('GIT_TRACE2_EVENT', trace);
  const result = await action();
  vi.unstubAllEnvs();
  const events = (await fs.readFile(trace, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; argv?: string[] });
  return { result, processes: events.filter((event) => event.event === 'start').map((event) => (event.argv ?? []).slice(1)) };
}

describe('doctor git processes', () => {
  it('reads each worktree repo with one rev-parse and one hooksPath read', async () => {
    const { root, sources } = await makeTestRoot();
    await makeSourceRepo(sources, 'repo-a');
    await makeSourceRepo(sources, 'repo-b');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'doctor-processes', ['repo-a', 'repo-b'], {}, { deps: 'off', refreshLocal: false });

    const { result, processes } = await tracedGitProcesses(() => doctorTask(started.taskRoot as string));

    expect(result).toMatchObject({ ok: true, health: 'healthy' });
    // Per repo: the probe, origin and its insteadOf rewrite, branch, hooks path, status and the base ancestor.
    const commands = processes.map((argv) => argv.slice(0, 2).join(' '));
    expect(commands).toEqual(
      Array(2).fill(['rev-parse --git-dir', 'remote get-url', 'ls-remote --get-url', 'branch --show-current', 'config --worktree', 'status --porcelain', 'merge-base --is-ancestor']).flat()
    );
    expect(processes[0]).toEqual([
      'rev-parse',
      '--git-dir',
      '--show-toplevel',
      '--git-common-dir',
      '--is-bare-repository',
      ...['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START'].flatMap((item) => ['--git-path', item])
    ]);
  }, externalTimeout(60_000));

  it('reports a merge or rebase in progress in a linked worktree from that one rev-parse', async () => {
    const { root, sources } = await makeTestRoot();
    await makeSourceRepo(sources, 'repo-a');
    await makeSourceRepo(sources, 'repo-b');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'doctor-mid-state', ['repo-a', 'repo-b'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const checksOf = (result: Record<string, unknown>) => result.checks as Array<Record<string, unknown>>;
    const healthy = checksOf(await doctorTask(taskRoot));

    // The state paths of a linked worktree are absolute, under the mirror's worktrees/<name>/.
    const repoA = path.join(taskRoot, 'repos', 'repo-a');
    const repoB = path.join(taskRoot, 'repos', 'repo-b');
    const mergeHead = gitPath(repoA, 'MERGE_HEAD');
    const rebaseMerge = gitPath(repoB, 'rebase-merge');
    expect(path.isAbsolute(mergeHead) && !mergeHead.startsWith(repoA)).toBe(true);
    await fs.writeFile(mergeHead, `${git(['rev-parse', 'HEAD'], repoA).stdout.trim()}\n`);
    await fs.mkdir(rebaseMerge);

    const { result, processes } = await tracedGitProcesses(() => doctorTask(taskRoot));

    expect(result).toMatchObject({ ok: false, health: 'unhealthy' });
    const midState = checksOf(result).filter((check) => check.check === 'no-mid-git-state');
    expect(midState).toEqual([
      { repo: 'repo-a', check: 'no-mid-git-state', ok: false, state: 'error', category: 'git-structure', hint: expect.stringMatching(/^A merge, rebase/) },
      { repo: 'repo-b', check: 'no-mid-git-state', ok: false, state: 'error', category: 'git-structure', hint: expect.stringMatching(/^A merge, rebase/) }
    ]);
    const others = (checks: Array<Record<string, unknown>>) => checks.filter((check) => check.check !== 'no-mid-git-state');
    expect(others(checksOf(result))).toEqual(others(healthy));
    // Still one probe per repo: the state paths came from the batched rev-parse, not separate calls.
    expect(processes.filter((argv) => argv[0] === 'rev-parse')).toHaveLength(2);
    expect(processes).toHaveLength(14);
  }, externalTimeout(60_000));
});
