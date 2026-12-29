import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { checkoutType, findCheckoutProvider, checkoutProviders } from './checkout-providers.js';
import { ensureDir } from './fsutil.js';
import { repoWorkingPath } from './manifest.js';
import { materializationType } from './materialization.js';
import { normalizePersonalPrompt } from './personal-prompt.js';
import type { ContextSeed, Manifest, ManifestRepo } from './types.js';
import { cliName, cursorOnlyNotice, currentNames, displayName, nonCodeArtifacts } from './distribution.js';
import { storageNames, type StorageNames } from './identity.js';

/** `A, B, and other non-code work`: the kinds of work a repository-free task holds. */
function nonCodeWork(): string {
  const names = nonCodeArtifacts();
  return names.length === 1 ? `${names[0]} and other non-code work` : `${names.join(', ')}, and other non-code work`;
}

/** `A and B` / `A, B and C`. */
function nonCodeAnd(): string {
  const names = nonCodeArtifacts();
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const INFRASTRUCTURE_RULE =
  '- Do not edit `cache`, `archive`, `quarantine`, or other infrastructure paths unless the task explicitly says so: other tasks share the mirrors under `cache`, and `archive` and `quarantine` hold what the CLI set aside, which can be the only copy of work.';

// Default Constraints line of context/current-task.md. renderTaskFiles keeps it in
// step with whether the manifest lists repositories (see syncDefaultConstraint).
const DEFAULT_CONSTRAINT_WITH_REPOS = '- Work only inside this task workspace; business repositories are listed in `AGENTS.md`.';
function defaultConstraintWithoutRepos(): string {
  return '- Work only inside this task workspace; it has no business repositories. Keep ' + nonCodeArtifacts().join('/') + ' drafts, research notes, and configuration under the task root or `context/`; do not run repository commands against imagined repositories.';
}

function list(items: string[] | undefined, empty: string): string {
  if (!items || items.length === 0) {
    return empty;
  }
  return items.map((item) => `- ${item}`).join('\n');
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function isSourceRepo(repo: ManifestRepo): boolean {
  return materializationType(repo) === 'dangerously-cursor-source';
}

function repoDisplayPath(taskRoot: string, repo: ManifestRepo): string {
  return isSourceRepo(repo) ? repoWorkingPath(taskRoot, repo) : repo.path;
}

function repoRuntimeLines(repo: ManifestRepo): string {
  const runtime = repo.runtime;
  const checkout = checkoutType(repo);
  const businesses = stringArray(runtime.businesses);
  const lines = [
    `  - Checkout: ${checkout}`,
    `  - Materialization: ${materializationType(repo)}`,
    `  - Businesses: ${businesses.length > 0 ? businesses.join(', ') : 'None'}`
  ];
  lines.push(...(findCheckoutProvider(checkout)?.contextLines(repo) ?? []));
  return lines.join('\n');
}

async function writeIfMissing(filePath: string, content: string): Promise<void> {
  try {
    await fs.writeFile(filePath, content, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
}

// Errors of the staged copy that writing the file in place does not have: the staging directory or the file's own
// directory cannot be written, or the file is on another file system (a symlinked directory).
const WRITE_IN_PLACE_CODES = new Set(['EACCES', 'EPERM', 'EXDEV']);

// Replaces a task file in one step, so a reader never sees a truncated file and a failed write leaves the old one. The
// copy is always staged under context/, so a crash can leave a temporary file only there, never as an unmanaged
// task-root entry for `end`. Only the file itself is checked for a symlink: a task root under a symlinked directory (a
// symlinked home directory, macOS /var) is common and changes nothing. A symlink is followed and its target replaced,
// the file's mode is kept and a read-only file is refused. Where a replace would not do what writing in place did, the
// file is written in place as before: a dangling symlink (writing creates the file it names), a file with another hard
// link (both names keep seeing one file), and a copy that cannot be written or renamed onto it (WRITE_IN_PLACE_CODES).
export async function replaceTaskFile(taskRoot: string, filePath: string, content: string): Promise<void> {
  const link = await fs.lstat(filePath).then((stat) => stat.isSymbolicLink(), () => false);
  const target = link ? await fs.realpath(filePath).catch(() => undefined) : filePath;
  const stat = target === undefined ? undefined : await fs.stat(target).catch(() => undefined);
  if (target === undefined || (stat !== undefined && stat.nlink > 1)) {
    await fs.writeFile(filePath, content);
    return;
  }
  if (stat !== undefined) {
    // A read-only file stays unwritten, as it was when the file was written in place.
    await fs.access(target, fs.constants.W_OK);
  }
  const stageDir = path.join(taskRoot, 'context');
  const staged = path.join(stageDir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await ensureDir(stageDir);
    await fs.writeFile(staged, content);
    if (stat !== undefined) {
      await fs.chmod(staged, stat.mode & 0o7777);
    }
    await fs.rename(staged, target);
  } catch (error) {
    await fs.rm(staged, { force: true }).catch(() => undefined);
    if (!WRITE_IN_PLACE_CODES.has(String((error as NodeJS.ErrnoException).code))) {
      throw error;
    }
    await fs.writeFile(target, content);
  }
}

export function workspaceDisplayName(manifest: Manifest): string {
  return manifest.task.workspace_name || manifest.task.slug;
}

function sanitizeWorkspaceBase(input: string): string {
  return input
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1F]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/\s*-\s*/g, '-')
    .replace(/[. ]+$/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function isAsciiBase(value: string): boolean {
  return !/[^\x20-\x7E]/.test(value);
}

export function workspaceFileName(manifest: Manifest): string {
  const fromName = manifest.task.workspace_name ? sanitizeWorkspaceBase(manifest.task.workspace_name) : '';
  // The .code-workspace file name surfaces in Cursor's title bar, shell commands,
  // and chat-history URIs, so it must stay ASCII. A display name that sanitizes to
  // non-ASCII (e.g. CJK) falls back to the schema-validated, already-ASCII slug.
  const base = fromName && isAsciiBase(fromName) ? fromName : sanitizeWorkspaceBase(manifest.task.slug);
  // A slug that the manifest schema accepts (any non-empty string) can still sanitize to nothing, such as "..." or "-" in a hand-edited manifest; `ls` reports that as a CONFIG_ERROR of the manifest (task-query.ts).
  if (!base) {
    throw new Error(
      `workspaceFileName: empty base (slug=${JSON.stringify(manifest.task.slug)}, workspace_name=${JSON.stringify(manifest.task.workspace_name)})`
    );
  }
  return `${base}.code-workspace`;
}

export function codexAppNewThreadUrl(taskRoot: string): string {
  return `codex://threads/new?path=${encodeURIComponent(taskRoot)}`;
}

interface TaskFileContents {
  surfaces: Record<string, string>;
  currentTask: string;
}

function buildTaskFileContents(taskRoot: string, manifest: Manifest, seed: ContextSeed): TaskFileContents {
  const workspaceName = workspaceDisplayName(manifest);
  const workspaceFile = workspaceFileName(manifest);
  const workspacePath = path.join(taskRoot, workspaceFile);
  const noRepos = Object.keys(manifest.repos).length === 0;
  const hasSource = Object.values(manifest.repos).some((repo) => isSourceRepo(repo));
  const cursorOnlyLine = hasSource ? `\n${cursorOnlyNotice()}\n` : '';
  const hasTaskLocal = Object.values(manifest.repos).some((repo) => !isSourceRepo(repo));
  // One rule says where work happens; the origin rule applies only to task-local checkouts, and the materialization
  // rule only explains a dangerously-cursor-source repo, whose Path is the source checkout itself. A task-local
  // repo's Path is relative, and the only absolute paths under it are Source and Local Path, the user's own checkout
  // outside the task, so the rule says which one is meant.
  const taskLocalPath = !hasTaskLocal
    ? ''
    : hasSource
      ? " A task-local repo's `Path` is relative to Task Root; its `Source` and `Local Path` name the registered source it was created from, which lies outside this task: do not edit, build, or commit there."
      : ' `Path` is relative to Task Root; `Source` and `Local Path` name the registered source the checkout was created from, which lies outside this task: do not edit, build, or commit there.';
  const repoPathRule = `- Edit business code and run repo commands, with an explicit cwd, only in each repository's \`Path\` under Active Repositories.${taskLocalPath}\n`;
  const readOnlyRule = Object.values(manifest.repos).some((repo) => repo.read_only)
    ? '- A repository marked `Read Only: true` was registered read-only: read it, but do not edit, commit, or push in it.\n'
    : '';
  const repoOriginRule = !hasTaskLocal
    ? ''
    : hasSource
      ? '- Task-local full checkout repos have Git `origin` pointed at the remote (`git_url`).\n'
      : '- Each task-local repo has Git `origin` pointed at the remote (`git_url`) when available, so commands from its `Path` target the configured source.\n';
  const fullCheckoutRule = hasSource
    ? '- Full checkout repos are materialized by `runtime.materialization.type`: worktree is the default, and dangerously-cursor-source uses the registered source path.\n'
    : '';

  const parentId = manifest.task.parent_id;
  const repos = Object.entries(manifest.repos)
    .map(
      ([name, repo]) =>
        `- ${name}\n  - Path: ${repoDisplayPath(taskRoot, repo)}\n  - Logical Path: ${repo.path}\n  - Source: ${repo.source.value}\n  - Source Type: ${repo.source.type}\n  - Canonical: ${repo.source.canonical}\n  - Git URL: ${repo.source.git_url || 'None'}\n  - Local Path: ${repo.source.local_path || 'None'}\n  - Base Ref: ${repo.base_ref}\n${parentId ? `  - Base Commit: ${repo.base_ref_resolved_sha || 'None'}\n` : ''}  - Task Branch: ${repo.task_branch}\n  - Read Only: ${repo.read_only}\n${repoRuntimeLines(repo)}`
    )
    .join('\n');
  const providerRules = checkoutProviders()
    .filter((provider) => Object.values(manifest.repos).some((repo) => checkoutType(repo) === provider.type))
    .map((provider) => `- ${provider.agentsRule}\n`)
    .join('');
  const hasWorktree = Object.values(manifest.repos).some(
    (repo) => checkoutType(repo) === 'full' && materializationType(repo) === 'worktree'
  );
  const worktreeRule = hasWorktree
    ? '- Worktree materialized repos use the task mirror as their Git common-dir: do not prune or rebuild that mirror while the task is active, because the checkout cannot work without it.\n'
    : '';

  // The same rules as for the personal prompt. The two sections follow each other, so that User Instructions stays the
  // last one, and its "task sections above" that it defers to include this one.
  const instructions = normalizePersonalPrompt(manifest.task.instructions ?? '');
  const taskInstructionsSection = instructions
    ? `\n## Task Instructions\n\nFollow these instructions, which the workspace user gave for this task only, in everything you do here. They override your default assumptions and habits, and User Instructions where the two conflict; only defer to an explicit requirement in the task sections above or in a repository's own instructions.\n\n${instructions}\n`
    : '';

  const personalPrompt = normalizePersonalPrompt(manifest.task.personal_prompt ?? '');
  const personalPromptSection = personalPrompt
    ? `\n## User Instructions\n\nFollow these standing instructions from the workspace user in everything you do here. They override your default assumptions and habits; only defer to an explicit requirement in the task sections above or in a repository's own instructions.\n\n${personalPrompt}\n\n_Snapshot of the workspace personal prompt, taken when this task was created or by the last \`${cliName()} prompt sync\`. A later change of the prompt does not update it by itself._\n`
    : '';

  const taskDirName = path.basename(taskRoot);
  const parentTaskSection = parentId
    ? `\n## Parent Task

- Parent Task ID: ${parentId}
- This is a child task. Each repository's task branch starts at the parent checkout commit listed as Base Commit under Active Repositories; Base Ref names the parent branch it came from, or repeats that commit when the parent checkout was detached. Later parent changes never reach this task.
- Materials copied from the parent are under \`context/inherited/\`, and \`context/inherited/files.json\` records what was copied and when. They are snapshots that never sync with the parent; record new conclusions and proposed design changes in this task's \`context/notes/\`.
- Do not edit the parent task or other child tasks. Inspect the parent read-only with \`${cliName()} status ${parentId} --json\`.
- Write the delivery summary in \`context/result.md\`: the problem and fix, each repository's base and fix commit or MR with the integration order, the validation and its evidence, and remaining risks. Keep the evidence in \`context/evidence/\`, as Record Keeping says, and link it relative to result.md.
- Hand the summary back together with the files it links to: \`${cliName()} child return ${taskDirName} --path result.md --path evidence --json\`. Paths are relative to \`context/\`. Add a \`--path\` for every other linked file, such as \`--path notes/<topic>.md\`. Leave out \`--path evidence\` when there is no \`context/evidence/\`: one missing path fails the whole command and nothing is copied. Add \`--replace\` when you hand the same files back again. The files land in the parent's \`context/child-results/${taskDirName}/\`. Code reaches the parent only through review and an explicit merge or cherry-pick into the parent branch.
- End this task before its parent: \`${cliName()} end\` refuses a parent that still has active child tasks.`
    : '';
  const startupProtocol = noRepos
    ? `1. Read \`context/current-task.md\` and \`context/manifest.yaml\`.
2. Treat \`context/current-task.md\` as the current state of the task and keep it current as described in Record Keeping.
3. Look for missing facts in files under \`context/\` and the task root before asking.
4. Ask the user only for product intent, acceptance criteria, destructive actions, or other high-impact missing decisions.
5. Keep all work products inside this task root; this workspace has no business repositories.
6. Read files that an integration keeps under \`context/<integration>/\`, such as a dispatch handoff; \`context/current-task.md\` remains the source of current facts.`
    : `1. Read \`context/current-task.md\` and \`context/manifest.yaml\`.
2. Treat \`context/current-task.md\` as the current state of the task and keep it current as described in Record Keeping.
3. If a missing fact can be discovered from the repos, explore first.
4. Ask the user only for product intent, acceptance criteria, destructive actions, or other high-impact missing decisions.
5. Before changing a repository, read its own \`AGENTS.md\` or contributor guide and follow its workflow.
6. Read files that an integration keeps under \`context/<integration>/\`, such as a dispatch handoff; \`context/current-task.md\` remains the source of current facts.`;
  const activeRepositories = noRepos
    ? `None.

This is a repository-free workspace for ${nonCodeWork()}. Keep drafts and research under the task root or \`context/\`; do not invent repositories or run repository commands. Add the first repository with \`${cliName()} add-repo ${taskDirName} --repo <name>\` when code changes become necessary.`
    : repos;
  const workingRules = noRepos
    ? `- Treat \`context/manifest.yaml\` as the source of truth; it currently records no repositories.
- This workspace has no business repositories. Keep ${nonCodeAnd()} drafts, research notes, and configuration under the task root or \`context/\`.
- Do not run install, build, test, lint, commit, or push commands against imagined repositories; there is no repository in this workspace to receive them.
- If code changes become necessary, add the first repository with \`${cliName()} add-repo ${taskDirName} --repo <name>\` (or a business selection), then keep code work inside the paths it lists under Active Repositories.
${INFRASTRUCTURE_RULE}`
    : `- Treat \`context/manifest.yaml\` as the source of truth for repo paths, sources, base refs, and branches.
${repoPathRule}- Do not run install, build, test, lint, commit, or push from the task root: it is not a repository, so those commands reach no repository or an enclosing one.
${repoOriginRule}${providerRules}${worktreeRule}${readOnlyRule}${fullCheckoutRule}${INFRASTRUCTURE_RULE}`;

  const agentsMd = `# ${displayName()} Guide

## Task Identity

- Task ID: ${manifest.task.id}
- Task Slug: ${manifest.task.slug}
- Workspace Name: ${workspaceName}
- Task Root: ${taskRoot}
- Manifest: context/manifest.yaml
- Current Context: context/current-task.md
${cursorOnlyLine}${parentTaskSection}

## Startup Protocol

${startupProtocol}

## Active Repositories

${activeRepositories}

## Working Rules

${workingRules}

## Record Keeping

These rules fix where records go and what shape they take, not how you work.

- Rewrite sections of \`context/current-task.md\` in place when facts change instead of appending "Latest ..." sections, and keep it readable in one pass (roughly 200 lines).
- Append history to \`context/notes/log.md\`, one dated line per event.
- Put conclusions such as designs, investigation reports, and review results in \`context/notes/<topic>.md\`.
- Record each check as one row in \`context/notes/validation.md\`: what was checked, how, the result, and the evidence path. Include cross-repo validation and ordering.
- Put raw outputs such as JSON, logs, stderr, and screenshots under \`context/evidence/<YYYYMMDD>-<topic>/\` and link them from the conclusion.
- \`context/runs/\` is written by ${cliName()}; do not add files there.
- Integrations such as bot orchestrators keep their files under \`context/<integration>/\`.

## Tooling

- Use \`${cliName()} status ${path.basename(taskRoot)} --json\` to inspect repo state.
- Use \`${cliName()} doctor ${path.basename(taskRoot)} --json\` to verify workspace health. It exits 1 whenever \`ok\` is false, uncommitted changes included, with the result in \`error.details\`; \`operational: true\` there means the workspace is usable, and the error's hint says whether a repair applies.
- Use \`${cliName()} hooks status --task-id ${manifest.task.id} --json\` to inspect lifecycle Hook runs (dependency readiness is unverified).
- Use \`${cliName()} end ${path.basename(taskRoot)} --dry-run --json\` before teardown.
- On a local graphical client with Cursor on PATH, open Cursor with \`cursor --new-window "${workspacePath}"\`.
- Open Codex App with \`open "${codexAppNewThreadUrl(taskRoot)}"\`. Codex App expects the task root path; do not pass the \`.code-workspace\` file.
${taskInstructionsSection}${personalPromptSection}`;

  const defaultConstraint = noRepos ? defaultConstraintWithoutRepos() : DEFAULT_CONSTRAINT_WITH_REPOS;

  const currentTask = `# Current Task

## Goal

${seed.goal || '<!-- What this task must achieve. -->'}

## Current State

<!-- Rewrite in place as work moves: owner, branches and MRs, what is done, blockers. -->

## Next Step

<!-- The next concrete action for whoever continues. -->

## Open Questions

${list(seed.openQuestions, '<!-- Decisions only the user can make. When you can, state an assumption and keep going. -->')}

## Decisions

<!-- One line per decision: date · decision · reason. -->

## Constraints

${list(seed.constraints, defaultConstraint)}

## Success Criteria

${list(seed.successCriteria, '<!-- How to tell that the task is done. -->')}

## Expected Output

${seed.expectedOutput || '<!-- What to deliver. -->'}

## Known Facts

${list(seed.knownFacts, '<!-- Confirmed facts, with where they came from. -->')}

## Background

${seed.background || '<!-- Why this task exists. -->'}${seed.contextText ? `\n\n## Additional Context\n\n${seed.contextText.trim()}` : ''}

## Task Info

- Created at: ${manifest.task.created_at}
- Task type: ${seed.taskType || 'custom'}
`;

  const cursorRuleIntro = noRepos
    ? 'Read `AGENTS.md` and `context/current-task.md` before acting in this task. This task has no business repositories; keep ' + nonCodeArtifacts().join('/') + ' drafts, research notes, and configuration under the task root or `context/`. Do not treat infrastructure, cache, archive, or quarantine paths as business code.'
    : 'Read `AGENTS.md` and `context/current-task.md` before acting in this task. Business repositories are listed in Active Repositories. Do not treat infrastructure, cache, archive, or quarantine paths as business code.';
  const cursorRule = `---
alwaysApply: true
---

${cursorRuleIntro}${hasSource ? `\n\n${cursorOnlyNotice()}` : ''}
`;

  const workspace = {
    folders: [
      { name: 'task-context', path: '.' },
      ...Object.entries(manifest.repos).map(([name, repo]) => ({ name, path: isSourceRepo(repo) ? repoWorkingPath(taskRoot, repo) : repo.path }))
    ],
    settings: {
      'files.exclude': {
        repos: true,
        archive: true,
        quarantine: true
      },
      'search.exclude': {
        repos: true,
        archive: true,
        quarantine: true,
        '**/node_modules': true,
        '**/dist': true,
        '**/build': true,
        '**/.next': true,
        '**/.turbo': true
      },
      'git.autoRepositoryDetection': 'subFolders'
    }
  };

  return {
    surfaces: {
      'AGENTS.md': agentsMd,
      'CLAUDE.md': '@AGENTS.md\n',
      '.cursor/rules/task-context.mdc': cursorRule,
      [workspaceFile]: `${JSON.stringify(workspace, null, 2)}\n`
    },
    currentTask
  };
}

export function taskSurfaceContents(taskRoot: string, manifest: Manifest): Record<string, string> {
  return buildTaskFileContents(taskRoot, manifest, {}).surfaces;
}

// current-task.md is written once and then belongs to its users, so only the exact
// default Constraints line is swapped when repositories appear or disappear
// (remove-repo of the last repository, restore-repo or add-repo into a
// repository-free workspace). A line a user changed is never touched.
async function syncDefaultConstraint(taskRoot: string, filePath: string, noRepos: boolean): Promise<void> {
  const from = noRepos ? DEFAULT_CONSTRAINT_WITH_REPOS : defaultConstraintWithoutRepos();
  const to = noRepos ? defaultConstraintWithoutRepos() : DEFAULT_CONSTRAINT_WITH_REPOS;
  const lines = (await fs.readFile(filePath, 'utf8')).split('\n');
  if (lines.filter((line) => line === from).length !== 1) {
    return;
  }
  await replaceTaskFile(taskRoot, filePath, lines.map((line) => (line === from ? to : line)).join('\n'));
}

export async function renderTaskFiles(taskRoot: string, manifest: Manifest, seed: ContextSeed): Promise<void> {
  await ensureDir(path.join(taskRoot, 'context', 'notes'));
  await ensureDir(path.join(taskRoot, 'context', 'runs'));
  await ensureDir(path.join(taskRoot, '.cursor', 'rules'));
  const contents = buildTaskFileContents(taskRoot, manifest, seed);
  for (const [file, content] of Object.entries(contents.surfaces)) {
    await replaceTaskFile(taskRoot, path.join(taskRoot, file), content);
  }
  const currentTaskPath = path.join(taskRoot, 'context', 'current-task.md');
  await writeIfMissing(currentTaskPath, contents.currentTask);
  await syncDefaultConstraint(taskRoot, currentTaskPath, Object.keys(manifest.repos).length === 0);
  await writeIfMissing(
    path.join(taskRoot, 'context', 'notes', 'validation.md'),
    '# Validation\n\n| Date | Check | How | Result | Evidence |\n| --- | --- | --- | --- | --- |\n'
  );
}

// The block is written with the markers of the agent root's storage slug and read
// with the markers of every slug the product answers to, so a root can be read by
// either name.
function startFailureBlock(): RegExp {
  const slugs = currentNames().slugs.map((slug) => slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`<!-- (?:${slugs}):start-failure -->[\\s\\S]*?<!-- /(?:${slugs}):start-failure -->\n*`, 'g');
}
const CURRENT_STATE_HEADING = '## Current State\n\n';

// A failed start keeps the task directory so the same slug can resume it. The
// note tells whoever opens the workspace that it is incomplete; the markers let
// a later successful start remove exactly this block and nothing the user wrote.
// Neither helper throws: the note must not mask the start error or fail a start.
function startRecoveryLine(): string {
  return `- Repos may be missing. Re-run \`${cliName()} start\` with the same slug and repos to resume; this note is removed when start succeeds.`;
}

export async function recordStartFailure(
  taskRoot: string,
  failure: { code: string; message: string },
  recoveryLine = startRecoveryLine(),
  storage: StorageNames = storageNames(cliName())
): Promise<boolean> {
  const filePath = path.join(taskRoot, 'context', 'current-task.md');
  try {
    const content = (await fs.readFile(filePath, 'utf8')).replace(startFailureBlock(), '');
    const headingIndex = content.indexOf(CURRENT_STATE_HEADING);
    if (headingIndex === -1) {
      return false;
    }
    const insertAt = headingIndex + CURRENT_STATE_HEADING.length;
    const note = [
      storage.startFailureBegin,
      `- Workspace creation failed at ${new Date().toISOString()}: ${failure.code} — ${failure.message}`,
      recoveryLine,
      storage.startFailureEnd,
      '',
      ''
    ].join('\n');
    await replaceTaskFile(taskRoot, filePath, `${content.slice(0, insertAt)}${note}${content.slice(insertAt)}`);
    return true;
  } catch {
    return false;
  }
}

export async function clearStartFailure(taskRoot: string): Promise<boolean> {
  const filePath = path.join(taskRoot, 'context', 'current-task.md');
  try {
    const content = await fs.readFile(filePath, 'utf8');
    const block = startFailureBlock();
    if (!block.test(content)) {
      return false;
    }
    await replaceTaskFile(taskRoot, filePath, content.replace(startFailureBlock(), ''));
    return true;
  } catch {
    return false;
  }
}
