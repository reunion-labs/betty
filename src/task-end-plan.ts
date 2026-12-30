import fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { asCliError } from './errors.js';
import { exists } from './fsutil.js';
import { statusEntries } from './git-baseline.js';
import { canonicalHookPath } from './hooks-store.js';
import { findCheckoutProvider } from './checkout-providers.js';
import { materializationType } from './materialization.js';
import {
  ENGLISH,
  branchesWithUnpushedCommits,
  classifyReclaim,
  coveredByArchivedDirectory,
  isReclaimDeleteArtifact,
  listStashEntries,
  listUnpushedCommits,
  protectedPathsInIgnoredDirectory,
  submoduleRepositories,
  type UnpushedCommit,
  type UnpushedRevisions
} from './repo-reclaim.js';
import { repoWorkingPath } from './manifest.js';
import { git, shellWord } from './shell.js';
import { workspaceFileName } from './templates.js';
import type { Manifest, ManifestRepo } from './types.js';
import { ignoredRefs } from './unreadable.js';
import { leavesCommits, unreadableBranches, unreadableBranchesHint } from './unreadable-branches.js';
import { unreadableStash, unreadableStashHint } from './unreadable-stash.js';

export interface RepoEndPlan {
  block: string[];
  archive: string[];
  delete: string[];
  unpushed: UnpushedCommit[];
  errors: Array<Record<string, unknown>>;
  neverCreated?: true;
  // A provider's clone only: its local branches, other than the task branch, that hold commits in `unpushed`, and the
  // commands that push or delete them.
  unpushedBranches?: string[];
  unpushedBranchesHint?: string;
}

function hasAnyPlannedPath(plan: Record<string, RepoEndPlan>, bucket: 'block' | 'archive' | 'delete' | 'unpushed'): boolean {
  return Object.values(plan).some((repoPlan) => repoPlan[bucket].length > 0);
}

export function unpushedShas(repoPlan: RepoEndPlan): string {
  return repoPlan.unpushed.map((commit) => commit.sha).join('\n');
}

export function taskSurfaceFiles(manifest: Manifest): string[] {
  return ['AGENTS.md', 'CLAUDE.md', '.cursor/rules/task-context.mdc', workspaceFileName(manifest)];
}

// Top-level entries that betty owns in a task root. Anything else is user
// work product (non-code drafts and research files for repository-free tasks) and
// must be protected from teardown.
function managedRootEntries(manifest: Manifest): Set<string> {
  return new Set(['context', 'repos', 'archive', 'quarantine', 'AGENTS.md', 'CLAUDE.md', '.cursor', workspaceFileName(manifest)]);
}

export const TASK_FILES_PLAN_KEY = '__task-files__';
const QUARANTINE_PLAN_KEY = '__quarantine__';
const RESERVED_PLAN_KEYS = new Set([TASK_FILES_PLAN_KEY, QUARANTINE_PLAN_KEY]);

// Registered repo names match [A-Za-z0-9._-]+, so a ':' can never occur; the
// escaped form keeps a repo whose name equals a reserved plan key visible
// without overwriting the task-root or quarantine pseudo plans.
function repoPlanEntryKey(name: string): string {
  return RESERVED_PLAN_KEYS.has(name) ? `__repo:${name}` : name;
}

export interface EndPlanParts {
  repoPlans: Record<string, RepoEndPlan>;
  quarantinePlan: RepoEndPlan | null;
  taskFiles: RepoEndPlan | null;
  hasBlock: boolean;
}

export function toEndPlan(parts: EndPlanParts): Record<string, RepoEndPlan> {
  const plan: Record<string, RepoEndPlan> = {};
  for (const [name, repoPlan] of Object.entries(parts.repoPlans)) {
    plan[repoPlanEntryKey(name)] = repoPlan;
  }
  if (parts.quarantinePlan) {
    plan[QUARANTINE_PLAN_KEY] = parts.quarantinePlan;
  }
  if (parts.taskFiles) {
    plan[TASK_FILES_PLAN_KEY] = parts.taskFiles;
  }
  return plan;
}

export function partsHavePlannedPath(parts: EndPlanParts, bucket: 'block' | 'archive' | 'delete' | 'unpushed'): boolean {
  return (
    hasAnyPlannedPath(parts.repoPlans, bucket) ||
    (parts.quarantinePlan?.[bucket].length ?? 0) > 0 ||
    (parts.taskFiles?.[bucket].length ?? 0) > 0
  );
}

// Scan the task root itself for user work product. Repository teardown only ever
// looked inside repos/, so drafts at the root of a repository-free
// task would otherwise be reclaimed with the terminating sentinel. Nothing here is
// ignored by Git, so entries are classified as untracked: dependency and cache
// segments ride the sentinel as delete entries; everything else is archived.
async function planTaskRootFiles(taskRoot: string, manifest: Manifest): Promise<RepoEndPlan | null> {
  const managed = managedRootEntries(manifest);
  const taskFilePlan: RepoEndPlan = { block: [], archive: [], delete: [], unpushed: [], errors: [] };
  for (const entry of await fs.readdir(taskRoot, { withFileTypes: true })) {
    // Do not skip names containing the terminating infix: end's own sentinels live
    // outside the live task root, while a user file such as
    // "prompt.terminating-notes.md" is work product that must be archived.
    if (managed.has(entry.name)) {
      continue;
    }
    if (entry.name === '.claude' && entry.isDirectory()) {
      await planClaudeDirectory(taskRoot, taskFilePlan);
      continue;
    }
    taskFilePlan[classifyReclaim('??', entry.name)].push(entry.name);
  }
  return taskFilePlan.archive.length > 0 || taskFilePlan.delete.length > 0 ? taskFilePlan : null;
}

// Claude Code started at the task root keeps .claude/scheduled_tasks.lock there while
// it runs. The lock is runtime state, so it rides the sentinel instead of requiring
// --archive-untracked; every other .claude/ entry (settings, skills, notes) is still
// archived on its own, and an empty .claude/ holds nothing to protect. A directory
// that cannot be listed is archived whole, as before, so execute surfaces the error.
async function planClaudeDirectory(taskRoot: string, taskFilePlan: RepoEndPlan): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(path.join(taskRoot, '.claude'), { withFileTypes: true });
  } catch {
    taskFilePlan.archive.push('.claude');
    return;
  }
  if (entries.length === 0) {
    taskFilePlan.delete.push('.claude');
    return;
  }
  for (const entry of entries) {
    const relative = `.claude/${entry.name}`;
    taskFilePlan[entry.name === 'scheduled_tasks.lock' && entry.isFile() ? 'delete' : classifyReclaim('??', relative)].push(relative);
  }
}

// A start or add-repo that failed part-way can leave manifest repos whose checkout
// was never created. Only provable absence counts, and only while nothing teardown
// reclaims unplanned could be that checkout moved: then a provider checkout keeps its
// whole clone inside its directory, but a worktree's task branch and registration
// live in the shared mirror, where teardown deletes that branch. A mirror that does
// not exist holds neither, which is the case for a repo the failed run never reached.
async function checkoutNeverCreated(repoPath: string, repo: ManifestRepo): Promise<boolean> {
  if (!(await provablyAbsent(repoPath))) {
    return false;
  }
  if (checkoutProviderOwns(repo) || (await provablyAbsent(repo.cache))) {
    return true;
  }
  const branch = git(['--git-dir', repo.cache, 'for-each-ref', '--format=%(refname)', `refs/heads/${repo.task_branch}`], undefined, true, ENGLISH);
  const worktrees = git(['--git-dir', repo.cache, 'worktree', 'list', '--porcelain'], undefined, true);
  // Git leaves out a task branch whose file is damaged, but it was there. So was one that is gone while its log is not and
  // names commits of its own. That of a start that was interrupted only names the commit to start from.
  if (branch.status !== 0 || branch.stdout.trim() !== '' || ignoredRefs(branch.stderr).length > 0 || worktrees.status !== 0) {
    return false;
  }
  if (leavesCommits(repo.cache, `refs/heads/${repo.task_branch}`)) {
    return false;
  }
  try {
    const target = await canonicalHookPath(repoPath);
    for (const line of worktrees.stdout.split('\n')) {
      if (line.startsWith('worktree ') && (await canonicalHookPath(line.slice('worktree '.length))) === target) {
        return false;
      }
    }
  } catch {
    // The mirror is shared across tasks; a registration that cannot be resolved might be this checkout.
    return false;
  }
  return true;
}

// A provider's checkout: any materialization the core does not own.
function checkoutProviderOwns(repo: ManifestRepo): boolean {
  return !['worktree', 'dangerously-cursor-source'].includes(materializationType(repo));
}

// A checkout that teardown deletes whole with its own git dir, and with it the local branches and stash entries only it
// holds: the checkout of a provider whose repositories are standalone clones (`usesMirror: false`). A provider's
// worktree of the shared mirror (`usesMirror: true`) keeps them in the mirror, which teardown keeps, like a core
// worktree; reading the mirror as if it were this task's clone would count other tasks' branches and stash entries. For
// a type no loaded plugin provides, the checkout itself tells: a linked worktree has a git dir apart from its common dir.
// remove-repo accepts only providers with `restore`, which needs `usesMirror: false`, so for every repo it removes this
// agrees with its checkout-type test (removal-common.ts).
export function checkoutIsStandaloneClone(repo: ManifestRepo, repoPath: string): boolean {
  if (!checkoutProviderOwns(repo)) {
    return false;
  }
  const provider = findCheckoutProvider(materializationType(repo));
  if (provider) {
    return !provider.usesMirror;
  }
  // Only called once `git status` has read the checkout, so Git can answer. If it does not, that must not pass for a
  // linked worktree, whose other branches and stash entries are not looked at.
  const [gitDir, commonDir] = git(['rev-parse', '--git-dir', '--git-common-dir'], repoPath).stdout.split('\n');
  return gitDir === commonDir;
}

function listed(names: string[]): string {
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

// What deleting a provider's clone loses besides its files and unpushed commits, as remove-repo reads it
// (removal-inspect.ts): stash entries. They block; the error names what would be lost and the commands that keep or
// clear it. A stash that Git cannot list blocks too, as a failed git status or git log does, and so do entries that Git
// leaves out without a word or that are not complete. Returns whether it blocks.
function planCloneLosses(repoPlan: RepoEndPlan, name: string, repoPath: string): boolean {
  const target = shellWord(repoPath);
  const stash = listStashEntries(repoPath);
  if (stash.error) {
    repoPlan.block.push('<git-stash-failed>');
    repoPlan.errors.push(stash.error);
  }
  const unreadable = unreadableStash(repoPath, stash);
  if (unreadable) {
    repoPlan.block.push('<unreadable-stash>');
    repoPlan.errors.push({
      reason: 'unreadable-stash',
      ...unreadable.report,
      hint: unreadableStashHint(name, unreadable, 'end would delete the stash with the clone, and no option keeps it.', `the plan of ${name}, in entries of the error unreadable-stash`)
    });
  }
  const stashes = stash.entries.length;
  if (stashes > 0) {
    repoPlan.block.push('<stash-entries>');
    // Git writes the log anew when an entry is popped or dropped, without the damaged lines. Then nothing shows any more that
    // others are missing, and end would delete them.
    const advice = unreadable
      ? 'Leave them alone for now: first do what the hint of unreadable-stash says, then run the command again, which says how to deal with them. Taking one out before that can remove what shows that others are missing, and end would then delete those with the clone.'
      : `For each one, newest first, apply it and commit or push the result (\`git -C ${target} stash pop\`), or drop it if nobody needs it (\`git -C ${target} stash drop\`); \`git -C ${target} stash list\` lists them.`;
    repoPlan.errors.push({
      reason: 'stash-entries',
      count: stashes,
      hint: `end deletes the clone of ${name} with its ${stashes === 1 ? '1 stash entry' : `${stashes} stash entries`}. ${advice}`
    });
  }
  return stash.error !== null || unreadable !== null || stashes > 0;
}

// The repositories of the checkout's initialized submodules, which teardown deletes with every checkout it removes: a
// standalone clone keeps them in its own git dir, and a linked worktree, a core one or a provider's of the shared mirror,
// in the mirror's record of the worktree (`<mirror>/worktrees/<name>/modules/`), which `git worktree prune` deletes once
// the task root is renamed. Git's status of the checkout sees only a submodule that is dirty or whose HEAD moved, so a
// commit made and not pushed inside one would be lost. They block, as for remove-repo; whether one holds unpushed work is
// not decided here. The error names their paths and what keeps the work. An index that Git cannot list blocks too, as
// a failed git status or git log does. Returns whether it blocks.
function planSubmoduleLosses(repoPlan: RepoEndPlan, name: string, repoPath: string, clone: boolean): boolean {
  const { paths, unregistered, error } = submoduleRepositories(repoPath);
  if (error) {
    repoPlan.block.push('<git-ls-files-failed>');
    repoPlan.errors.push(error);
  }
  if (paths.length === 0) {
    return error !== null;
  }
  const target = shellWord(repoPath);
  const checkout = clone ? 'clone' : 'worktree';
  const hint = [
    clone
      ? `end deletes the clone of ${name} with the repositories of its initialized submodules (${paths.join(', ')}).`
      : `end removes the worktree of ${name} with the repositories of its initialized submodules (${paths.join(', ')}).`
  ];
  if (unregistered.length < paths.length) {
    hint.push(clone
      ? 'Push the work in each one first: deinit keeps a submodule\'s repository inside the clone, where end no longer checks it.'
      : 'Git keeps a submodule\'s repository in the mirror\'s record of this worktree, which goes when the worktree is pruned. Push the work in each one first: deinit keeps the repository in that record, where end no longer checks it.');
    hint.push(`Then run \`git -C ${target} submodule deinit --all\`.`);
  }
  if (unregistered.length > 0) {
    const one = unregistered.length === 1;
    hint.push(`.gitmodules does not register ${listed(unregistered)}, so deinit leaves ${one ? 'it' : 'them'}: push the work in ${one ? 'it' : 'each one'}, then move ${one ? 'it' : 'them'} out of the ${checkout} and leave ${one ? 'its directory' : 'their directories'} empty.`);
  }
  repoPlan.block.push('<submodules-initialized>');
  repoPlan.errors.push({ reason: 'submodules-initialized', paths, hint: hint.join(' ') });
  return true;
}

// Branches that go with the checkout and whose commit Git cannot give: every local branch of a standalone clone, and the
// task branch and the checked-out branch of a worktree. What they hold is not in `unpushed` and --archive-unpushed cannot
// save it, so they block. A worktree's commits stay in the shared mirror, but teardown deletes the task branch with its
// log and the log of the checkout, and then nothing names them any more. Returns whether it blocks.
function planUnreadableBranches(repoPlan: RepoEndPlan, name: string, repoPath: string, revisions: UnpushedRevisions): boolean {
  const branches = unreadableBranches(repoPath, revisions);
  if (branches.length === 0) {
    return false;
  }
  repoPlan.block.push('<unreadable-branches>');
  repoPlan.errors.push({
    reason: 'unreadable-branches',
    branches: branches.map((branch) => branch.report),
    hint: unreadableBranchesHint(name, repoPath, branches, (it) => `end would lose the commits that only ${it}: they are not in unpushed, and --archive-unpushed cannot save them.`,
      `the plan of ${name}, in branches of the error unreadable-branches`)
  });
  return true;
}

// What to do about a clone's other local branches that hold unpushed commits; end --execute repeats it when it refuses
// the unpushed commits.
function unpushedBranchesHint(name: string, repoPath: string, branches: string[]): string {
  const target = shellWord(repoPath);
  const words = branches.map(shellWord).join(' ');
  const them = branches.length === 1 ? 'it' : 'them';
  return `end deletes the clone of ${name} with its local ${branches.length === 1 ? 'branch' : 'branches'} ${listed(branches)}: push ${them} (\`git -C ${target} push origin ${words}\`) or delete ${them} (\`git -C ${target} branch -D ${words}\`).`;
}

export async function provablyAbsent(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

// Teardown copies context/ and the task surface files into the archive and blocks on a
// non-empty quarantine/; of repos/, archive/ and .cursor/ it plans only the worktree and
// provider checkouts (a source-backed repo is planned in its source path) and reclaims the
// rest with the task root. A directory there that betty did not create could be a
// missing checkout moved, so it keeps every missing checkout from counting as never
// created. Files and symlinks cannot hold a clone.
const UNPLANNED_TASK_DIRECTORIES = new Set(['repos', 'archive', '.cursor']);

async function unplannedAreasMayHoldCheckout(taskRoot: string, manifest: Manifest): Promise<boolean> {
  const repos = Object.values(manifest.repos);
  const checkouts = new Set(repos.filter((repo) => materializationType(repo) !== 'dangerously-cursor-source').map((repo) => repo.path));
  const created = new Set(['.cursor/rules']);
  // Provisioning creates the parent directories of every repo path, a source-backed one's included.
  for (const { path: repoPath } of repos) {
    const segments = repoPath.split('/');
    for (let index = 2; index < segments.length; index += 1) {
      created.add(segments.slice(0, index).join('/'));
    }
  }
  const holdsUnknownDirectory = async (dir: string): Promise<boolean> => {
    for (const entry of await fs.readdir(path.join(taskRoot, dir), { withFileTypes: true })) {
      const child = `${dir}/${entry.name}`;
      if (entry.isDirectory() && !checkouts.has(child) && (!created.has(child) || (await holdsUnknownDirectory(child)))) {
        return true;
      }
    }
    return false;
  };
  try {
    for (const entry of await fs.readdir(taskRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && UNPLANNED_TASK_DIRECTORIES.has(entry.name) && (await holdsUnknownDirectory(entry.name))) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

export async function buildEndPlan(taskRoot: string, manifest: Manifest): Promise<EndPlanParts> {
  const repoPlans: Record<string, RepoEndPlan> = {};
  let hasBlock = false;
  const quarantineDir = path.join(taskRoot, 'quarantine');
  let quarantinePlan: RepoEndPlan | null = null;
  if (await exists(quarantineDir)) {
    const quarantineEntries = await fs.readdir(quarantineDir).catch(() => []);
    if (quarantineEntries.length > 0) {
      hasBlock = true;
      quarantinePlan = {
        block: quarantineEntries,
        archive: [],
        delete: [],
        unpushed: [],
        errors: [
          {
            reason: 'quarantine-not-empty',
            hint: 'Inspect, export, or remove quarantined repos before teardown.'
          }
        ]
      };
    }
  }
  const taskFiles = await planTaskRootFiles(taskRoot, manifest);
  let mayHoldMovedCheckout: boolean | undefined;
  for (const [name, repo] of Object.entries(manifest.repos)) {
    const repoPath = repoWorkingPath(taskRoot, repo);
    const sourceBackend = materializationType(repo) === 'dangerously-cursor-source';
    // -z keeps non-ASCII and other special paths verbatim instead of quoted and
    // octal-escaped, so planned paths can be opened and moved as listed.
    const statusArgs = sourceBackend
      ? ['status', '--porcelain=v1', '-z', '--untracked-files=normal']
      : ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal'];
    repoPlans[name] = { block: [], archive: [], delete: [], unpushed: [], errors: [] };
    // A reserved pseudo key would alias this repo in the public plan and confuse
    // execution's task-root/repo split. Refuse all moves while both exist; the
    // repo plan is emitted under its escaped __repo:<name> key.
    if (RESERVED_PLAN_KEYS.has(name)) {
      hasBlock = true;
      repoPlans[name].block.push('<reserved-plan-key>');
      repoPlans[name].errors.push({
        reason: 'reserved-plan-key',
        key: name,
        hint: `Rename the registered repository; "${name}" is reserved for task-level end planning.`
      });
    }
    if (
      !sourceBackend &&
      (await checkoutNeverCreated(repoPath, repo)) &&
      !(mayHoldMovedCheckout ??= await unplannedAreasMayHoldCheckout(taskRoot, manifest))
    ) {
      repoPlans[name].neverCreated = true;
      continue;
    }
    const statusResult = git(statusArgs, repoPath, true);
    if (statusResult.status !== 0) {
      hasBlock = true;
      repoPlans[name].block.push('<git-status-failed>');
      repoPlans[name].errors.push({
        command: `git ${statusArgs.join(' ')}`,
        status: statusResult.status,
        stderr: statusResult.stderr,
        stdout: statusResult.stdout
      });
      continue;
    }
    const entries = statusEntries(statusResult.stdout);
    if (sourceBackend) {
      if (entries.length > 0) {
        hasBlock = true;
        repoPlans[name].block.push(...entries.map((entry) => entry.file));
      }
      continue;
    }
    const ignoredDirectories: string[] = [];
    for (const { status, file: filePath } of entries) {
      if (status !== '??' && status !== '!!') {
        hasBlock = true;
        repoPlans[name].block.push(filePath);
        continue;
      }
      const bucket = classifyReclaim(status, filePath);
      repoPlans[name][bucket].push(filePath);
      if (bucket === 'delete' && status === '!!' && filePath.endsWith('/') && !isReclaimDeleteArtifact(filePath)) {
        ignoredDirectories.push(filePath);
      }
    }
    for (const directory of ignoredDirectories) {
      if (coveredByArchivedDirectory(directory, repoPlans[name].archive)) {
        continue;
      }
      try {
        repoPlans[name].archive.push(...(await protectedPathsInIgnoredDirectory(repoPath, directory)));
      } catch (error) {
        hasBlock = true;
        repoPlans[name].block.push(directory);
        repoPlans[name].errors.push({
          reason: 'ignored-directory-unreadable',
          path: directory,
          error: asCliError(error).message,
          hint: 'end could not check this ignored directory for protected files. Make it readable, or remove it yourself if nothing in it is needed, then retry.'
        });
      }
    }
    repoPlans[name].archive = repoPlans[name].archive.filter((filePath) => !coveredByArchivedDirectory(filePath, repoPlans[name].archive));
    // Git also lists the ignored entries inside an untracked directory; an archived directory carries them with it.
    repoPlans[name].delete = repoPlans[name].delete.filter((filePath) => !coveredByArchivedDirectory(filePath, repoPlans[name].archive));
    // A worktree's other branches and stash live in the shared mirror, which teardown keeps; the repositories of its
    // submodules do not.
    const clone = checkoutIsStandaloneClone(repo, repoPath);
    if (clone && planCloneLosses(repoPlans[name], name, repoPath)) {
      hasBlock = true;
    }
    if (planSubmoduleLosses(repoPlans[name], name, repoPath, clone)) {
      hasBlock = true;
    }
    const unpushed = listUnpushedCommits(repoPath, repo, { includeLocalBranches: clone });
    if (planUnreadableBranches(repoPlans[name], name, repoPath, unpushed.revisions)) {
      hasBlock = true;
    }
    if (unpushed.error) {
      hasBlock = true;
      repoPlans[name].block.push('<git-log-failed>');
      repoPlans[name].errors.push(unpushed.error);
      continue;
    }
    repoPlans[name].unpushed = unpushed.commits;
    const branches = clone ? branchesWithUnpushedCommits(repoPath, repo, unpushed.commits) : [];
    if (branches.length > 0) {
      repoPlans[name].unpushedBranches = branches;
      repoPlans[name].unpushedBranchesHint = unpushedBranchesHint(name, repoPath, branches);
    }
  }
  return { repoPlans, quarantinePlan, taskFiles, hasBlock };
}
