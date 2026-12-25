import { Ajv2020 } from 'ajv/dist/2020.js';
import { readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChildTask } from './child.js';
import { readManifest, writeManifest } from './manifest.js';
import { slugify } from './paths.js';
import { externalTimeout, initRoot, jsonSchemaDirectory, makeSourceRepo, makeTempDir, runCli, writeRegistry } from './testing/index.js';

// How start finds the task a name belongs to: a task whose slug is the name exactly as given comes first, and only when
// there is none is the slug derived from the name. Every case looks at the tasks directory afterwards: which task
// directory the command used, and that no second one appeared.

afterEach(() => {
  vi.unstubAllEnvs();
});

// A name whose slug ends in `-`: its 80th character after slugify is the separator before the last word.
const LONG_NAME = 'Fix the login timeout when the session cookie expires during a long upload of a file';
const DASH_SLUG = slugify(LONG_NAME);

async function emptyRoot(): Promise<string> {
  const root = path.join(await makeTempDir('betty-start-name-'), 'root');
  await initRoot(root);
  return root;
}

// A root with one registered worktree repo, `app`.
async function rootWithRepo(): Promise<string> {
  const base = await makeTempDir('betty-start-name-repo-');
  const root = path.join(base, 'root');
  vi.stubEnv('BETTY_POOL_AUTOFILL', '0');
  await initRoot(root);
  const source = await makeSourceRepo(path.join(base, 'sources'), 'app');
  await writeRegistry(root, { repos: { app: { local_path: source, source_preference: 'local-first', base_ref: 'main', read_only: false } } });
  return root;
}

async function start(root: string, ...args: string[]): Promise<{ exitCode: number; data: Record<string, any>; error: Record<string, any>; stderr: string }> {
  const result = await runCli(['--json', 'start', ...args], { root });
  return {
    exitCode: result.exitCode,
    data: result.stdout ? JSON.parse(result.stdout).data : undefined,
    error: result.exitCode !== 0 ? JSON.parse(result.stderr).error : undefined,
    stderr: result.stderr
  };
}

async function taskDirs(root: string): Promise<string[]> {
  return (await fs.readdir(path.join(root, 'tasks'))).sort();
}

describe('start with the slug of an existing task that slugify would not give back', () => {
  it('the long name gives a slug that ends in `-`, which slugify reads as another slug', () => {
    expect(DASH_SLUG).toHaveLength(80);
    expect(DASH_SLUG.endsWith('-')).toBe(true);
    expect(slugify(DASH_SLUG)).toBe(DASH_SLUG.slice(0, -1));
  });

  it('resumes a repository-free task by its slug, a dry run included, and makes no second task', async () => {
    const root = await emptyRoot();
    const created = await start(root, LONG_NAME);
    expect(created.exitCode).toBe(0);
    expect(created.data).toMatchObject({ resumed: false, task: { slug: DASH_SLUG } });
    const dirs = await taskDirs(root);
    expect(dirs).toEqual([path.basename(created.data.taskRoot)]);

    const preview = await start(root, DASH_SLUG, '--dry-run');
    expect(preview.exitCode).toBe(0);
    expect(preview.data).toMatchObject({ dryRun: true, resumed: true, taskRoot: created.data.taskRoot, task: created.data.task });
    expect(await taskDirs(root)).toEqual(dirs);

    const resumed = await start(root, DASH_SLUG);
    expect(resumed.exitCode).toBe(0);
    expect(resumed.data).toMatchObject({ resumed: true, taskRoot: created.data.taskRoot, task: created.data.task });
    expect(await taskDirs(root)).toEqual(dirs);
    // White space around the slug is not part of it.
    expect((await start(root, ` ${DASH_SLUG} `)).data).toMatchObject({ resumed: true, taskRoot: created.data.taskRoot });
    expect(await taskDirs(root)).toEqual(dirs);
  });

  it('resumes a task with repositories by its slug, a dry run included, and makes no second task', async () => {
    const root = await rootWithRepo();
    const created = await start(root, LONG_NAME, '--repo', 'app', '--no-refresh-local');
    expect(created.exitCode).toBe(0);
    expect(created.data).toMatchObject({ resumed: false, task: { slug: DASH_SLUG }, repos: ['app'] });
    const dirs = await taskDirs(root);
    expect(dirs).toEqual([path.basename(created.data.taskRoot)]);

    const preview = await start(root, DASH_SLUG, '--repo', 'app', '--dry-run');
    expect(preview.exitCode).toBe(0);
    expect(preview.data).toMatchObject({ dryRun: true, resumed: true, taskRoot: created.data.taskRoot, repos: ['app'] });
    expect(await taskDirs(root)).toEqual(dirs);

    const resumed = await start(root, DASH_SLUG, '--repo', 'app', '--no-refresh-local');
    expect(resumed.exitCode).toBe(0);
    expect(resumed.data).toMatchObject({ resumed: true, taskRoot: created.data.taskRoot, task: created.data.task, repos: ['app'] });
    expect(await taskDirs(root)).toEqual(dirs);
    // The resume checks apply as to any resume: the repos of the task must match.
    const drift = await start(root, DASH_SLUG);
    expect(drift.exitCode).not.toBe(0);
    expect(drift.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Existing task uses a different repo set.' });
    expect(await taskDirs(root)).toEqual(dirs);
  }, externalTimeout(60_000));

  it('reaches each of two tasks whose slugs differ only in the trailing `-` by its own slug', async () => {
    const root = await emptyRoot();
    const plain = (await start(root, 'a'.repeat(79))).data;
    const dashed = (await start(root, `${'a'.repeat(79)} b`)).data;
    expect(plain.task.slug).toBe('a'.repeat(79));
    expect(dashed.task.slug).toBe(`${'a'.repeat(79)}-`);
    expect(dashed.taskRoot).not.toBe(plain.taskRoot);
    const dirs = await taskDirs(root);
    expect(dirs).toHaveLength(2);

    expect((await start(root, `${'a'.repeat(79)}-`)).data).toMatchObject({ resumed: true, taskRoot: dashed.taskRoot });
    expect((await start(root, 'a'.repeat(79))).data).toMatchObject({ resumed: true, taskRoot: plain.taskRoot });
    expect((await start(root, `${'a'.repeat(79)}-`, '--dry-run')).data).toMatchObject({ resumed: true, taskRoot: dashed.taskRoot });
    expect(await taskDirs(root)).toEqual(dirs);
  });

  it('resumes a repository-free task whose slug an earlier release kept with a leading `.` or `-` or a trailing `.` or `.lock`', async () => {
    const root = await emptyRoot();
    // An earlier release kept these ends in the slug of a repository-free task. Rewrite tasks created now to what it left on disk.
    const legacy: Record<string, string> = {};
    for (const slug of ['.hidden', '-x', 'release.lock', 'v1.']) {
      const created = (await start(root, `placeholder ${Object.keys(legacy).length}`)).data;
      const legacyRoot = path.join(root, 'tasks', `task-${slug}-${created.task.id}`);
      await fs.rename(created.taskRoot, legacyRoot);
      const manifest = await readManifest(legacyRoot);
      manifest.task.slug = slug;
      await writeManifest(legacyRoot, manifest);
      legacy[slug] = legacyRoot;
    }
    const dirs = await taskDirs(root);
    for (const [slug, legacyRoot] of Object.entries(legacy)) {
      expect(slugify(slug)).not.toBe(slug);
      // `--` ends the options, so that `-x` is read as the name.
      const resumed = await start(root, '--', slug);
      expect(resumed.error, slug).toBeUndefined();
      expect(resumed.exitCode, slug).toBe(0);
      expect(resumed.data, slug).toMatchObject({ resumed: true, taskRoot: legacyRoot, task: { slug } });
    }
    expect(await taskDirs(root)).toEqual(dirs);
    // The match is exact: another case is another name, which goes through slugify as before.
    const upper = await start(root, '.HIDDEN');
    expect(upper.data).toMatchObject({ resumed: false, task: { slug: 'hidden' } });
    expect(await taskDirs(root)).toEqual([...dirs, path.basename(upper.data.taskRoot)].sort());
  });

  it('refuses when several active tasks have that slug exactly, and changes nothing', async () => {
    const root = await emptyRoot();
    const created = (await start(root, LONG_NAME)).data;
    // A second task directory with the same slug and another id, as two concurrent starts could leave.
    const copyRoot = path.join(root, 'tasks', `task-${DASH_SLUG}-ffffffff`);
    await fs.cp(created.taskRoot, copyRoot, { recursive: true });
    const manifest = await readManifest(copyRoot);
    manifest.task.id = 'ffffffff';
    await writeManifest(copyRoot, manifest);
    const dirs = await taskDirs(root);
    const refused = await start(root, DASH_SLUG);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Multiple active tasks match this slug.',
      details: { slug: DASH_SLUG, taskRoots: expect.arrayContaining([created.taskRoot, copyRoot]) }
    });
    expect(refused.error.details.taskRoots).toHaveLength(2);
    expect(await taskDirs(root)).toEqual(dirs);
  });

  it('refuses a child task reached by its slug, as for any slug that belongs to a child task', async () => {
    const root = await rootWithRepo();
    const parent = (await start(root, 'parent', '--repo', 'app', '--no-refresh-local')).data;
    const child = await createChildTask(root, parent.task.id, LONG_NAME, { repos: ['app'] });
    expect(child.task).toMatchObject({ slug: DASH_SLUG });
    const dirs = await taskDirs(root);
    const refused = await start(root, DASH_SLUG, '--repo', 'app', '--no-refresh-local');
    expect(refused.exitCode).not.toBe(0);
    expect(refused.error).toMatchObject({ message: 'The slug belongs to a child task, which start cannot resume.', details: { childRoot: child.taskRoot } });
    expect(await taskDirs(root)).toEqual(dirs);
  }, externalTimeout(60_000));
});

describe('start through the exact slug of a task: what stays the same as for any resume', () => {
  // Rewrites a task created now to what an earlier release left on disk for a repository-free task under `slug`.
  async function legacyTask(root: string, slug: string): Promise<string> {
    const created = (await start(root, `placeholder ${slug.length}`)).data;
    const legacyRoot = path.join(root, 'tasks', `task-${slug}-${created.task.id}`);
    await fs.rename(created.taskRoot, legacyRoot);
    const manifest = await readManifest(legacyRoot);
    manifest.task.slug = slug;
    await writeManifest(legacyRoot, manifest);
    return legacyRoot;
  }

  it('checks the repo selection of an earlier repository-free slug, refuses a mismatch and creates no task', async () => {
    const root = await rootWithRepo();
    const legacyRoot = await legacyTask(root, '.hidden');
    const dirs = await taskDirs(root);
    const manifest = await fs.readFile(path.join(legacyRoot, 'context', 'manifest.yaml'), 'utf8');
    const refused = await start(root, '--repo', 'app', '--no-refresh-local', '--', '.hidden');
    expect(refused.exitCode).not.toBe(0);
    expect(refused.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Existing task uses a different repo set.', details: { existingRepos: [], requestedRepos: ['app'] } });
    expect(await taskDirs(root)).toEqual(dirs);
    expect(await fs.readFile(path.join(legacyRoot, 'context', 'manifest.yaml'), 'utf8')).toBe(manifest);
  }, externalTimeout(60_000));

  it('keeps the slug and directory of an earlier slug it resumes, and says nothing about the name, which is the slug', async () => {
    const root = await emptyRoot();
    const legacyRoot = await legacyTask(root, 'release.lock');
    const dirs = await taskDirs(root);
    for (const args of [['--dry-run'], []]) {
      const resumed = await start(root, ...args, '  release.lock  ');
      expect(resumed.exitCode, args.join(' ')).toBe(0);
      expect(resumed.data).toMatchObject({ resumed: true, taskRoot: legacyRoot, task: { slug: 'release.lock' } });
      expect(resumed.data).not.toHaveProperty('resumedHint');
    }
    expect((await readManifest(legacyRoot)).task.slug).toBe('release.lock');
    expect(await taskDirs(root)).toEqual(dirs);
  });

  it('carries no resumedHint on a resume through the slug that ends in `-`, with white space around it too', async () => {
    const root = await emptyRoot();
    const created = (await start(root, LONG_NAME)).data;
    const resumed = (await start(root, `\t${DASH_SLUG}\n`)).data;
    expect(resumed).toMatchObject({ resumed: true, taskRoot: created.taskRoot });
    expect(resumed).not.toHaveProperty('resumedHint');
  });

  it('prints no resumedHint in the failure of a resume through a name that is not the slug', async () => {
    const root = await rootWithRepo();
    const created = (await start(root, 'feat (α)')).data;
    const refused = await start(root, 'feat (β)', '--repo', 'app', '--no-refresh-local');
    expect(refused.exitCode).not.toBe(0);
    expect(refused.error).toMatchObject({ message: 'Existing task uses a different repo set.' });
    expect(refused.stderr).not.toContain('resumedHint');
    expect(await taskDirs(root)).toEqual([path.basename(created.taskRoot)]);
  }, externalTimeout(60_000));
});

describe('start with a name that is no task slug exactly', () => {
  it('derives the slug and the directory name as before, and resumes the task of the derived slug', async () => {
    const root = await emptyRoot();
    const created = await start(root, '  Fix Login!  ');
    expect(created.data).toMatchObject({ resumed: false, task: { slug: 'fix-login' } });
    expect(path.basename(created.data.taskRoot)).toBe(`task-fix-login-${created.data.task.id}`);
    expect(await taskDirs(root)).toEqual([path.basename(created.data.taskRoot)]);
    expect((await start(root, 'FIX login')).data).toMatchObject({ resumed: true, taskRoot: created.data.taskRoot });

    // A name that is not what slugify gives for it, with no task of that slug, is slugified: `fix-login-` resumes
    // `fix-login`, and `abc-` creates `abc`.
    expect((await start(root, 'fix-login-')).data).toMatchObject({ resumed: true, taskRoot: created.data.taskRoot });
    const abc = await start(root, 'abc-');
    expect(abc.data).toMatchObject({ resumed: false, task: { slug: 'abc' } });
    expect(path.basename(abc.data.taskRoot)).toBe(`task-abc-${abc.data.task.id}`);
    // A name with a path separator never names a directory: it is slugified too.
    const nested = await start(root, '../tasks/x');
    expect(nested.data).toMatchObject({ resumed: false, task: { slug: 'tasks-x' } });
    expect(await taskDirs(root)).toEqual([created.data.taskRoot, abc.data.taskRoot, nested.data.taskRoot].map((dir) => path.basename(dir)).sort());
  });
});

describe('start that resumes a task through a name that is not its slug', () => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  for (const file of readdirSync(jsonSchemaDirectory()).filter((name) => name.endsWith('.schema.json'))) {
    ajv.addSchema(JSON.parse(readFileSync(path.join(jsonSchemaDirectory(), file), 'utf8')), file);
  }
  function expectStartResult(data: unknown): void {
    const validate = ajv.getSchema('start-result.schema.json')!;
    expect(validate({ ok: true, command: 'start', data }), JSON.stringify(validate.errors)).toBe(true);
  }
  // The command for a new task, with the selection of the resumed task.
  const NEW_TASK = (selection: string) => `If you meant a new task, start one under a name whose slug differs, \`betty start <new-name>${selection} --json\` with that name in place of <new-name>: `;
  const SHARED = "the slug keeps only a-z, 0-9, '.', '_' and '-' of the lower-cased name and at most 80 characters, so names that differ only in other characters, in case or after the 80th character share a slug (a name with none of those characters and a character outside ASCII gets a slug from a hash of the whole name instead).";

  it('says which name was given, which task its slug resumed and how to get a new task, a dry run included, and changes nothing else', async () => {
    const root = await emptyRoot();
    const created = await start(root, 'feat (α)', '--workspace-name', 'Login fix');
    expect(created.data).toMatchObject({ resumed: false, task: { slug: 'feat', workspace_name: 'Login fix' } });
    expect(created.data).not.toHaveProperty('resumedHint');
    const taskRoot = created.data.taskRoot as string;
    const dirs = await taskDirs(root);
    const manifest = await fs.readFile(path.join(taskRoot, 'context', 'manifest.yaml'), 'utf8');
    const hint = `The name "feat (β)" has the slug \`feat\`, the slug of the task this start resumed: ${path.basename(taskRoot)}, created at ${created.data.task.created_at}, workspace name "Login fix". ${NEW_TASK('')}${SHARED}`;

    const preview = await start(root, '  feat (β) ', '--dry-run');
    expect(preview.exitCode).toBe(0);
    expect(preview.data).toMatchObject({ dryRun: true, resumed: true, taskRoot, resumedHint: hint });
    expect(Object.keys(preview.data).indexOf('resumedHint')).toBe(Object.keys(preview.data).indexOf('resumed') + 1);
    expectStartResult(preview.data);

    const resumed = await start(root, 'feat (β)');
    expect(resumed.exitCode).toBe(0);
    expect(resumed.stderr).toBe('');
    expect(resumed.data).toMatchObject({ resumed: true, taskRoot, task: created.data.task, resumedHint: hint });
    expect(Object.keys(resumed.data).indexOf('resumedHint')).toBe(Object.keys(resumed.data).indexOf('resumed') + 1);
    expectStartResult(resumed.data);
    // Without the field, the result is what a resume through the slug itself gives.
    const { resumedHint: _hint, ...rest } = resumed.data;
    const bySlug = (await start(root, 'feat')).data;
    expect(Object.keys(rest)).toEqual(Object.keys(bySlug));
    expect(rest.task).toEqual(bySlug.task);
    // --brief keeps the field, as it keeps every top-level field other than the task block and the doctor report.
    const brief = await runCli(['--json', '--brief', 'start', 'feat (β)'], { root });
    expect(JSON.parse(brief.stdout).data).toMatchObject({ brief: true, resumed: true, resumedHint: hint });
    expect(brief.stderr).toBe('');
    // No second task, and the manifest records nothing about the name.
    expect(await taskDirs(root)).toEqual(dirs);
    expect(await fs.readFile(path.join(taskRoot, 'context', 'manifest.yaml'), 'utf8')).toBe(manifest);
    // The name is in the command log of each resume, with the rest of its result, and in no other file of the root
    // (the lifecycle operation records keep the result without the field).
    const holders: string[] = [];
    for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name);
      if (entry.isFile() && (await fs.readFile(file, 'utf8')).includes('β')) holders.push(path.relative(taskRoot, file));
    }
    expect(holders.length).toBe(2);
    for (const holder of holders) expect(holder).toMatch(/^context\/runs\/[^/]+\/command-result\.json$/);
  });

  it('leaves out the workspace name of a task that has none', async () => {
    const root = await emptyRoot();
    const created = (await start(root, 'Fix Login!')).data;
    const resumed = (await start(root, 'fix login?')).data;
    expect(resumed.resumedHint).toBe(`The name "fix login?" has the slug \`fix-login\`, the slug of the task this start resumed: ${path.basename(created.taskRoot)}, created at ${created.task.created_at}. ${NEW_TASK('')}${SHARED}`);
    expectStartResult(resumed);
    // A repository-free task gets the command without a selection, which creates a repository-free task.
    const command = /`betty ([^`]+)`/.exec(resumed.resumedHint)![1]!.replace('<new-name>', 'fix-login-2').split(' ');
    expect(command).toEqual(['start', 'fix-login-2', '--json']);
    const second = await runCli(command, { root });
    expect(JSON.parse(second.stdout).data).toMatchObject({ resumed: false, task: { slug: 'fix-login-2' }, repos: [] });
    expect((await taskDirs(root)).length).toBe(2);
  });

  it('is absent when the name is the slug, in any case and with white space around it, also after an exact match', async () => {
    const root = await emptyRoot();
    const created = (await start(root, 'feat')).data;
    for (const name of ['feat', 'FEAT', '  Feat  ']) {
      const resumed = (await start(root, name)).data;
      expect(resumed, name).toMatchObject({ resumed: true, taskRoot: created.taskRoot });
      expect(resumed, name).not.toHaveProperty('resumedHint');
      expect((await start(root, name, '--dry-run')).data, name).not.toHaveProperty('resumedHint');
    }
    const dashed = (await start(root, LONG_NAME)).data;
    expect(dashed).not.toHaveProperty('resumedHint');
    const exact = (await start(root, DASH_SLUG)).data;
    expect(exact).toMatchObject({ resumed: true, taskRoot: dashed.taskRoot });
    expect(exact).not.toHaveProperty('resumedHint');
    // The long name itself is not the slug: its resume says so.
    expect((await start(root, LONG_NAME)).data.resumedHint).toContain(`has the slug \`${DASH_SLUG}\``);
    expect(await taskDirs(root)).toEqual([created.taskRoot, dashed.taskRoot].map((dir) => path.basename(dir)).sort());
  });

  it('is absent when a name with nothing ASCII left resumes the task of its hashed slug, which no other name has', async () => {
    const root = await emptyRoot();
    const created = (await start(root, 'Привет')).data;
    expect(created.task.slug).toMatch(/^task-[0-9a-f]{8}$/);
    // The same name, also in another case, with white space around it and in the dry run: only this name has the slug.
    for (const args of [['Привет'], ['  ПРИВЕТ '], ['Привет', '--dry-run']]) {
      const resumed = (await start(root, ...args)).data;
      expect(resumed).toMatchObject({ resumed: true, taskRoot: created.taskRoot });
      expect(resumed).not.toHaveProperty('resumedHint');
    }
    // Another such name is another task, so it has nothing to say either.
    const other = (await start(root, 'Пока')).data;
    expect(other).toMatchObject({ resumed: false });
    expect(other.task.slug).not.toBe(created.task.slug);
    expect(await taskDirs(root)).toEqual([created.taskRoot, other.taskRoot].map((dir) => path.basename(dir)).sort());
  });

  it('is there for a name of ASCII punctuation alone, which shares the bare slug task with every other such name', async () => {
    const root = await emptyRoot();
    const created = (await start(root, '!!!')).data;
    expect(created.task.slug).toBe('task');
    const resumed = (await start(root, '???')).data;
    expect(resumed).toMatchObject({ resumed: true, taskRoot: created.taskRoot });
    expect(resumed.resumedHint).toBe(`The name "???" has the slug \`task\`, the slug of the task this start resumed: ${path.basename(created.taskRoot)}, created at ${created.task.created_at}. ${NEW_TASK('')}${SHARED}`);
  });

  it('is there on the resume of a task with repositories', async () => {
    const root = await rootWithRepo();
    const created = (await start(root, 'App Work', '--repo', 'app', '--no-refresh-local')).data;
    const resumed = await start(root, 'app work!', '--repo', 'app', '--no-refresh-local');
    expect(resumed.exitCode).toBe(0);
    expect(resumed.data).toMatchObject({ resumed: true, taskRoot: created.taskRoot });
    expect(resumed.data.resumedHint).toBe(`The name "app work!" has the slug \`app-work\`, the slug of the task this start resumed: ${path.basename(created.taskRoot)}, created at ${created.task.created_at}. ${NEW_TASK(' --repo app')}${SHARED}`);
    expectStartResult(resumed.data);
    expect(await taskDirs(root)).toEqual([path.basename(created.taskRoot)]);
    // The command it prints, with a name in place of the placeholder, creates a new task with the same repos.
    const command = /`betty ([^`]+)`/.exec(resumed.data.resumedHint)![1]!.replace('<new-name>', 'app-work-two').split(' ');
    expect(command).toEqual(['start', 'app-work-two', '--repo', 'app', '--json']);
    const second = await runCli([...command, '--no-refresh-local'], { root });
    expect(second.exitCode).toBe(0);
    expect(JSON.parse(second.stdout).data).toMatchObject({ resumed: false, task: { slug: 'app-work-two' }, repos: ['app'] });
    expect((await taskDirs(root)).length).toBe(2);
  }, externalTimeout(60_000));
});
