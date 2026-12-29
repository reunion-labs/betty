import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetDistribution, setDistribution } from './distribution.js';
import { clearStartFailure, recordStartFailure, renderTaskFiles, replaceTaskFile, taskSurfaceContents } from './templates.js';
import type { ContextSeed, Manifest } from './types.js';
import { makeTempDir } from './testing/index.js';

const CREATED_AT = '2026-05-25T00:00:00.000Z';
const INFRASTRUCTURE_RULE =
  '- Do not edit `cache`, `archive`, `quarantine`, or other infrastructure paths unless the task explicitly says so: other tasks share the mirrors under `cache`, and `archive` and `quarantine` hold what the CLI set aside, which can be the only copy of work.';
const VALIDATION_HEADER = '# Validation\n\n| Date | Check | How | Result | Evidence |\n| --- | --- | --- | --- | --- |\n';

function manifestFor(id: string, workspaceName: string | null = null): Manifest {
  return {
    schema_version: 3,
    task: { id, slug: `slug-${id}`, workspace_name: workspaceName, created_at: CREATED_AT },
    defaults: { freshness_window_seconds: 300 },
    repos: {
      'repo-a': {
        source: { canonical: '/tmp/repo-a', value: '/tmp/repo-a', type: 'local_path', preference: 'local-first', git_url: null, local_path: '/tmp/repo-a' },
        cache: '/tmp/cache/repo-a.git',
        path: 'repos/repo-a',
        base_ref: 'main',
        base_ref_resolved_sha: null,
        task_branch: `task/slug-${id}/repo-a/${id}`,
        read_only: false,
        runtime: { checkout: { type: 'full' }, materialization: { type: 'worktree' } },
        fetch: { last_at: null, last_status: 'unknown' }
      }
    }
  };
}

async function render(id: string, seed: ContextSeed = {}, workspaceName: string | null = null) {
  const taskRoot = path.join(await makeTempDir('betty-templates-'), `task-${id}`);
  const manifest = manifestFor(id, workspaceName);
  await renderTaskFiles(taskRoot, manifest, seed);
  const read = (file: string) => fs.readFile(path.join(taskRoot, file), 'utf8');
  return { taskRoot, manifest, read, currentTaskPath: path.join(taskRoot, 'context', 'current-task.md') };
}

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`${heading}\n\n`);
  expect(start).toBeGreaterThanOrEqual(0);
  const body = markdown.slice(start + heading.length + 2);
  const next = body.search(/\n\n## /);
  return next === -1 ? body : body.slice(0, next);
}

describe('rendered AGENTS.md', () => {
  it('adds startup steps 5 and 6 and a Record Keeping section between Working Rules and Tooling', async () => {
    const { taskRoot, manifest, read } = await render('agents01');
    const agents = await read('AGENTS.md');

    expect(agents.match(/^## .+$/gm)).toEqual([
      '## Task Identity',
      '## Startup Protocol',
      '## Active Repositories',
      '## Working Rules',
      '## Record Keeping',
      '## Tooling'
    ]);
    expect(section(agents, '## Startup Protocol')).toBe(
      [
        '1. Read `context/current-task.md` and `context/manifest.yaml`.',
        '2. Treat `context/current-task.md` as the current state of the task and keep it current as described in Record Keeping.',
        '3. If a missing fact can be discovered from the repos, explore first.',
        '4. Ask the user only for product intent, acceptance criteria, destructive actions, or other high-impact missing decisions.',
        '5. Before changing a repository, read its own `AGENTS.md` or contributor guide and follow its workflow.',
        '6. Read files that an integration keeps under `context/<integration>/`, such as a dispatch handoff; `context/current-task.md` remains the source of current facts.'
      ].join('\n')
    );
    expect(section(agents, '## Record Keeping')).toBe(
      [
        'These rules fix where records go and what shape they take, not how you work.',
        '',
        '- Rewrite sections of `context/current-task.md` in place when facts change instead of appending "Latest ..." sections, and keep it readable in one pass (roughly 200 lines).',
        '- Append history to `context/notes/log.md`, one dated line per event.',
        '- Put conclusions such as designs, investigation reports, and review results in `context/notes/<topic>.md`.',
        '- Record each check as one row in `context/notes/validation.md`: what was checked, how, the result, and the evidence path. Include cross-repo validation and ordering.',
        '- Put raw outputs such as JSON, logs, stderr, and screenshots under `context/evidence/<YYYYMMDD>-<topic>/` and link them from the conclusion.',
        '- `context/runs/` is written by betty; do not add files there.',
        '- Integrations such as bot orchestrators keep their files under `context/<integration>/`.'
      ].join('\n')
    );
    expect(section(agents, '## Working Rules')).not.toContain('validation.md');
    expect(section(agents, '## Tooling')).toContain(
      '- Use `betty doctor task-agents01 --json` to verify workspace health. It exits 1 whenever `ok` is false, uncommitted changes included, with the result in `error.details`; `operational: true` there means the workspace is usable, and the error\'s hint says whether a repair applies.\n'
    );
    expect(agents).not.toContain('whiteboard');
    expect(agents).toBe(taskSurfaceContents(taskRoot, manifest)['AGENTS.md']);
  });

  it('names no deprecated open command, and keeps the lines for Cursor and Codex App', async () => {
    const { taskRoot, read } = await render('tooling01');
    const tooling = section(await read('AGENTS.md'), '## Tooling').trimEnd();
    expect(tooling).not.toMatch(/betty open|--ide/);
    expect(tooling.split('\n').slice(-2)).toEqual([
      `- On a local graphical client with Cursor on PATH, open Cursor with \`cursor --new-window "${path.join(taskRoot, 'slug-tooling01.code-workspace')}"\`.`,
      `- Open Codex App with \`open "codex://threads/new?path=${encodeURIComponent(taskRoot)}"\`. Codex App expects the task root path; do not pass the \`.code-workspace\` file.`
    ]);
  });

  it('puts the instructions of the task, normalized like the personal prompt, right before User Instructions', () => {
    const agentsWith = (texts: Partial<Manifest['task']>) => {
      const manifest = manifestFor('instr01');
      Object.assign(manifest.task, texts);
      return taskSurfaceContents('/agent/tasks/task-instr01', manifest)['AGENTS.md']!;
    };
    const plain = agentsWith({});
    const block = [
      '## Task Instructions',
      "Follow these instructions, which the workspace user gave for this task only, in everything you do here. They override your default assumptions and habits, and User Instructions where the two conflict; only defer to an explicit requirement in the task sections above or in a repository's own instructions.",
      '# Só a interface\n\n1. Сначала `web`\n   - Затем `api`\n'
    ].join('\n\n');
    const instructions = '\r\n# Só a interface\r\n\r\n1. Сначала `web`\r\n   - Затем `api`\r\n  ';
    expect(agentsWith({ instructions })).toBe(`${plain}\n${block}`);
    const both = agentsWith({ instructions, personal_prompt: 'Reply in English.' });
    expect(both.startsWith(`${plain}\n${block}\n## User Instructions\n\n`)).toBe(true);
    expect(both).toBe(`${plain}\n${block}${agentsWith({ personal_prompt: 'Reply in English.' }).slice(plain.length)}`);
    for (const empty of [null, '', ' \r\n\t']) expect(agentsWith({ instructions: empty })).toBe(plain);
  });

  it('says each Working Rule once, with the reason for each prohibition', async () => {
    const { read } = await render('rules01');
    expect(section(await read('AGENTS.md'), '## Working Rules')).toBe(
      [
        '- Treat `context/manifest.yaml` as the source of truth for repo paths, sources, base refs, and branches.',
        "- Edit business code and run repo commands, with an explicit cwd, only in each repository's `Path` under Active Repositories. `Path` is relative to Task Root; `Source` and `Local Path` name the registered source the checkout was created from, which lies outside this task: do not edit, build, or commit there.",
        '- Do not run install, build, test, lint, commit, or push from the task root: it is not a repository, so those commands reach no repository or an enclosing one.',
        '- Each task-local repo has Git `origin` pointed at the remote (`git_url`) when available, so commands from its `Path` target the configured source.',
        '- Worktree materialized repos use the task mirror as their Git common-dir: do not prune or rebuild that mirror while the task is active, because the checkout cannot work without it.',
        INFRASTRUCTURE_RULE
      ].join('\n')
    );
  });

  it('explains the materialization only where a source-backed repo needs it, and the origin only where a task-local repo has one', () => {
    const source = { checkout: { type: 'full' }, materialization: { type: 'dangerously-cursor-source', cursor_only: true, source_path: '/tmp/repo-a' } };
    const fullCheckout = '- Full checkout repos are materialized by `runtime.materialization.type`: worktree is the default, and dangerously-cursor-source uses the registered source path.';
    const sourceOnly = manifestFor('rules02');
    sourceOnly.repos['repo-a'].runtime = source;
    const sourceRules = section(taskSurfaceContents('/tmp/task-rules02', sourceOnly)['AGENTS.md'], '## Working Rules');
    expect(sourceRules).toBe(
      [
        '- Treat `context/manifest.yaml` as the source of truth for repo paths, sources, base refs, and branches.',
        "- Edit business code and run repo commands, with an explicit cwd, only in each repository's `Path` under Active Repositories.",
        '- Do not run install, build, test, lint, commit, or push from the task root: it is not a repository, so those commands reach no repository or an enclosing one.',
        fullCheckout,
        INFRASTRUCTURE_RULE
      ].join('\n')
    );

    const mixed = manifestFor('rules03');
    mixed.repos['repo-b'] = { ...structuredClone(mixed.repos['repo-a']), path: 'repos/repo-b', runtime: source };
    const mixedRules = section(taskSurfaceContents('/tmp/task-rules03', mixed)['AGENTS.md'], '## Working Rules');
    expect(mixedRules).toContain(
      "\n- Edit business code and run repo commands, with an explicit cwd, only in each repository's `Path` under Active Repositories. A task-local repo's `Path` is relative to Task Root; its `Source` and `Local Path` name the registered source it was created from, which lies outside this task: do not edit, build, or commit there.\n"
    );
    expect(mixedRules).toContain('\n- Task-local full checkout repos have Git `origin` pointed at the remote (`git_url`).\n');
    expect(mixedRules).toContain('Worktree materialized repos use the task mirror');
    expect(mixedRules).toContain(`\n${fullCheckout}\n`);
  });

  it('adds the Read Only rule only to a task that has a read-only repository', () => {
    const readOnlyRule = '- A repository marked `Read Only: true` was registered read-only: read it, but do not edit, commit, or push in it.';
    const manifest = manifestFor('rules04');
    expect(taskSurfaceContents('/tmp/task-rules04', manifest)['AGENTS.md']).not.toContain('Read Only: true');
    expect(taskSurfaceContents('/tmp/task-rules04', manifest)['AGENTS.md']).not.toContain(readOnlyRule);
    manifest.repos['repo-a'].read_only = true;
    const agents = taskSurfaceContents('/tmp/task-rules04', manifest)['AGENTS.md'];
    expect(agents).toContain('  - Read Only: true\n');
    expect(section(agents, '## Working Rules')).toContain(
      `the checkout cannot work without it.\n${readOnlyRule}\n${INFRASTRUCTURE_RULE}`
    );
  });

  it('does not depend on the context seed', async () => {
    const seeded = await render('agents02', { goal: 'Seeded goal', knownFacts: ['fact'], contextText: 'context' });
    const agents = await seeded.read('AGENTS.md');
    expect(agents).toBe(taskSurfaceContents(seeded.taskRoot, seeded.manifest)['AGENTS.md']);
    expect(agents).not.toContain('Seeded goal');
  });
});

describe('rendered current-task.md', () => {
  it('renders the section skeleton with comment placeholders when there is no seed', async () => {
    const { read } = await render('current01', {}, 'Display Name');
    expect(await read('context/current-task.md')).toBe(`# Current Task

## Goal

<!-- What this task must achieve. -->

## Current State

<!-- Rewrite in place as work moves: owner, branches and MRs, what is done, blockers. -->

## Next Step

<!-- The next concrete action for whoever continues. -->

## Open Questions

<!-- Decisions only the user can make. When you can, state an assumption and keep going. -->

## Decisions

<!-- One line per decision: date · decision · reason. -->

## Constraints

- Work only inside this task workspace; business repositories are listed in \`AGENTS.md\`.

## Success Criteria

<!-- How to tell that the task is done. -->

## Expected Output

<!-- What to deliver. -->

## Known Facts

<!-- Confirmed facts, with where they came from. -->

## Background

<!-- Why this task exists. -->

## Task Info

- Created at: ${CREATED_AT}
- Task type: custom
`);
  });

  it('fills every seeded section in place and adds trimmed Additional Context before Task Info', async () => {
    const { read } = await render(
      'current02',
      {
        goal: 'Ship the retry fix',
        background: 'Retries fail on 5xx.',
        successCriteria: ['retries succeed', 'no duplicate writes'],
        knownFacts: ['error rate is 2%'],
        constraints: ['no schema changes'],
        expectedOutput: 'An MR with tests',
        openQuestions: ['Which regions?'],
        taskType: 'bugfix',
        contextText: '\n  pasted context\nsecond line  \n\n'
      },
      'Retry Fix'
    );
    const currentTask = await read('context/current-task.md');
    expect(currentTask.match(/^## .+$/gm)).toEqual([
      '## Goal',
      '## Current State',
      '## Next Step',
      '## Open Questions',
      '## Decisions',
      '## Constraints',
      '## Success Criteria',
      '## Expected Output',
      '## Known Facts',
      '## Background',
      '## Additional Context',
      '## Task Info'
    ]);
    expect(section(currentTask, '## Goal')).toBe('Ship the retry fix');
    expect(section(currentTask, '## Open Questions')).toBe('- Which regions?');
    expect(section(currentTask, '## Constraints')).toBe('- no schema changes');
    expect(section(currentTask, '## Success Criteria')).toBe('- retries succeed\n- no duplicate writes');
    expect(section(currentTask, '## Expected Output')).toBe('An MR with tests');
    expect(section(currentTask, '## Known Facts')).toBe('- error rate is 2%');
    expect(section(currentTask, '## Background')).toBe('Retries fail on 5xx.');
    expect(section(currentTask, '## Additional Context')).toBe('pasted context\nsecond line');
    expect(section(currentTask, '## Task Info')).toBe(`- Created at: ${CREATED_AT}\n- Task type: bugfix\n`);
    expect(currentTask).not.toContain('Workspace name');
    expect(currentTask).not.toContain('repos/');
  });

  it('uses the placeholders for empty seed lists', async () => {
    const { read } = await render('current03', { successCriteria: [], constraints: [], knownFacts: [], openQuestions: [] });
    const currentTask = await read('context/current-task.md');
    expect(section(currentTask, '## Success Criteria')).toBe('<!-- How to tell that the task is done. -->');
    expect(section(currentTask, '## Constraints')).toBe('- Work only inside this task workspace; business repositories are listed in `AGENTS.md`.');
    expect(section(currentTask, '## Known Facts')).toBe('<!-- Confirmed facts, with where they came from. -->');
    expect(section(currentTask, '## Open Questions')).toBe(
      '<!-- Decisions only the user can make. When you can, state an assumption and keep going. -->'
    );
  });
});

describe('rendered context files', () => {
  it('creates a validation table and an empty runs directory but no plan.md, and keeps existing records on re-render', async () => {
    const { taskRoot, manifest, read } = await render('files01', { goal: 'First goal' });
    expect(await fs.readdir(path.join(taskRoot, 'context', 'notes'))).toEqual(['validation.md']);
    expect(await fs.readdir(path.join(taskRoot, 'context', 'runs'))).toEqual([]);
    expect(await read('context/notes/validation.md')).toBe(VALIDATION_HEADER);

    const row = '| 2026-05-25 | unit tests | pnpm test | pass | context/evidence/20260525-tests/ |\n';
    await fs.appendFile(path.join(taskRoot, 'context', 'notes', 'validation.md'), row);
    const currentTask = await read('context/current-task.md');
    await fs.writeFile(path.join(taskRoot, 'AGENTS.md'), 'drifted\n');

    await renderTaskFiles(taskRoot, manifest, { goal: 'Second goal' });
    expect(await read('context/notes/validation.md')).toBe(`${VALIDATION_HEADER}${row}`);
    expect(await read('context/current-task.md')).toBe(currentTask);
    expect(await read('AGENTS.md')).toBe(taskSurfaceContents(taskRoot, manifest)['AGENTS.md']);
    await expect(fs.access(path.join(taskRoot, 'context', 'notes', 'plan.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('rendered repository-free surfaces', () => {
  function noRepoManifest(id: string, workspaceName: string | null = null): Manifest {
    return {
      schema_version: 3,
      task: { id, slug: `slug-${id}`, workspace_name: workspaceName, created_at: CREATED_AT },
      defaults: { freshness_window_seconds: 300 },
      repos: {}
    };
  }

  async function renderNoRepos(id: string, seed: ContextSeed = {}) {
    const taskRoot = path.join(await makeTempDir('betty-templates-'), `task-${id}`);
    const manifest = noRepoManifest(id);
    await renderTaskFiles(taskRoot, manifest, seed);
    const read = (file: string) => fs.readFile(path.join(taskRoot, file), 'utf8');
    return { taskRoot, manifest, read };
  }

  it('renders the repository-free AGENTS.md protocol, repository list, and working rules', async () => {
    const { taskRoot, manifest, read } = await renderNoRepos('noagents01');
    const agents = await read('AGENTS.md');
    expect(agents.match(/^## .+$/gm)).toEqual([
      '## Task Identity',
      '## Startup Protocol',
      '## Active Repositories',
      '## Working Rules',
      '## Record Keeping',
      '## Tooling'
    ]);
    expect(section(agents, '## Startup Protocol')).toBe(
      [
        '1. Read `context/current-task.md` and `context/manifest.yaml`.',
        '2. Treat `context/current-task.md` as the current state of the task and keep it current as described in Record Keeping.',
        '3. Look for missing facts in files under `context/` and the task root before asking.',
        '4. Ask the user only for product intent, acceptance criteria, destructive actions, or other high-impact missing decisions.',
        '5. Keep all work products inside this task root; this workspace has no business repositories.',
        '6. Read files that an integration keeps under `context/<integration>/`, such as a dispatch handoff; `context/current-task.md` remains the source of current facts.'
      ].join('\n')
    );
    expect(section(agents, '## Active Repositories')).toBe(
      [
        'None.',
        '',
        'This is a repository-free workspace for Prompt, configuration, and other non-code work. Keep drafts and research under the task root or `context/`; do not invent repositories or run repository commands. Add the first repository with `betty add-repo task-noagents01 --repo <name>` when code changes become necessary.'
      ].join('\n')
    );
    const workingRules = section(agents, '## Working Rules');
    expect(workingRules).toContain('- This workspace has no business repositories. Keep Prompt and configuration drafts, research notes, and configuration under the task root or `context/`.');
    expect(workingRules).toContain('Do not run install, build, test, lint, commit, or push commands against imagined repositories');
    expect(workingRules).toContain('- If code changes become necessary, add the first repository with `betty add-repo task-noagents01 --repo <name>` (or a business selection)');
    expect(workingRules).not.toContain('source of truth for repo paths');
    expect(workingRules.split('\n').at(-1)).toBe(INFRASTRUCTURE_RULE);
    expect(agents).toBe(taskSurfaceContents(taskRoot, manifest)['AGENTS.md']);
  });

  it('renders the repository-free current-task constraint and cursor rule, and a workspace with only the context folder', async () => {
    const { read } = await renderNoRepos('nocurrent01');
    const currentTask = await read('context/current-task.md');
    expect(section(currentTask, '## Constraints')).toBe(
      '- Work only inside this task workspace; it has no business repositories. Keep Prompt/configuration drafts, research notes, and configuration under the task root or `context/`; do not run repository commands against imagined repositories.'
    );

    const mdc = await read('.cursor/rules/task-context.mdc');
    expect(mdc).toBe(
      '---\nalwaysApply: true\n---\n\nRead `AGENTS.md` and `context/current-task.md` before acting in this task. This task has no business repositories; keep Prompt/configuration drafts, research notes, and configuration under the task root or `context/`. Do not treat infrastructure, cache, archive, or quarantine paths as business code.\n'
    );

    const workspace = JSON.parse(await read('slug-nocurrent01.code-workspace'));
    expect(workspace.folders).toEqual([{ name: 'task-context', path: '.' }]);
    expect(await read('CLAUDE.md')).toBe('@AGENTS.md\n');
  });

  describe('distribution wording', () => {
    afterEach(() => resetDistribution());
    const wording = (text: unknown) => setDistribution({
      plugins: [{ apiVersion: 1, name: 'wording', version: '1.0.0', profile: { identity: { name: 'acme', displayName: 'Acme', packageName: 'acme', legacyNames: [] }, text } } as never]
    });
    const sourceManifest = () => {
      const manifest = manifestFor('worded01');
      manifest.repos['repo-a'].runtime = { checkout: { type: 'full' }, materialization: { type: 'dangerously-cursor-source', cursor_only: true, source_path: '/tmp/repo-a' } };
      return manifest;
    };

    it('words the repository-free surfaces from the profile: one, two or three kinds of work', async () => {
      for (const [artifacts, work, and, slash] of [
        [['Notes'], 'Notes and other non-code work', 'Notes', 'Notes'],
        [['Alpha', 'Beta'], 'Alpha, Beta, and other non-code work', 'Alpha and Beta', 'Alpha/Beta'],
        [['A', 'B', 'C'], 'A, B, C, and other non-code work', 'A, B and C', 'A/B/C']
      ] as const) {
        wording({ nonCodeArtifacts: [...artifacts] });
        const taskRoot = path.join(await makeTempDir('betty-templates-'), 'task-worded01');
        await renderTaskFiles(taskRoot, noRepoManifest('worded01'), {});
        const files = {
          'AGENTS.md': await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8'),
          'context/current-task.md': await fs.readFile(path.join(taskRoot, 'context/current-task.md'), 'utf8'),
          '.cursor/rules/task-context.mdc': await fs.readFile(path.join(taskRoot, '.cursor/rules/task-context.mdc'), 'utf8')
        };
        expect(files['AGENTS.md']).toContain(`This is a repository-free workspace for ${work}.`);
        expect(files['AGENTS.md']).toContain(`Keep ${and} drafts, research notes,`);
        expect(files['context/current-task.md']).toContain(`Keep ${slash} drafts, research notes,`);
        expect(files['.cursor/rules/task-context.mdc']).toContain(`keep ${slash} drafts, research notes,`);
      }
    });

    it('words the Cursor-only notice from the profile, and keeps the core default without one', () => {
      wording({ cursorOnlyNotice: 'Cursor only here.' });
      const worded = taskSurfaceContents('/tmp/task-worded01', sourceManifest());
      expect(worded['AGENTS.md']).toContain('\nCursor only here.\n');
      expect(worded['.cursor/rules/task-context.mdc']).toContain('\n\nCursor only here.\n');
      wording(undefined);
      const standard = taskSurfaceContents('/tmp/task-worded01', sourceManifest());
      expect(standard['AGENTS.md']).toContain('\nThis workspace supports Cursor only.\n');
      expect(standard['.cursor/rules/task-context.mdc']).toContain('\n\nThis workspace supports Cursor only.\n');
      expect(taskSurfaceContents('/tmp/task-worded01', noRepoManifest('worded01'))['AGENTS.md']).toContain('workspace for Prompt, configuration, and other non-code work.');
    });
  });

  it('uses a seeded constraint verbatim instead of the repository-free default', async () => {
    const { read } = await renderNoRepos('nocurrent02', { constraints: ['A bespoke constraint.'] });
    expect(section(await read('context/current-task.md'), '## Constraints')).toBe('- A bespoke constraint.');
  });

  it('does not use repository-free wording for a manifest with repositories', async () => {
    const { taskRoot, manifest, read } = await render('agents-norepo-guard');
    const agents = await read('AGENTS.md');
    expect(agents).not.toContain('repository-free workspace');
    expect(agents).not.toContain('imagined repositories');
    expect(agents).toContain('If a missing fact can be discovered from the repos, explore first.');
    const mdc = await read('.cursor/rules/task-context.mdc');
    expect(mdc).toContain('Business repositories are listed in Active Repositories.');
    expect(section(await read('context/current-task.md'), '## Constraints')).toBe(
      '- Work only inside this task workspace; business repositories are listed in `AGENTS.md`.'
    );
    const workspace = JSON.parse(await read('slug-agents-norepo-guard.code-workspace'));
    expect(workspace.folders).toEqual([
      { name: 'task-context', path: '.' },
      { name: 'repo-a', path: 'repos/repo-a' }
    ]);
    expect(taskSurfaceContents(taskRoot, manifest)['AGENTS.md']).toBe(agents);
  });
});

describe('rendered child task surfaces', () => {
  const BASE_SHA = 'a'.repeat(40);

  function childManifest(id: string): Manifest {
    const manifest = manifestFor(id);
    const repo = manifest.repos['repo-a']!;
    manifest.task.parent_id = 'parent01';
    manifest.repos['repo-a'] = { ...repo, base_ref: 'feature/parent', base_ref_resolved_sha: BASE_SHA };
    manifest.repos['repo-b'] = { ...structuredClone(repo), path: 'repos/repo-b', task_branch: `task/slug-${id}/repo-b/${id}` };
    return manifest;
  }

  it('adds a Parent Task section after Task Identity and a Base Commit line to every repository', async () => {
    const taskRoot = path.join(await makeTempDir('betty-templates-'), 'task-slug-child01-child01');
    const manifest = childManifest('child01');
    await renderTaskFiles(taskRoot, manifest, {});
    const agents = await fs.readFile(path.join(taskRoot, 'AGENTS.md'), 'utf8');

    expect(agents.match(/^## .+$/gm)).toEqual([
      '## Task Identity',
      '## Parent Task',
      '## Startup Protocol',
      '## Active Repositories',
      '## Working Rules',
      '## Record Keeping',
      '## Tooling'
    ]);
    expect(section(agents, '## Task Identity').endsWith('- Current Context: context/current-task.md')).toBe(true);
    expect(section(agents, '## Parent Task')).toBe(
      [
        '- Parent Task ID: parent01',
        "- This is a child task. Each repository's task branch starts at the parent checkout commit listed as Base Commit under Active Repositories; Base Ref names the parent branch it came from, or repeats that commit when the parent checkout was detached. Later parent changes never reach this task.",
        "- Materials copied from the parent are under `context/inherited/`, and `context/inherited/files.json` records what was copied and when. They are snapshots that never sync with the parent; record new conclusions and proposed design changes in this task's `context/notes/`.",
        '- Do not edit the parent task or other child tasks. Inspect the parent read-only with `betty status parent01 --json`.',
        "- Write the delivery summary in `context/result.md`: the problem and fix, each repository's base and fix commit or MR with the integration order, the validation and its evidence, and remaining risks. Keep the evidence in `context/evidence/`, as Record Keeping says, and link it relative to result.md.",
        "- Hand the summary back together with the files it links to: `betty child return task-slug-child01-child01 --path result.md --path evidence --json`. Paths are relative to `context/`. Add a `--path` for every other linked file, such as `--path notes/<topic>.md`. Leave out `--path evidence` when there is no `context/evidence/`: one missing path fails the whole command and nothing is copied. Add `--replace` when you hand the same files back again. The files land in the parent's `context/child-results/task-slug-child01-child01/`. Code reaches the parent only through review and an explicit merge or cherry-pick into the parent branch.",
        '- End this task before its parent: `betty end` refuses a parent that still has active child tasks.'
      ].join('\n')
    );
    expect(agents).toContain(`  - Base Ref: feature/parent\n  - Base Commit: ${BASE_SHA}\n  - Task Branch: task/slug-child01/repo-a/child01\n`);
    expect(agents).toContain('  - Base Ref: main\n  - Base Commit: None\n  - Task Branch: task/slug-child01/repo-b/child01\n');
    expect(agents.match(/Base Commit:/g)).toHaveLength(2);
    expect(agents).toBe(taskSurfaceContents(taskRoot, manifest)['AGENTS.md']);
  });

  it('renders neither the section nor Base Commit lines for a task without a parent', async () => {
    const { read } = await render('child02');
    const agents = await read('AGENTS.md');
    expect(agents).not.toContain('## Parent Task');
    expect(agents).not.toContain('Base Commit');
    expect(agents).not.toContain('child return');
    expect(agents).toContain('  - Base Ref: main\n  - Task Branch: task/slug-child02/repo-a/child02\n');
  });

  it('writes the given recovery line into the failure note instead of the start one', async () => {
    const { taskRoot, currentTaskPath } = await render('child03');
    const original = await fs.readFile(currentTaskPath, 'utf8');
    await expect(recordStartFailure(taskRoot, { code: 'VALIDATION_ERROR', message: 'doctor failed' }, '- A custom recovery line.')).resolves.toBe(true);
    const noted = await fs.readFile(currentTaskPath, 'utf8');
    expect(noted).toMatch(
      /## Current State\n\n<!-- betty:start-failure -->\n- Workspace creation failed at \S+: VALIDATION_ERROR — doctor failed\n- A custom recovery line\.\n<!-- \/betty:start-failure -->\n\n/
    );
    expect(noted).not.toContain('Re-run `betty start`');
    await expect(clearStartFailure(taskRoot)).resolves.toBe(true);
    await expect(fs.readFile(currentTaskPath, 'utf8')).resolves.toBe(original);
  });
});

describe('start failure note', () => {
  const NOTE =
    /^([\s\S]*## Current State\n\n)<!-- betty:start-failure -->\n- Workspace creation failed at (\S+): (\S+) — (.*)\n- Repos may be missing\. Re-run `betty start` with the same slug and repos to resume; this note is removed when start succeeds\.\n<!-- \/betty:start-failure -->\n\n([\s\S]*)$/;

  it('inserts one note right after Current State, replaces an older note, and clearing restores the file', async () => {
    const { taskRoot, currentTaskPath } = await render('note01', { goal: 'Keep this goal' });
    const original = await fs.readFile(currentTaskPath, 'utf8');
    const [head, tail] = original.split('## Current State\n\n');

    const before = Date.now();
    await expect(recordStartFailure(taskRoot, { code: 'GIT_CACHE_ERROR', message: 'fetch failed' })).resolves.toBe(true);
    const first = (await fs.readFile(currentTaskPath, 'utf8')).match(NOTE);
    expect(first).not.toBeNull();
    const [, prefix, failedAt, code, message, rest] = first as RegExpMatchArray;
    expect({ prefix, code, message, rest }).toEqual({
      prefix: `${head}## Current State\n\n`,
      code: 'GIT_CACHE_ERROR',
      message: 'fetch failed',
      rest: tail
    });
    expect(new Date(failedAt).toISOString()).toBe(failedAt);
    expect(Date.parse(failedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(failedAt)).toBeLessThanOrEqual(Date.now());

    await expect(recordStartFailure(taskRoot, { code: 'VALIDATION_ERROR', message: 'second failure' })).resolves.toBe(true);
    const second = await fs.readFile(currentTaskPath, 'utf8');
    expect(second.split('<!-- betty:start-failure -->')).toHaveLength(2);
    expect(second.match(NOTE)?.slice(3, 5)).toEqual(['VALIDATION_ERROR', 'second failure']);
    expect(second).not.toContain('fetch failed');

    await expect(clearStartFailure(taskRoot)).resolves.toBe(true);
    await expect(fs.readFile(currentTaskPath, 'utf8')).resolves.toBe(original);
    await expect(clearStartFailure(taskRoot)).resolves.toBe(false);
    await expect(fs.readFile(currentTaskPath, 'utf8')).resolves.toBe(original);
  });

  it('removes every marked block when clearing and keeps the text the user wrote around them', async () => {
    const { taskRoot, currentTaskPath } = await render('note02');
    await fs.writeFile(
      currentTaskPath,
      [
        '# Current Task',
        '',
        '## Current State',
        '',
        '<!-- betty:start-failure -->',
        '- Workspace creation failed at 2026-05-25T00:00:00.000Z: GIT_CACHE_ERROR — old',
        '<!-- /betty:start-failure -->',
        '',
        'Owner: me',
        '',
        '## Notes',
        '',
        '<!-- betty:start-failure -->',
        '- copied by hand',
        '<!-- /betty:start-failure -->',
        'kept line',
        ''
      ].join('\n')
    );
    await expect(clearStartFailure(taskRoot)).resolves.toBe(true);
    await expect(fs.readFile(currentTaskPath, 'utf8')).resolves.toBe('# Current Task\n\n## Current State\n\nOwner: me\n\n## Notes\n\nkept line\n');
  });

  it('never throws and reports false when current-task.md is missing, has no Current State section, or cannot be written', async () => {
    const missingRoot = await makeTempDir('betty-templates-missing-');
    await expect(recordStartFailure(missingRoot, { code: 'UNEXPECTED_ERROR', message: 'x' })).resolves.toBe(false);
    await expect(clearStartFailure(missingRoot)).resolves.toBe(false);
    await expect(fs.readdir(missingRoot)).resolves.toEqual([]);

    const { taskRoot, currentTaskPath } = await render('note03');
    for (const content of ['# Old Task Context\n\n## Progress Notes\n\n- note\n', '# Current Task\n\n## Current State\nno blank line\n']) {
      await fs.writeFile(currentTaskPath, content);
      await expect(recordStartFailure(taskRoot, { code: 'UNEXPECTED_ERROR', message: 'x' })).resolves.toBe(false);
      await expect(fs.readFile(currentTaskPath, 'utf8')).resolves.toBe(content);
    }

    const rendered = await render('note04');
    const writable = await fs.readFile(rendered.currentTaskPath, 'utf8');
    await fs.chmod(rendered.currentTaskPath, 0o444);
    try {
      await expect(recordStartFailure(rendered.taskRoot, { code: 'UNEXPECTED_ERROR', message: 'x' })).resolves.toBe(false);
      await expect(fs.readFile(rendered.currentTaskPath, 'utf8')).resolves.toBe(writable);
    } finally {
      await fs.chmod(rendered.currentTaskPath, 0o644);
    }
    await recordStartFailure(rendered.taskRoot, { code: 'UNEXPECTED_ERROR', message: 'x' });
    const noted = await fs.readFile(rendered.currentTaskPath, 'utf8');
    await fs.chmod(rendered.currentTaskPath, 0o444);
    try {
      await expect(clearStartFailure(rendered.taskRoot)).resolves.toBe(false);
      await expect(fs.readFile(rendered.currentTaskPath, 'utf8')).resolves.toBe(noted);
    } finally {
      await fs.chmod(rendered.currentTaskPath, 0o644);
    }
  });
});

describe('replaceTaskFile', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const leftovers = async (taskRoot: string) =>
    [...(await fs.readdir(taskRoot)), ...(await fs.readdir(path.join(taskRoot, 'context')))].filter((name) => name.includes('.tmp-'));

  it('keeps the old file when the write fails, and leaves no temporary file behind', async () => {
    const { taskRoot, currentTaskPath } = await render('replace-write');
    const before = await fs.readFile(currentTaskPath, 'utf8');
    vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (file) => {
      await fs.appendFile(file as string, 'partial');
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });
    await expect(replaceTaskFile(taskRoot, currentTaskPath, 'new content')).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(await fs.readFile(currentTaskPath, 'utf8')).toBe(before);
    expect(await leftovers(taskRoot)).toEqual([]);
  });

  it('keeps the old file when the rename fails', async () => {
    const { taskRoot, read } = await render('replace-rename');
    const before = await read('AGENTS.md');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('rename failed'));
    await expect(replaceTaskFile(taskRoot, path.join(taskRoot, 'AGENTS.md'), 'new content')).rejects.toThrow('rename failed');
    expect(await read('AGENTS.md')).toBe(before);
    expect(await leftovers(taskRoot)).toEqual([]);
  });

  it('surfaces the rename failure even when cleaning up its own staged copy also fails', async () => {
    const { taskRoot, read } = await render('replace-rename-cleanup');
    const before = await read('AGENTS.md');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('rename failed'));
    vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('rm failed'));
    await expect(replaceTaskFile(taskRoot, path.join(taskRoot, 'AGENTS.md'), 'new content')).rejects.toThrow('rename failed');
    expect(await read('AGENTS.md')).toBe(before);
  });

  it('keeps the mode of the file it replaces and creates a missing one', async () => {
    const { taskRoot, currentTaskPath } = await render('replace-mode');
    await fs.chmod(currentTaskPath, 0o600);
    await replaceTaskFile(taskRoot, currentTaskPath, 'changed');
    expect(await fs.readFile(currentTaskPath, 'utf8')).toBe('changed');
    expect((await fs.stat(currentTaskPath)).mode & 0o777).toBe(0o600);
    const created = path.join(taskRoot, 'NEW.md');
    await replaceTaskFile(taskRoot, created, 'fresh');
    expect(await fs.readFile(created, 'utf8')).toBe('fresh');
    expect(await leftovers(taskRoot)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)('refuses a read-only file and leaves it and the directory clean', async () => {
    const { taskRoot, currentTaskPath } = await render('replace-readonly');
    const before = await fs.readFile(currentTaskPath, 'utf8');
    await fs.chmod(currentTaskPath, 0o444);
    await expect(replaceTaskFile(taskRoot, currentTaskPath, 'new content')).rejects.toMatchObject({ code: 'EACCES' });
    expect(await fs.readFile(currentTaskPath, 'utf8')).toBe(before);
    expect(await leftovers(taskRoot)).toEqual([]);
  });

  it('writes through a dangling symlink as before, which creates the file it names', async () => {
    const { taskRoot } = await render('replace-dangling');
    const link = path.join(taskRoot, 'DANGLING.md');
    const named = path.join(taskRoot, 'nowhere.md');
    await fs.symlink(named, link);
    await replaceTaskFile(taskRoot, link, 'content');
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(named, 'utf8')).toBe('content');
    expect(await leftovers(taskRoot)).toEqual([]);
  });

  it('writes a file with another hard link in place, so both names see the change', async () => {
    const { taskRoot, currentTaskPath } = await render('replace-hardlink');
    const other = path.join(await makeTempDir('betty-templates-hard-'), 'notes.md');
    await fs.link(currentTaskPath, other);
    await replaceTaskFile(taskRoot, currentTaskPath, 'both names');
    expect(await fs.readFile(other, 'utf8')).toBe('both names');
    expect((await fs.stat(currentTaskPath)).nlink).toBe(2);
    expect(await leftovers(taskRoot)).toEqual([]);
  });

  it('stages the copy under context/ when the task root is reached through a symlinked directory', async () => {
    const { taskRoot, read } = await render('replace-linked-root');
    const linkedRoot = path.join(await makeTempDir('betty-templates-linked-'), 'task');
    await fs.symlink(taskRoot, linkedRoot);
    const realRename = fs.rename.bind(fs);
    const staged: string[] = [];
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      staged.push(String(from));
      return realRename(from, to);
    });
    await replaceTaskFile(linkedRoot, path.join(linkedRoot, 'AGENTS.md'), 'through the linked root');
    // A crash between the write and the rename leaves the copy where it was staged: never at the task root.
    expect(staged.map((file) => path.dirname(file))).toEqual([path.join(linkedRoot, 'context')]);
    expect((await fs.lstat(path.join(taskRoot, 'AGENTS.md'))).isFile()).toBe(true);
    expect(await read('AGENTS.md')).toBe('through the linked root');
    expect(await leftovers(taskRoot)).toEqual([]);
  });

  it('writes in place when the rename crosses file systems', async () => {
    const { taskRoot, read } = await render('replace-exdev');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' }));
    await replaceTaskFile(taskRoot, path.join(taskRoot, 'AGENTS.md'), 'across file systems');
    expect(await read('AGENTS.md')).toBe('across file systems');
    expect(await leftovers(taskRoot)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)('writes in place through a symlink whose target directory cannot be written', async () => {
    const { taskRoot, currentTaskPath } = await render('replace-locked-dir');
    const directory = await makeTempDir('betty-templates-locked-');
    const elsewhere = path.join(directory, 'notes.md');
    await fs.writeFile(elsewhere, 'linked');
    await fs.rm(currentTaskPath);
    await fs.symlink(elsewhere, currentTaskPath);
    await fs.chmod(directory, 0o555);
    try {
      await replaceTaskFile(taskRoot, currentTaskPath, 'in place');
    } finally {
      await fs.chmod(directory, 0o755);
    }
    expect(await fs.readFile(elsewhere, 'utf8')).toBe('in place');
    expect((await fs.lstat(currentTaskPath)).isSymbolicLink()).toBe(true);
    expect(await fs.readdir(directory)).toEqual(['notes.md']);
    expect(await leftovers(taskRoot)).toEqual([]);
  });

  it('replaces the target of a symlink and keeps the link', async () => {
    const { taskRoot, currentTaskPath } = await render('replace-link');
    const elsewhere = path.join(await makeTempDir('betty-templates-link-'), 'notes.md');
    await fs.writeFile(elsewhere, 'linked');
    await fs.rm(currentTaskPath);
    await fs.symlink(elsewhere, currentTaskPath);
    await replaceTaskFile(taskRoot, currentTaskPath, 'through the link');
    expect((await fs.lstat(currentTaskPath)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(elsewhere, 'utf8')).toBe('through the link');
    expect(await leftovers(taskRoot)).toEqual([]);
  });

  it('keeps current-task.md whole when syncing the constraint, recording or clearing a start failure fails', async () => {
    const { taskRoot, currentTaskPath, manifest } = await render('replace-callers');
    const before = await fs.readFile(currentTaskPath, 'utf8');
    vi.spyOn(fs, 'rename').mockRejectedValue(new Error('rename failed'));
    await expect(recordStartFailure(taskRoot, { code: 'UNEXPECTED_ERROR', message: 'x' })).resolves.toBe(false);
    await expect(clearStartFailure(taskRoot)).resolves.toBe(false);
    await expect(renderTaskFiles(taskRoot, { ...manifest, repos: {} }, {})).rejects.toThrow('rename failed');
    expect(await fs.readFile(currentTaskPath, 'utf8')).toBe(before);
    expect(await leftovers(taskRoot)).toEqual([]);
  });
});
