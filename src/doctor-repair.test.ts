import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli as runCliEntrypoint } from './index.js';
import { initRoot } from './init.js';
import { readManifest } from './manifest.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { doctorTask, startTask } from './task.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeTempDir } from './testing/index.js';

const schemaPath = path.resolve('docs/json-schemas/doctor-result.schema.json');
const originalPath = process.env.PATH;
const originalFailGitProbe = process.env.FAIL_GIT_PROBE;
const originalSparoProbe = process.env.SPARO_PROBE;

afterEach(() => {
  process.env.PATH = originalPath;
  if (originalFailGitProbe === undefined) delete process.env.FAIL_GIT_PROBE;
  else process.env.FAIL_GIT_PROBE = originalFailGitProbe;
  if (originalSparoProbe === undefined) delete process.env.SPARO_PROBE;
  else process.env.SPARO_PROBE = originalSparoProbe;
  vi.restoreAllMocks();
  vi.doUnmock('./manifest.js');
});

// Delegate to the git this test would otherwise have used, not a hard-coded
// /usr/bin/git: on the CI image that path is git 2.20.1, which predates
// `branch --show-current` (2.22), so every probe would fail instead of only
// the one FAIL_GIT_PROBE selects.
function realGit(): string {
  return execFileSync('bash', ['-c', 'command -v git'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: originalPath }
  }).trim();
}

async function installGitProbeProxy(dir: string): Promise<void> {
  const executable = path.join(dir, 'git');
  await fs.writeFile(
    executable,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${FAIL_GIT_PROBE:-}" = "branch" ] && [ "\${1:-}" = "branch" ] && [ "\${2:-}" = "--show-current" ]; then exit 2; fi
if [ "\${FAIL_GIT_PROBE:-}" = "status" ] && [ "\${1:-}" = "status" ]; then exit 2; fi
if [ "\${FAIL_GIT_PROBE:-}" = "bare" ] && [ "\${1:-}" = "rev-parse" ] && [[ " $* " == *" --is-bare-repository "* ]]; then exit 2; fi
exec ${realGit()} "$@"
`
  );
  await fs.chmod(executable, 0o755);
}

async function expectDoctorSchemaValid(value: unknown): Promise<void> {
  const schema = JSON.parse(await fs.readFile(schemaPath, 'utf8'));
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  if (!validate(value)) {
    throw new Error(`doctor-result.schema.json rejected a runtime sample: ${JSON.stringify(validate.errors, null, 2)}`);
  }
}

async function expectDoctorSchemaInvalid(value: unknown): Promise<void> {
  const schema = JSON.parse(await fs.readFile(schemaPath, 'utf8'));
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  expect(validate(value)).toBe(false);
}

async function makeSourceRepo(parent: string, name: string): Promise<string> {
  const repo = path.join(parent, name);
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, 'README.md'), `# ${name}\n`);
  git(['init', '-b', 'main'], repo, true);
  git(['config', 'user.email', 'doctor@example.local'], repo);
  git(['config', 'user.name', 'Doctor Test'], repo);
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return repo;
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  await runCliEntrypoint(['node', 'betty', ...args], {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdin: Readable.from(['']),
    setExitCode: (value) => {
      exitCode = value;
    }
  });
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
}

function checks(result: Record<string, unknown>): Array<Record<string, unknown>> {
  return result.checks as Array<Record<string, unknown>>;
}

describe('doctor classifications and repair', () => {
  it('separates drift and repairable generated state while keeping the task operational', async () => {
    const root = await makeTempDir('betty-doctor-root-');
    const sources = await makeTempDir('betty-doctor-src-');
    await initRoot(root);
    const source = await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'doctor-states', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'repo-a');
    const manifest = await readManifest(taskRoot);
    const mirrorOriginBefore = git(
      ['--git-dir', manifest.repos['repo-a'].cache, 'config', '--get-all', 'remote.origin.url'],
      repoPath,
      true
    );

    const healthy = await doctorTask(taskRoot);
    expect(healthy).toMatchObject({ ok: true, health: 'healthy', operational: true });
    expect(checks(healthy).every((check) => check.state === 'pass')).toBe(true);
    await expectDoctorSchemaValid(healthy);

    await fs.rm(path.join(taskRoot, 'AGENTS.md'));
    git(['config', '--worktree', '--unset', 'core.hooksPath'], repoPath);
    git(['config', '--worktree', '--replace-all', 'remote.origin.url', path.join(sources, 'wrong-origin.git')], repoPath);
    git(['switch', '-c', 'user/doctor-drift'], repoPath);

    const degraded = await doctorTask(taskRoot);
    expect(degraded).toMatchObject({
      ok: false,
      health: 'degraded',
      operational: true,
      summary: expect.objectContaining({ drift: expect.any(Number), repairable: expect.any(Number), error: 0 })
    });
    expect(checks(degraded)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ check: 'file:AGENTS.md', ok: false, state: 'repairable' }),
        expect.objectContaining({ repo: 'repo-a', check: 'worktree-hooks-path', ok: false, state: 'repairable' }),
        expect.objectContaining({ repo: 'repo-a', check: 'origin', ok: false, state: 'repairable', expected: source }),
        expect.objectContaining({ repo: 'repo-a', check: 'branch', ok: false, state: 'drift', actual: 'user/doctor-drift' })
      ])
    );
    await expectDoctorSchemaValid(degraded);

    const repaired = await doctorTask(taskRoot, { repair: 'execute' });
    expect(repaired).toMatchObject({
      ok: false,
      health: 'degraded',
      operational: true,
      before: expect.objectContaining({ health: 'degraded' }),
      repair: expect.objectContaining({ mode: 'execute' }),
      after: expect.objectContaining({ health: 'degraded', operational: true })
    });
    await expect(fs.access(path.join(taskRoot, 'AGENTS.md'))).resolves.toBeUndefined();
    expect(git(['remote', 'get-url', 'origin'], repoPath).stdout.trim()).toBe(source);
    const mirrorOriginAfter = git(
      ['--git-dir', manifest.repos['repo-a'].cache, 'config', '--get-all', 'remote.origin.url'],
      repoPath,
      true
    );
    expect(mirrorOriginAfter).toMatchObject({ status: mirrorOriginBefore.status, stdout: mirrorOriginBefore.stdout });
    expect(git(['config', '--worktree', '--get', 'core.hooksPath'], repoPath).stdout.trim()).not.toBe('');
    expect(git(['branch', '--show-current'], repoPath).stdout.trim()).toBe('user/doctor-drift');
    expect(checks(repaired)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ repo: 'repo-a', check: 'branch', state: 'drift' }),
        expect.objectContaining({ check: 'file:AGENTS.md', state: 'pass' }),
        expect.objectContaining({ repo: 'repo-a', check: 'origin', state: 'pass' }),
        expect.objectContaining({ repo: 'repo-a', check: 'worktree-hooks-path', state: 'pass' })
      ])
    );
    await expectDoctorSchemaValid(repaired);
  });

  it('supports explicit CLI dry-run and idempotent execute while rejecting incomplete flag combinations', async () => {
    const root = await makeTempDir('betty-doctor-root-');
    const sources = await makeTempDir('betty-doctor-src-');
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'doctor-cli-repair', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const taskName = path.basename(taskRoot);
    const currentTaskBefore = await fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8');
    await fs.rm(path.join(taskRoot, 'AGENTS.md'));

    for (const args of [
      ['doctor', taskName, '--repair'],
      ['doctor', taskName, '--dry-run'],
      ['doctor', taskName, '--repair', '--dry-run', '--execute']
    ]) {
      const invalid = await runCli(['--root', root, '--json', ...args]);
      expect(invalid.exitCode).toBe(1);
      expect(invalid.stderr).toContain('VALIDATION_ERROR');
    }

    const dryRun = await runCli(['--root', root, '--json', 'doctor', taskName, '--repair', '--dry-run']);
    expect(dryRun.exitCode).toBe(0);
    const dryRunData = JSON.parse(dryRun.stdout).data;
    expect(dryRunData).toMatchObject({
      before: { ok: false },
      repair: { mode: 'dry-run', actions: expect.arrayContaining([expect.objectContaining({ check: 'file:AGENTS.md' })]) },
      after: { ok: false }
    });
    await expectDoctorSchemaValid(dryRunData);
    const incompleteRepair = structuredClone(dryRunData) as Record<string, unknown>;
    delete incompleteRepair.before;
    delete incompleteRepair.after;
    await expectDoctorSchemaInvalid(incompleteRepair);
    await expect(fs.access(path.join(taskRoot, 'AGENTS.md'))).rejects.toMatchObject({ code: 'ENOENT' });

    const execute = await runCli(['--root', root, '--json', 'doctor', taskName, '--repair', '--execute']);
    expect(execute.exitCode).toBe(0);
    const executeData = JSON.parse(execute.stdout).data;
    expect(executeData).toMatchObject({
      ok: true,
      health: 'healthy',
      repair: { mode: 'execute', actions: expect.arrayContaining([expect.objectContaining({ check: 'file:AGENTS.md', status: 'applied' })]) },
      before: { ok: false },
      after: { ok: true }
    });
    await expectDoctorSchemaValid(executeData);
    await expect(fs.access(path.join(taskRoot, 'AGENTS.md'))).resolves.toBeUndefined();
    await expect(fs.readFile(path.join(taskRoot, 'context', 'current-task.md'), 'utf8')).resolves.toBe(currentTaskBefore);

    const repeated = await runCli(['--root', root, '--json', 'doctor', taskName, '--repair', '--execute']);
    expect(repeated.exitCode).toBe(0);
    const repeatedData = JSON.parse(repeated.stdout).data;
    expect(repeatedData).toMatchObject({
      ok: true,
      repair: { mode: 'execute', actions: [] },
      before: { ok: true },
      after: { ok: true }
    });
    await expectDoctorSchemaValid(repeatedData);
  });

  it('falls back to a resolved path when normalizing an existing repo checkout path fails', async () => {
    const root = await makeTempDir('betty-doctor-root-');
    const sources = await makeTempDir('betty-doctor-src-');
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'doctor-realpath-failure', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'repo-a');
    const nativeRealpath = fs.realpath;
    const spy = vi.spyOn(fs, 'realpath');
    spy.mockImplementation((target: Parameters<typeof fs.realpath>[0]) =>
      target === repoPath ? Promise.reject(Object.assign(new Error('realpath denied'), { code: 'EACCES' })) : nativeRealpath(target)
    );
    try {
      const doctor = await doctorTask(taskRoot);
      expect(checks(doctor)).toContainEqual(expect.objectContaining({ repo: 'repo-a', check: 'git-dir', ok: true }));
    } finally {
      spy.mockRestore();
    }
  });

  it('classifies structural Git corruption as non-operational and never offers a repair action', async () => {
    const root = await makeTempDir('betty-doctor-root-');
    const sources = await makeTempDir('betty-doctor-src-');
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'doctor-corruption', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const repoPath = path.join(taskRoot, 'repos', 'repo-a');
    await fs.rm(path.join(repoPath, '.git'));

    const doctor = await doctorTask(taskRoot);
    expect(doctor).toMatchObject({ ok: false, health: 'unhealthy', operational: false });
    await expectDoctorSchemaValid(doctor);
    const gitDir = checks(doctor).find((check) => check.repo === 'repo-a' && check.check === 'git-dir');
    expect(gitDir).toMatchObject({ ok: false, state: 'error' });
    expect(gitDir).not.toHaveProperty('repairAction');
    expect(gitDir?.hint).toContain('Resume the task with `betty start doctor-corruption --repo repo-a --json`');

    const dryRun = await doctorTask(taskRoot, { repair: 'dry-run' });
    expect(dryRun).toMatchObject({
      ok: false,
      health: 'unhealthy',
      operational: false,
      repair: { mode: 'dry-run', actions: [] }
    });
    await expectDoctorSchemaValid(dryRun);

    await fs.rm(repoPath, { recursive: true, force: true });
    const missingRepo = await doctorTask(taskRoot);
    expect(checks(missingRepo)).toContainEqual(
      expect.objectContaining({ repo: 'repo-a', check: 'repo-path', actual: null, state: 'error' })
    );
  });

  it('says of a manifest that a newer version may have written what ls says, and not only to change it back', async () => {
    const root = await makeTempDir('betty-doctor-newer-');
    await initRoot(root);
    const { taskRoot } = (await startTask(root, 'newer', [], {}, { deps: 'off' })) as { taskRoot: string };
    const file = path.join(taskRoot, 'context/manifest.yaml');
    const text = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, text.replace('schema_version: 3', 'schema_version: 4'));
    const listed = JSON.parse((await runCli(['--root', root, '--json', 'ls'])).stdout).data as Array<{ error: { hint: string } }>;
    const newer = await doctorTask(taskRoot);
    expect(newer).toMatchObject({ ok: false, checks: [{ check: 'file:context/manifest.yaml', state: 'error', hint: listed[0]!.error.hint }] });
    expect(listed[0]!.error.hint).toMatch(/its schema_version is 4, .* Leave the file as it is, upgrade with `betty update apply --json`/);
    await expectDoctorSchemaValid(newer);
    // A key that is not known is no failure by itself. The hint of ls names the details of its error, which has the keys.
    await fs.writeFile(file, `${text.replace('  id:', '  color: red\n  id:')}extra: 1\n`.replace(/ {2}created_at: .*\n/, ''));
    const unknown = await doctorTask(taskRoot);
    const { error } = (JSON.parse((await runCli(['--root', root, '--json', 'ls'])).stdout).data as Array<{ error: { hint: string; details: { unknownKeys: string[] } } }>)[0]!;
    expect(error.details.unknownKeys.sort()).toEqual(['extra', 'task.color']);
    expect(error.hint).toMatch(/are no error by themselves: .* One that was written by a newer version of Betty can stay: upgrade with `betty update apply --json` to use it\.$/);
    expect(unknown).toMatchObject({ ok: false, checks: [{ check: 'file:context/manifest.yaml', state: 'error', hint: expect.stringMatching(/ Not known here: (?:extra, task\.color|task\.color, extra)\.$/) }] });
    expect(checks(unknown)[0]!.hint).toContain(`${error.hint} Not known here: `);
    await expectDoctorSchemaValid(unknown);
    // Any other error of the same kind is still one to repair.
    await fs.writeFile(file, text.replace(/ {2}created_at: .*\n/, ''));
    expect(checks(await doctorTask(taskRoot))[0]!.hint).toContain('undo the edit that broke');
  });

  it('keeps unreadable manifests inspectable and reports failed or unverifiable repairs', async () => {
    const invalidRoot = await makeTempDir('betty-doctor-invalid-');
    const invalid = await doctorTask(invalidRoot);
    expect(invalid).toMatchObject({ ok: false, health: 'unhealthy', operational: false, task: null });
    expect(checks(invalid)).toEqual([
      expect.objectContaining({
        check: 'file:context/manifest.yaml',
        state: 'error',
        category: 'task-structure',
        hint: 'No repair rewrites the manifest. `actual` says what is wrong: undo the edit that broke `context/manifest.yaml`, or make it valid manifest schema v3 again, then run doctor again.'
      })
    ]);
    await expectDoctorSchemaValid(invalid);

    const invalidExecute = await doctorTask(invalidRoot, { repair: 'execute' });
    expect(invalidExecute).toMatchObject({
      ok: false,
      repair: { mode: 'execute', actions: [] },
      before: { task: null },
      after: { task: null }
    });
    await expectDoctorSchemaValid(invalidExecute);

    vi.resetModules();
    vi.doMock('./manifest.js', async () => {
      const actual = await vi.importActual<typeof import('./manifest.js')>('./manifest.js');
      return { ...actual, readManifest: vi.fn(async () => Promise.reject('manifest string failure')) };
    });
    const { doctorTask: inspectStringFailure } = await import('./doctor.js');
    const stringFailure = await inspectStringFailure(invalidRoot);
    expect(checks(stringFailure)).toContainEqual(
      expect.objectContaining({ check: 'file:context/manifest.yaml', actual: 'manifest string failure' })
    );
    vi.doUnmock('./manifest.js');

    const root = await makeTempDir('betty-doctor-root-');
    const sources = await makeTempDir('betty-doctor-src-');
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'doctor-repair-failure', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    await fs.rm(path.join(taskRoot, 'AGENTS.md'));

    const rejectedWithString = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce('write rejected');
    const failedString = await doctorTask(taskRoot, { repair: 'execute' });
    rejectedWithString.mockRestore();
    expect(failedString.repair).toMatchObject({
      actions: [expect.objectContaining({ check: 'file:AGENTS.md', status: 'failed', error: 'write rejected' })]
    });

    const rejectedWithError = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('write failed'));
    const failedError = await doctorTask(taskRoot, { repair: 'execute' });
    rejectedWithError.mockRestore();
    expect(failedError.repair).toMatchObject({
      actions: [expect.objectContaining({ check: 'file:AGENTS.md', status: 'failed', error: 'write failed' })]
    });

    const noWrite = vi.spyOn(fs, 'rename').mockResolvedValueOnce();
    const failedVerification = await doctorTask(taskRoot, { repair: 'execute' });
    noWrite.mockRestore();
    expect(failedVerification.repair).toMatchObject({
      actions: [expect.objectContaining({ check: 'file:AGENTS.md', status: 'failed-verification' })]
    });

    const repaired = await doctorTask(taskRoot, { repair: 'execute' });
    expect(repaired).toMatchObject({ ok: true, repair: { actions: [expect.objectContaining({ status: 'applied' })] } });
    await fs.writeFile(path.join(taskRoot, 'AGENTS.md'), 'content drift\n');
    const contentDrift = await doctorTask(taskRoot);
    expect(checks(contentDrift)).toContainEqual(
      expect.objectContaining({ check: 'file:AGENTS.md', actual: 'content-drift', state: 'repairable' })
    );
  });

  it('reports default source-branch messages for skipped, switched, pending, and inferred runtime states', async () => {
    const root = await makeTempDir('betty-doctor-root-');
    const sources = await makeTempDir('betty-doctor-src-');
    await initRoot(root, { repoBackend: 'dangerously-cursor-source' });
    const source = await makeSourceRepo(sources, 'repo-a');
    await fs.writeFile(path.join(source, 'scratch.txt'), 'dirty\n');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'doctor-source-defaults', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    const manifest = await readManifest(taskRoot);
    const repo = manifest.repos['repo-a'];
    const materialization = repo.runtime.materialization as unknown as {
      branch_status?: Record<string, unknown>;
    };
    const branchStatus = materialization.branch_status as Record<string, unknown>;
    vi.resetModules();
    vi.doMock('./manifest.js', async () => {
      const actual = await vi.importActual<typeof import('./manifest.js')>('./manifest.js');
      return { ...actual, readManifest: vi.fn(async () => manifest) };
    });
    const { doctorTask: inspectSource } = await import('./doctor.js');

    delete branchStatus.message;
    const skipped = await inspectSource(taskRoot);
    expect(checks(skipped)).toContainEqual(
      expect.objectContaining({
        check: 'source-branch-status',
        actual: expect.objectContaining({ status: 'skipped', message: expect.stringContaining('source repo is dirty') })
      })
    );

    branchStatus.status = 'switched';
    branchStatus.reason = null;
    branchStatus.current_branch = null;
    delete branchStatus.message;
    const switched = await inspectSource(taskRoot);
    expect(checks(switched)).toContainEqual(
      expect.objectContaining({
        check: 'source-branch-status',
        actual: expect.objectContaining({ status: 'switched', message: 'Source repo checked out to the task branch.' })
      })
    );

    delete materialization.branch_status;
    const pending = await inspectSource(taskRoot);
    expect(checks(pending)).toContainEqual(
      expect.objectContaining({
        check: 'source-branch-status',
        actual: expect.objectContaining({
          status: 'pending',
          message: 'Source repo branch has not been switched to the task branch yet.',
          currentBranch: 'main'
        })
      })
    );

    git(['add', 'scratch.txt'], source);
    git(['commit', '-m', 'record scratch'], source);
    git(['switch', '-c', repo.task_branch], source);
    const inferred = await inspectSource(taskRoot);
    expect(checks(inferred)).toContainEqual(
      expect.objectContaining({
        check: 'source-branch-status',
        actual: expect.objectContaining({
          status: 'switched',
          message: 'Source repo checked out to the task branch.',
          currentBranch: repo.task_branch
        })
      })
    );

    git(['checkout', '--detach', 'HEAD'], source);
    materialization.branch_status = {
      status: 'skipped',
      reason: 'dirty-source-repo',
      current_branch: 'remembered-branch',
      dirty: []
    };
    const remembered = await inspectSource(taskRoot);
    expect(checks(remembered)).toContainEqual(
      expect.objectContaining({
        check: 'source-branch-status',
        actual: expect.objectContaining({ currentBranch: 'remembered-branch' })
      })
    );
    materialization.branch_status = {
      status: 'skipped',
      reason: 'dirty-source-repo',
      current_branch: null,
      dirty: 'not-an-array'
    };
    const noRememberedBranch = await inspectSource(taskRoot);
    expect(checks(noRememberedBranch)).toContainEqual(
      expect.objectContaining({
        check: 'source-branch-status',
        actual: expect.objectContaining({ currentBranch: null, dirty: [] })
      })
    );
    delete materialization.branch_status;
    const originalTaskBranch = repo.task_branch;
    (repo as unknown as { task_branch: string | null }).task_branch = null;
    const inferredNullBranch = await inspectSource(taskRoot);
    expect(checks(inferredNullBranch)).toContainEqual(
      expect.objectContaining({
        check: 'source-branch-status',
        actual: expect.objectContaining({ status: 'switched', currentBranch: null, taskBranch: null })
      })
    );
    repo.task_branch = originalTaskBranch;
  });

  it('classifies unreadable branch, status, and bare probes without hiding the specific failed check', async () => {
    const root = await makeTempDir('betty-doctor-root-');
    const sources = await makeTempDir('betty-doctor-src-');
    const bin = await makeTempDir('betty-doctor-bin-');
    await initRoot(root);
    await makeSourceRepo(sources, 'repo-a');
    await scanRepos(root, sources, true);
    const started = await startTask(root, 'doctor-git-probes', ['repo-a'], {}, { deps: 'off', refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    await installGitProbeProxy(bin);
    process.env.PATH = `${bin}${path.delimiter}${originalPath || ''}`;

    process.env.FAIL_GIT_PROBE = 'branch';
    const branchFailure = await doctorTask(taskRoot);
    expect(checks(branchFailure)).toContainEqual(
      expect.objectContaining({ check: 'branch', actual: '', state: 'drift', category: 'repository-state' })
    );

    process.env.FAIL_GIT_PROBE = 'status';
    const statusFailure = await doctorTask(taskRoot);
    expect(checks(statusFailure)).toContainEqual(
      expect.objectContaining({
        check: 'dirty', state: 'error', category: 'git-structure', hint: '`git status` failed in this checkout; run it there to see why.'
      })
    );

    delete process.env.FAIL_GIT_PROBE;
    const healthy = await doctorTask(taskRoot);
    process.env.FAIL_GIT_PROBE = 'bare';
    const bareFailure = await doctorTask(taskRoot);
    expect(checks(bareFailure)).toContainEqual(
      expect.objectContaining({
        check: 'worktree-not-bare', actual: null, state: 'error', category: 'git-structure',
        hint: expect.stringMatching(/^The checkout has become a bare repository\. Resume the task with `betty start doctor-git-probes --repo repo-a --json`/)
      })
    );
    // The failing query fails doctor's batched rev-parse too; the separate calls it falls back to give every other check the same result.
    expect(checks(bareFailure).filter((check) => check.check !== 'worktree-not-bare')).toEqual(
      checks(healthy).filter((check) => check.check !== 'worktree-not-bare')
    );
  }, externalTimeout(60_000));

});

// The doctor report is described in doctor-result.schema.json and again inside the schema of each result that embeds
// one. Nothing but this test keeps the copies equal in the part they share, so a field added to the report (the `hint`
// of a check) cannot reach one copy only.
describe('the doctor report embedded in the result schemas', () => {
  const schemaDirectory = path.dirname(schemaPath);
  const read = (name: string): any => JSON.parse(readFileSync(path.join(schemaDirectory, `${name}-result.schema.json`), 'utf8'));
  const doctorSchema = read('doctor');
  const embedding = ['start', 'add-repo', 'remove-repo', 'restore-repo'];
  const embedded = (name: string): any => read(name).properties.data.oneOf[0].properties.doctor;

  /** The JSON pointers at which two schema values differ; a value or a key one side lacks counts as one difference. */
  function differences(left: unknown, right: unknown, pointer = ''): string[] {
    const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
    if (isObject(left) && isObject(right)) {
      return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort().flatMap((key) => differences(left[key], right[key], `${pointer}/${key}`));
    }
    return JSON.stringify(left) === JSON.stringify(right) ? [] : [pointer];
  }

  // The doctor schema takes its check by reference; the embedded copies spell it out.
  const reference = doctorSchema.$defs.assessment.properties.checks.items.$ref;
  const doctorReport = { ...doctorSchema.$defs.assessment, properties: { ...doctorSchema.$defs.assessment.properties, checks: { type: 'array', items: doctorSchema.$defs.check } } };

  it('reports every difference it finds, so that a copy that drifts fails', () => {
    expect(reference).toBe('#/$defs/check');
    expect(differences(doctorReport, structuredClone(doctorReport))).toEqual([]);
    const drifted = structuredClone(doctorReport);
    delete drifted.properties.checks.items.properties.hint;
    drifted.properties.summary.properties.pass.minimum = 1;
    expect(differences(doctorReport, drifted)).toEqual(['/properties/checks/items/properties/hint', '/properties/summary/properties/pass/minimum']);
  });

  it('keeps each embedded copy equal to the doctor schema, apart from the differences it names', () => {
    // Each of these is intended; any other difference is drift. A copy that differs where it is not listed fails, and so
    // does a listed difference that no longer exists.
    const intended: Record<string, string[]> = {
      // Only `start` closes the embedded report, which carries exactly the six fields of the assessment; the doctor
      // schema leaves it open for `before`, `after`, `repair` and `brief`. All four say in a description what --brief
      // changes, where the doctor schema says it for the whole result. A brief report has no task block, so the embedded
      // copies do not require it. The doctor run of these four commands always reads a manifest, so their task is an
      // object and never null, and `start` spells out its fields.
      start: ['/additionalProperties', '/description', '/properties/task', '/required'],
      'add-repo': ['/description', '/properties/task', '/required'],
      'remove-repo': ['/description', '/properties/task', '/required'],
      'restore-repo': ['/description', '/properties/task', '/required']
    };
    expect(Object.keys(intended)).toEqual(embedding);
    for (const name of embedding) {
      const copy = embedded(name);
      // The task block is one difference, however it is spelled out.
      const found = [...new Set(differences(doctorReport, copy).map((pointer) => (pointer.startsWith('/properties/task/') ? '/properties/task' : pointer)))];
      expect(found, name).toEqual(intended[name]);
      expect(copy.required, name).toEqual(doctorReport.required.filter((field: string) => field !== 'task'));
      expect(copy.properties.task.type, name).toBe('object');
      expect(doctorReport.properties.task.type).toEqual(['object', 'null']);
    }
  });
});
