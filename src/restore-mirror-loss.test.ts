import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exists } from './fsutil.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { removeReposFromTask, restoreReposToTask } from './repo-removal.js';
import { latestRestorePoint } from './restore-points.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { startTask } from './task.js';
import { makeTempDir } from './testing/index.js';

// A worktree restore point bundles only the commits that no remote-tracking ref has: the rest are expected in the
// shared mirror. These tests take the mirror away (as deleting it by hand, or a cache rebuild of an older version, does)
// and restore anyway. The registry entry is local-first with a git_url: the mirror is cloned from the local clone,
// while the task pushes to the git_url, so what the task pushed is not in the source the mirror comes back from.

let base = '';
let root = '';
let origin = '';

beforeEach(async () => {
  base = await makeTempDir('chora-restore-mirror-');
  root = path.join(base, 'root');
  origin = path.join(base, 'origin.git');
  vi.stubEnv('CHORA_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('CHORA_POOL_AUTOFILL', '0');
  await initRoot(root);
  const local = path.join(base, 'sources', 'repo-a');
  git(['init', '-q', '--bare', '-b', 'main', origin]);
  git(['clone', '-q', origin, local]);
  await fs.writeFile(path.join(local, 'README.md'), '# repo-a\n');
  git(['add', '-A'], local);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'init'], local);
  git(['push', '-q', 'origin', 'HEAD:refs/heads/main'], local);
  await scanRepos(root, path.join(base, 'sources'), true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface Fixture {
  taskRoot: string;
  repoPath: string;
  taskBranch: string;
  mirror: string;
}

async function startedTask(slug: string): Promise<Fixture> {
  const taskRoot = (await startTask(root, slug, ['repo-a'], {}, { deps: 'off', refreshLocal: false })).taskRoot as string;
  const repo = (await readManifest(taskRoot)).repos['repo-a'];
  return { taskRoot, repoPath: path.join(taskRoot, repo.path), taskBranch: repo.task_branch, mirror: repo.cache };
}

function commitFile(repoPath: string, file: string, subject: string): string {
  writeFileSync(path.join(repoPath, file), `${subject}\n`);
  git(['add', file], repoPath);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', subject], repoPath);
  return git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
}

const head = (repoPath: string) => git(['rev-parse', 'HEAD'], repoPath).stdout.trim();
const branchOf = (repoPath: string) => git(['branch', '--show-current'], repoPath).stdout.trim();

async function loseMirror(fixture: Fixture): Promise<void> {
  await fs.rm(fixture.mirror, { recursive: true, force: true });
}

describe('restore-repo after the shared mirror was cloned again', () => {
  it('fetches a pushed commit the source lacks, which the bundle of the unpushed one needs', async () => {
    const fixture = await startedTask('pushed-then-unpushed');
    const pushed = commitFile(fixture.repoPath, 'pushed.txt', 'pushed work');
    git(['push', '-q', 'origin', `HEAD:refs/heads/${fixture.taskBranch}`], fixture.repoPath);
    const unpushed = commitFile(fixture.repoPath, 'unpushed.txt', 'unpushed work');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    expect((await latestRestorePoint(fixture.taskRoot, 'repo-a'))?.bundle).toMatchObject({ commits: 1 });
    await loseMirror(fixture);

    await expect(restoreReposToTask(root, fixture.taskRoot, ['repo-a'])).resolves.toMatchObject({ restoredRepos: ['repo-a'] });
    expect(head(fixture.repoPath)).toBe(unpushed);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
    expect(git(['rev-parse', 'HEAD~1'], fixture.repoPath).stdout.trim()).toBe(pushed);
    expect(await fs.readFile(path.join(fixture.repoPath, 'pushed.txt'), 'utf8')).toBe('pushed work\n');
  });

  // The fetch is the last resort: the origin may be unreachable (offline, or moved), and a restore that has what it
  // needs must not depend on it.
  it('needs no origin when the bundle alone brings back the commits of the lost mirror', async () => {
    const fixture = await startedTask('unpushed-only');
    const unpushed = commitFile(fixture.repoPath, 'unpushed.txt', 'unpushed work');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    expect((await latestRestorePoint(fixture.taskRoot, 'repo-a'))?.bundle).toMatchObject({ commits: 1 });
    await loseMirror(fixture);
    await fs.rename(origin, `${origin}.offline`);

    await expect(restoreReposToTask(root, fixture.taskRoot, ['repo-a'])).resolves.toMatchObject({ restoredRepos: ['repo-a'] });
    expect(head(fixture.repoPath)).toBe(unpushed);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
  });

  it('needs no origin while the mirror still has the commits', async () => {
    const fixture = await startedTask('mirror-kept');
    commitFile(fixture.repoPath, 'pushed.txt', 'pushed work');
    git(['push', '-q', 'origin', `HEAD:refs/heads/${fixture.taskBranch}`], fixture.repoPath);
    const unpushed = commitFile(fixture.repoPath, 'unpushed.txt', 'unpushed work');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    await fs.rename(origin, `${origin}.offline`);

    await expect(restoreReposToTask(root, fixture.taskRoot, ['repo-a'])).resolves.toMatchObject({ restoredRepos: ['repo-a'] });
    expect(head(fixture.repoPath)).toBe(unpushed);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
  });

  it('puts back the branch other than the task branch that HEAD was on', async () => {
    const fixture = await startedTask('other-branch');
    git(['checkout', '-q', '-b', 'user/other'], fixture.repoPath);
    const other = commitFile(fixture.repoPath, 'other.txt', 'other work');
    git(['push', '-q', 'origin', 'HEAD:refs/heads/user/other'], fixture.repoPath);
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    await loseMirror(fixture);

    await expect(restoreReposToTask(root, fixture.taskRoot, ['repo-a'])).resolves.toMatchObject({ restoredRepos: ['repo-a'] });
    expect(branchOf(fixture.repoPath)).toBe('user/other');
    expect(head(fixture.repoPath)).toBe(other);
  });

  it('fails, keeping the point removed, when the remote no longer has a pushed commit', async () => {
    const fixture = await startedTask('remote-branch-deleted');
    const pushed = commitFile(fixture.repoPath, 'pushed.txt', 'pushed work');
    git(['push', '-q', 'origin', `HEAD:refs/heads/${fixture.taskBranch}`], fixture.repoPath);
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    expect((await latestRestorePoint(fixture.taskRoot, 'repo-a'))?.bundle).toBeNull();
    // A squash merge on the server, after which the branch was deleted.
    git(['--git-dir', origin, 'branch', '-D', fixture.taskBranch]);
    await loseMirror(fixture);

    await expect(restoreReposToTask(root, fixture.taskRoot, ['repo-a'])).rejects.toMatchObject({
      code: 'GIT_CACHE_ERROR',
      message: 'The recorded commits cannot be recovered in the mirror.',
      details: { repo: 'repo-a', bundle: null, missing: [pushed], fetch: { origin, status: 0 } }
    });
    expect(await exists(fixture.repoPath)).toBe(false);
    expect((await latestRestorePoint(fixture.taskRoot, 'repo-a'))?.state).toBe('removed');
  });

  it('fails, keeping the point removed, while the origin cannot be reached, and finishes once it is back', async () => {
    const fixture = await startedTask('origin-offline');
    const pushed = commitFile(fixture.repoPath, 'pushed.txt', 'pushed work');
    git(['push', '-q', 'origin', `HEAD:refs/heads/${fixture.taskBranch}`], fixture.repoPath);
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a']);
    await loseMirror(fixture);
    await fs.rename(origin, `${origin}.offline`);

    const error = await restoreReposToTask(root, fixture.taskRoot, ['repo-a']).then(
      () => null,
      (caught: unknown) => caught as { code: string; message: string; hint: string; details: { fetch: { status: number; stderr: string } } }
    );
    expect(error).toMatchObject({
      code: 'GIT_CACHE_ERROR',
      message: 'The recorded commits cannot be recovered in the mirror.',
      details: { repo: 'repo-a', bundle: null, missing: [pushed], fetch: { origin } }
    });
    expect(error?.details.fetch.status).not.toBe(0);
    expect(error?.details.fetch.stderr).not.toBe('');
    expect(error?.hint).toContain('retry once it can be reached');
    expect(await exists(fixture.repoPath)).toBe(false);
    expect((await latestRestorePoint(fixture.taskRoot, 'repo-a'))?.state).toBe('removed');

    await fs.rename(`${origin}.offline`, origin);
    await expect(restoreReposToTask(root, fixture.taskRoot, ['repo-a'])).resolves.toMatchObject({ restoredRepos: ['repo-a'] });
    expect(head(fixture.repoPath)).toBe(pushed);
    expect(branchOf(fixture.repoPath)).toBe(fixture.taskBranch);
  });

  it('names both the failed fetch and the bundle when the origin cannot be reached for its prerequisites', async () => {
    const fixture = await startedTask('bundle-origin-offline');
    commitFile(fixture.repoPath, 'pushed.txt', 'pushed work');
    git(['push', '-q', 'origin', `HEAD:refs/heads/${fixture.taskBranch}`], fixture.repoPath);
    const unpushed = commitFile(fixture.repoPath, 'unpushed.txt', 'unpushed work');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    await loseMirror(fixture);
    await fs.rename(origin, `${origin}.offline`);

    const error = await restoreReposToTask(root, fixture.taskRoot, ['repo-a']).then(
      () => null,
      (caught: unknown) => caught as { code: string; hint: string; details: Record<string, unknown> }
    );
    expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { repo: 'repo-a', missing: [unpushed] } });
    expect(error?.details.bundle).toMatch(/repo\.bundle$/);
    expect(error?.hint).toContain('retry once it can be reached');
    expect(error?.hint).toContain('git bundle unbundle');
  });

  it('names the bundle when its prerequisites are gone from the remote too', async () => {
    const fixture = await startedTask('bundle-prerequisite-gone');
    commitFile(fixture.repoPath, 'pushed.txt', 'pushed work');
    git(['push', '-q', 'origin', `HEAD:refs/heads/${fixture.taskBranch}`], fixture.repoPath);
    const unpushed = commitFile(fixture.repoPath, 'unpushed.txt', 'unpushed work');
    await removeReposFromTask(root, fixture.taskRoot, ['repo-a'], { force: true });
    git(['--git-dir', origin, 'branch', '-D', fixture.taskBranch]);
    await loseMirror(fixture);

    const error = await restoreReposToTask(root, fixture.taskRoot, ['repo-a']).then(
      () => null,
      (caught: unknown) => caught as { code: string; hint: string; details: Record<string, unknown> }
    );
    expect(error).toMatchObject({ code: 'GIT_CACHE_ERROR', details: { repo: 'repo-a', missing: [unpushed] } });
    expect(error?.details.bundle).toMatch(/repo\.bundle$/);
    expect(error?.hint).toContain('git bundle unbundle');
    expect((await latestRestorePoint(fixture.taskRoot, 'repo-a'))?.state).toBe('removed');
  });
});
