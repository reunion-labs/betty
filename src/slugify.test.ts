import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createChildTask } from './child.js';
import { mirrorPath } from './cache.js';
import { initRoot } from './init.js';
import { assertValidRepoName, readManifest, taskBranch, writeManifest } from './manifest.js';
import { slugify, slugIsNameHash } from './paths.js';
import { scanRepos } from './registry.js';
import { git } from './shell.js';
import { addReposToTask, startTask, statusTask } from './task.js';
import { resolveTask } from './task-resolver.js';
import { assertResumeCompatible } from './task-validation.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeTempDir } from './testing/index.js';
import type { Manifest } from './types.js';

const hash = (value: string) => `task-${crypto.createHash('sha256').update(value).digest('hex').slice(0, 8)}`;

describe('slugify', () => {
  it('keeps the slug of an ASCII name as before', () => {
    expect(slugify('  Fix Login!!  ')).toBe('fix-login');
    expect(slugify('feature_1.2-x')).toBe('feature_1.2-x');
    expect(slugify('x'.repeat(100))).toBe('x'.repeat(80));
    // A '-' the 80-character cut leaves at the end makes a valid branch, so the slug stays as it is.
    expect(slugify(`${'a'.repeat(79)} b`)).toBe(`${'a'.repeat(79)}-`);
    // A name with no letter or digit at all still becomes the bare `task`.
    expect(slugify('***')).toBe('task');
    expect(slugify('---')).toBe('task');
  });

  it('gives a name with nothing ASCII left `task-` and 8 hex digits of its SHA-256, so different names do not collide', () => {
    expect(slugify('修复登录')).toBe(hash('修复登录'));
    expect(slugify('优化首页')).toBe(hash('优化首页'));
    expect(slugify('修复登录')).not.toBe(slugify('优化首页'));
    // White space around the name is trimmed; ASCII punctuation in it is part of what is hashed, so it is another name.
    expect(slugify('修复登录!')).toBe(hash('修复登录!'));
    expect(slugify('  修复登录 ')).toBe(slugify('修复登录'));
    expect(slugify('修复.')).toBe(hash('修复.'));
    // The same name in another Unicode normal form is the same task when its decomposed form has nothing ASCII either
    // (Hangul as NFD, as macOS file names keep it). A decomposed Latin letter keeps its ASCII base letter and takes the
    // ASCII path, as before: 'É' typed as NFD is the slug 'e', typed as NFC it is hashed.
    expect(slugify('한글'.normalize('NFD'))).toBe(slugify('한글'.normalize('NFC')));
    expect(slugify('한글')).toBe(hash('한글'.normalize('NFC')));
    expect(slugify('\u00c9')).toBe(hash('\u00e9'));
    expect(slugify('E\u0301')).toBe('e');
  });

  it('ignores the case of a name with nothing ASCII left, as it does for an ASCII name', () => {
    expect(slugify('Hello')).toBe(slugify('hello'));
    expect(slugify('Привет')).toBe(hash('привет'));
    expect(slugify('ПРИВЕТ')).toBe(slugify('привет'));
    expect(slugify('Привет')).not.toBe(slugify('Пока'));
  });

  it('slugIsNameHash is true exactly for the names whose slug is the hash of the whole name', () => {
    for (const name of ['修复登录', '  ПРИВЕТ ', '（）', 'é', '🙂 !']) {
      expect(slugIsNameHash(name), name).toBe(true);
      expect(slugify(name), name).toMatch(/^task-[0-9a-f]{8}$/);
    }
    // Something ASCII is left, the bare `task` of ASCII punctuation alone, and a name that only looks like a hashed slug.
    for (const name of ['修复 login', 'feat (α)', 'a', 'e\u0301', '.x', '!!!', ' ', '', '...', '-', 'task-0a1b2c3d']) {
      expect(slugIsNameHash(name), name).toBe(false);
    }
  });

  it('removes what git refuses at the ends of a branch component, again after the 80-character cut', () => {
    expect(slugify('.hidden')).toBe('hidden');
    expect(slugify('release.lock')).toBe('release');
    expect(slugify('a.lock.lock')).toBe('a');
    expect(slugify('.lock')).toBe('lock');
    expect(slugify('Fix: login...')).toBe('fix-login');
    expect(slugify('fix-.lock')).toBe('fix');
    expect(slugify('a-.-.')).toBe('a');
    expect(slugify('...')).toBe('task');
    expect(slugify(`${'a'.repeat(79)}.b`)).toBe('a'.repeat(79));
    expect(slugify(`${'a'.repeat(75)}.lock`)).toBe('a'.repeat(75));
  });

  // slugify keeps two dots in a row ('a..b'), so that a repository-free task under such a slug keeps resolving; Git refuses
  // them in a branch name, and taskBranch refuses them with CONFIG_ERROR (see the start tests below).
  it('always gives a slug the branch builder accepts, except that two dots in a row are kept and refused there', () => {
    const pieces = ['', 'a', 'Z9', '.', '..', '-', '_', '.lock', 'lock', ' ', '!', '修', '한', '/', '\u0301', 'x'.repeat(79)];
    let count = 0;
    const gitTakes = new Map<string, boolean>();
    for (const first of pieces) {
      for (const second of pieces) {
        for (const third of pieces) {
          const slug = slugify(first + second + third);
          const name = JSON.stringify(first + second + third);
          if (slug.includes('..')) expect(() => taskBranch(slug, 'abcd1234'), name).toThrow('Cannot construct a valid git branch from task-slug.');
          else expect(() => taskBranch(slug, 'abcd1234'), name).not.toThrow();
          // Git itself takes the branch of every other slug.
          if (!gitTakes.has(slug)) gitTakes.set(slug, git(['check-ref-format', '--branch', `task/${slug}/abcd1234`], undefined, true).status === 0);
          expect(gitTakes.get(slug), name).toBe(!slug.includes('..'));
          expect(slug.length).toBeLessThanOrEqual(80);
          count += 1;
        }
      }
    }
    expect(count).toBe(pieces.length ** 3);
  });
});

describe('start with a name that has nothing ASCII left', () => {
  async function emptyRoot(): Promise<string> {
    const root = await makeTempDir('chora-slug-root-');
    await initRoot(root);
    return root;
  }

  it('creates one task per name and resumes the same name', async () => {
    const root = await emptyRoot();
    const login = await startTask(root, '修复登录', [], {});
    const home = await startTask(root, '优化首页', [], {});
    expect(login).toMatchObject({ resumed: false, task: { slug: hash('修复登录') } });
    expect(home).toMatchObject({ resumed: false, task: { slug: hash('优化首页') } });
    expect(home.taskRoot).not.toBe(login.taskRoot);
    expect(path.basename(login.taskRoot as string)).toMatch(new RegExp(`^task-${hash('修复登录')}-[0-9a-f]{8}$`));
    expect(await startTask(root, '修复登录', [], {})).toMatchObject({ resumed: true, taskRoot: login.taskRoot });
  });

  it('no longer resumes a task created earlier with the bare `task` slug, which stays reachable by id and directory name', async () => {
    const root = await emptyRoot();
    // An earlier version slugged every such name `task`: rewrite a task created now to what it left on disk.
    const created = await startTask(root, 'placeholder', [], {});
    const id = (created.task as { id: string }).id;
    const legacyRoot = path.join(root, 'tasks', `task-task-${id}`);
    await fs.rename(created.taskRoot as string, legacyRoot);
    const manifest = await readManifest(legacyRoot);
    manifest.task.slug = 'task';
    await writeManifest(legacyRoot, manifest);

    const started = await startTask(root, '修复登录', [], {});
    expect(started).toMatchObject({ resumed: false, task: { slug: hash('修复登录') } });
    expect(started.taskRoot).not.toBe(legacyRoot);
    expect(path.basename(started.taskRoot as string)).toMatch(new RegExp(`^task-${hash('修复登录')}-[0-9a-f]{8}$`));
    // The earlier task is untouched and found by its id or its directory name.
    expect((await readManifest(legacyRoot)).task.slug).toBe('task');
    await expect(resolveTask(root, id)).resolves.toBe(legacyRoot);
    await expect(resolveTask(root, `task-task-${id}`)).resolves.toBe(legacyRoot);
    await expect(statusTask(legacyRoot)).resolves.toMatchObject({ task: { id, slug: 'task' } });
  });
});

describe('start and child create with a name whose slug used to be refused or shared', () => {
  // A root with one registered worktree repo, `alpha`, whose source has one commit.
  async function rootWithRepo(): Promise<string> {
    const base = await makeTempDir('chora-slug-repo-');
    const source = path.join(base, 'sources', 'alpha');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'README.md'), 'alpha\n');
    git(['init', '-q', '-b', 'main'], source);
    git(['add', '-A'], source);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'init'], source);
    const root = path.join(base, 'root');
    await initRoot(root);
    await scanRepos(root, path.dirname(source), true);
    return root;
  }

  it('resumes a repository-free task whose name ends in dots, which used to fail with CONFIG_ERROR on resume', async () => {
    const root = await makeTempDir('chora-slug-root-');
    await initRoot(root);
    const created = await startTask(root, 'Fix: login...', [], {});
    expect(created).toMatchObject({ resumed: false, task: { slug: 'fix-login' } });
    expect(await startTask(root, 'Fix: login...', [], {})).toMatchObject({ resumed: true, taskRoot: created.taskRoot, task: { slug: 'fix-login' } });
  });

  it('creates the task branch of a name with a leading dot or a .lock suffix', async () => {
    const root = await rootWithRepo();
    for (const [name, slug] of [['.hidden', 'hidden'], ['release.lock', 'release']]) {
      const started = await startTask(root, name!, ['alpha'], {}, { refreshLocal: false });
      const task = started.task as Manifest['task'];
      expect(task.slug, name).toBe(slug);
      const manifest = await readManifest(started.taskRoot as string);
      expect(manifest.repos.alpha!.task_branch).toBe(`task/${slug}/${task.id}`);
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], path.join(started.taskRoot as string, 'repos', 'alpha')).stdout.trim()).toBe(`task/${slug}/${task.id}`);
    }
  }, externalTimeout(60_000));

  it('gives two child tasks with different names that have nothing ASCII left their own slugs, and refuses the same name again', async () => {
    const root = await rootWithRepo();
    const parent = await startTask(root, 'parent', ['alpha'], {}, { refreshLocal: false });
    const parentId = (parent.task as Manifest['task']).id;
    const login = await createChildTask(root, parentId, '修复登录', { repos: ['alpha'] });
    const home = await createChildTask(root, parentId, '优化首页', { repos: ['alpha'] });
    const loginTask = login.task as Manifest['task'];
    expect(loginTask).toMatchObject({ slug: hash('修复登录'), parent_id: parentId });
    expect(home.task).toMatchObject({ slug: hash('优化首页'), parent_id: parentId });
    expect(home.taskRoot).not.toBe(login.taskRoot);
    expect((await readManifest(login.taskRoot as string)).repos.alpha!.task_branch).toBe(`task/${hash('修复登录')}/${loginTask.id}`);
    // child create never resumes: the same name is refused with its own slug.
    await expect(createChildTask(root, parentId, '修复登录', { repos: ['alpha'] })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'A task with this slug already exists.',
      details: { slug: hash('修复登录'), taskRoots: [login.taskRoot] }
    });
  }, externalTimeout(60_000));
});

describe('a slug with two dots in a row, which Git refuses in a branch name', () => {
  async function rootWithRepo(): Promise<string> {
    const base = await makeTempDir('chora-slug-dots-');
    const source = path.join(base, 'sources', 'alpha');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'README.md'), 'alpha\n');
    git(['init', '-q', '-b', 'main'], source);
    git(['add', '-A'], source);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local', 'commit', '-q', '-m', 'init'], source);
    const root = path.join(base, 'root');
    await initRoot(root);
    await scanRepos(root, path.dirname(source), true);
    return root;
  }
  const tasksOf = async (root: string): Promise<string[]> => (await fs.readdir(path.join(root, 'tasks'))).sort();
  const refusal = (slug: string) => ({
    code: 'CONFIG_ERROR',
    exitCode: 3,
    message: 'Cannot construct a valid git branch from task-slug.',
    hint: expect.stringContaining('Choose a task name without two dots in a row'),
    details: { 'task-slug': slug }
  });

  it('taskBranch refuses it with a hint that names the way out, and every other check keeps its answer', () => {
    let caught: unknown;
    try { taskBranch('a..b', 'abcd1234'); } catch (error) { caught = error; }
    expect(caught).toMatchObject(refusal('a..b'));
    // One hint serves start, add-repo and child create, so it recommends no command that would be wrong for one of them.
    expect((caught as { hint: string }).hint).not.toContain('`');
    expect(() => taskBranch('a.b', 'abcd1234')).not.toThrow();
    // Only the slug is checked for it: the id is a hex string made by the CLI, and a repo name no longer is in a branch.
    expect(() => assertValidRepoName('a..b')).not.toThrow();
  });

  it('start with a repository refuses before it creates anything, a dry run included', async () => {
    const root = await rootWithRepo();
    const before = await tasksOf(root);
    for (const dryRun of [true, false]) {
      await expect(startTask(root, 'Fix a..b', ['alpha'], {}, { refreshLocal: false, dryRun })).rejects.toMatchObject({ ...refusal('fix-a..b'), exitCode: 3 });
      expect(await tasksOf(root)).toEqual(before);
    }
    // The mirror of the repository was not made either.
    await expect(fs.stat(mirrorPath(root, 'alpha'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, externalTimeout(60_000));

  it('start without a repository keeps creating and resuming the task, and add-repo to it is refused with nothing changed', async () => {
    const root = await rootWithRepo();
    const created = await startTask(root, 'a..b', [], {});
    expect(created).toMatchObject({ resumed: false, task: { slug: 'a..b' } });
    expect(await startTask(root, 'a..b', [], {})).toMatchObject({ resumed: true, taskRoot: created.taskRoot });
    expect(await startTask(root, 'a..b', [], {}, { noRepos: true })).toMatchObject({ resumed: true, taskRoot: created.taskRoot });
    const taskRoot = created.taskRoot as string;
    const manifestBefore = await fs.readFile(path.join(taskRoot, 'context', 'manifest.yaml'), 'utf8');
    const entriesBefore = await fs.readdir(taskRoot);
    for (const dryRun of [true, false]) {
      await expect(addReposToTask(root, taskRoot, ['alpha'], {}, { refreshLocal: false, dryRun })).rejects.toMatchObject(refusal('a..b'));
    }
    expect(await fs.readFile(path.join(taskRoot, 'context', 'manifest.yaml'), 'utf8')).toBe(manifestBefore);
    expect(await fs.readdir(taskRoot)).toEqual(entriesBefore);
    expect(await tasksOf(root)).toEqual([path.basename(taskRoot)]);
    await expect(fs.stat(mirrorPath(root, 'alpha'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, externalTimeout(60_000));

  it('start with a repository on a repository-free task of that slug keeps its answer', async () => {
    const root = await rootWithRepo();
    await startTask(root, 'a..b', [], {});
    await expect(startTask(root, 'a..b', ['alpha'], {}, { refreshLocal: false })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Existing task uses a different repo set.' });
  });

  it('resume of a task with repositories that was recorded under such a slug does not look at the rule', async () => {
    const root = await rootWithRepo();
    const started = await startTask(root, 'a-b', ['alpha'], {}, { refreshLocal: false });
    const taskRoot = started.taskRoot as string;
    // A manifest edited by hand (no version of the CLI wrote one): resume compares the recorded branch, as it always did.
    const manifest = await readManifest(taskRoot);
    manifest.task.slug = 'a..b';
    manifest.repos.alpha!.task_branch = `task/a..b/${manifest.task.id}`;
    await writeManifest(taskRoot, manifest);
    expect(() => assertResumeCompatible(manifest, ['alpha'])).not.toThrow();
  });

  it('child create refuses it before it creates anything, a dry run included', async () => {
    const root = await rootWithRepo();
    const parent = await startTask(root, 'parent', ['alpha'], {}, { refreshLocal: false });
    const parentId = (parent.task as Manifest['task']).id;
    const before = await tasksOf(root);
    for (const dryRun of [true, false]) {
      await expect(createChildTask(root, parentId, 'kid..one', { repos: ['alpha'], dryRun })).rejects.toMatchObject(refusal('kid..one'));
      expect(await tasksOf(root)).toEqual(before);
    }
  }, externalTimeout(60_000));
});
