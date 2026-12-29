import fs from 'node:fs/promises';
import path from 'node:path';
import { asCliError } from './errors.js';
import { exists } from './fsutil.js';
import { statusEntries } from './git-baseline.js';
import { hasMidGitState } from './git-state.js';
import { repoWorkingPath } from './manifest.js';
import { isClone, statusLines, type Backend } from './removal-common.js';
import {
  classifyReclaim,
  cloneBundleRevisions,
  coveredByArchivedDirectory,
  isReclaimDeleteArtifact,
  listStashEntries,
  listUnpushedCommits,
  protectedPathsInIgnoredDirectory,
  stashEntries,
  submoduleRepositories,
  type StashEntry,
  type UnpushedCommit
} from './repo-reclaim.js';
import { git } from './shell.js';
import type { ManifestRepo } from './types.js';
import { unreadableBranches, unreadableBranchesHint } from './unreadable-branches.js';
import { unreadableStash, unreadableStashHint } from './unreadable-stash.js';
import { worktreeHead } from './worktree.js';

// remove-repo's inspection of a checkout: the plan entry reported for each repository and what its restore point
// will capture. What deleting a checkout loses (untracked and ignored files, unpushed commits, a standalone clone's
// local branches and stash entries, initialized submodules) is read with the helpers of repo-reclaim.ts, which end
// uses for the same checkouts.

interface Blocker {
  reason: string;
  forceable: boolean;
  count?: number;
  detail?: unknown;
  hint?: string;
}

export interface RemovalPlanEntry {
  backend: Backend;
  path: string;
  checkout: { present: boolean };
  head: { branch: string | null; sha: string | null };
  taskBranch: { name: string; sha: string | null };
  dirty: { tracked: string[]; untracked: string[]; protectedIgnored: string[] };
  discarded: string[];
  unpushed: UnpushedCommit[];
  midGitState: boolean;
  blockers: Blocker[];
  snapshot: boolean;
  bundle: boolean;
  // Commits that go into the bundle (0 when there is none). A clone may be partial, so building the bundle can fetch missing objects.
  bundleCommits: number;
  resume: 'prepared' | 'removing' | null;
}

export interface Inspection {
  plan: RemovalPlanEntry;
  status: string[];
  snapshotFiles: string[];
  intentToAdd: string[];
  branches: Array<{ name: string; sha: string }>;
  stashes: StashEntry[];
  sparseCheckout: string | null;
  bundleCount: number;
}

// The part of a removal target an inspection reads.
interface InspectionTarget {
  name: string;
  repo: ManifestRepo;
  backend: Backend;
  resume: 'prepared' | 'removing' | null;
}

export async function newInspection(taskRoot: string, target: InspectionTarget): Promise<Inspection> {
  const { repo, backend } = target;
  const present = await exists(repoWorkingPath(taskRoot, repo));
  const plan: RemovalPlanEntry = {
    backend,
    path: repo.path,
    checkout: { present },
    head: { branch: null, sha: null },
    taskBranch: { name: repo.task_branch, sha: null },
    dirty: { tracked: [], untracked: [], protectedIgnored: [] },
    discarded: [],
    unpushed: [],
    midGitState: false,
    blockers: [],
    snapshot: false,
    bundle: false,
    bundleCommits: 0,
    resume: target.resume
  };
  return { plan, status: [], snapshotFiles: [], intentToAdd: [], branches: [], stashes: [], sparseCheckout: null, bundleCount: 0 };
}

export async function inspectCheckout(taskRoot: string, target: InspectionTarget, force: boolean): Promise<Inspection> {
  const { repo, backend } = target;
  const repoPath = repoWorkingPath(taskRoot, repo);
  const inspection = await newInspection(taskRoot, target);
  const { plan } = inspection;
  if (!plan.checkout.present) {
    return inspection;
  }
  // A directory that is not itself a checkout would make Git report the repository around it.
  const top = git(['rev-parse', '--show-toplevel'], repoPath, true);
  if (top.status !== 0 || (await fs.realpath(top.stdout.trim())) !== (await fs.realpath(repoPath))) {
    plan.blockers.push({ reason: 'not-a-git-checkout', forceable: false });
    return inspection;
  }
  // -z keeps special paths verbatim, so planned paths can be copied as listed.
  const statusArgs = ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal'];
  const statusResult = git(statusArgs, repoPath, true);
  if (statusResult.status !== 0) {
    plan.blockers.push({
      reason: 'git-status-failed',
      forceable: false,
      detail: { command: `git ${statusArgs.join(' ')}`, status: statusResult.status, stderr: statusResult.stderr }
    });
    return inspection;
  }
  const { commit, branch } = worktreeHead(repoPath);
  plan.head = { branch, sha: commit };
  const taskTip = git(['rev-parse', '--verify', '--quiet', `refs/heads/${repo.task_branch}^{commit}`], repoPath, true);
  plan.taskBranch.sha = taskTip.status === 0 ? taskTip.stdout.trim() : null;
  plan.midGitState = hasMidGitState(repoPath);
  const entries = statusEntries(statusResult.stdout);
  inspection.status = statusLines(entries);
  inspection.intentToAdd = entries.filter((entry) => entry.status === ' A').map((entry) => entry.file);

  // `git diff` prints combined diffs for these, which cannot be applied again.
  const unmerged = entries.filter((entry) => ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(entry.status)).map((entry) => entry.file);
  if (unmerged.length > 0) {
    plan.blockers.push({ reason: 'unmerged-entries', forceable: false, count: unmerged.length, detail: unmerged, hint: 'Resolve or discard the unmerged paths first.' });
  }
  // Removing a worktree drops its submodule repositories with it, and a standalone clone keeps them inside. They are
  // read as end reads them, so a gitlink that .gitmodules does not register hides nothing.
  const submodules = submoduleRepositories(repoPath);
  if (submodules.error) {
    const { command, status, stderr } = submodules.error;
    plan.blockers.push({ reason: 'git-ls-files-failed', forceable: false, detail: { command, status, stderr } });
  }
  if (submodules.entries.length > 0) {
    plan.blockers.push({
      reason: 'submodules-initialized',
      forceable: false,
      count: submodules.entries.length,
      detail: submodules.entries,
      hint: submodulesHint(submodules.paths.length, submodules.unregistered)
    });
  }
  const archive: Array<{ file: string; kind: 'untracked' | 'protectedIgnored' }> = [];
  const ignoredDirectories: string[] = [];
  for (const { status, file } of entries) {
    if (status !== '??' && status !== '!!') {
      plan.dirty.tracked.push(file);
      continue;
    }
    if (classifyReclaim(status, file) === 'archive') {
      archive.push({ file, kind: status === '??' ? 'untracked' : 'protectedIgnored' });
      continue;
    }
    plan.discarded.push(file);
    if (status === '!!' && file.endsWith('/') && !isReclaimDeleteArtifact(file)) {
      ignoredDirectories.push(file);
    }
  }
  for (const directory of ignoredDirectories) {
    if (coveredByArchivedDirectory(directory, archive.map((item) => item.file))) {
      continue;
    }
    try {
      for (const file of await protectedPathsInIgnoredDirectory(repoPath, directory)) {
        archive.push({ file, kind: 'protectedIgnored' });
      }
    } catch (error) {
      plan.blockers.push({ reason: 'ignored-directory-unreadable', forceable: false, detail: { path: directory, error: asCliError(error).message } });
    }
  }
  const archived = archive.filter((item) => !coveredByArchivedDirectory(item.file, archive.map((other) => other.file)));
  // Git also lists the ignored entries inside an untracked directory; the snapshot of that directory keeps them.
  plan.discarded = plan.discarded.filter((file) => !coveredByArchivedDirectory(file, archived.map((item) => item.file)));
  plan.dirty.untracked = archived.filter((item) => item.kind === 'untracked').map((item) => item.file);
  plan.dirty.protectedIgnored = archived.filter((item) => item.kind === 'protectedIgnored').map((item) => item.file);
  inspection.snapshotFiles = archived.map((item) => item.file);

  const unpushed = listUnpushedCommits(repoPath, repo, { includeLocalBranches: isClone(backend) });
  if (unpushed.error) {
    plan.blockers.push({ reason: 'git-log-failed', forceable: false, detail: unpushed.error });
  }
  plan.unpushed = unpushed.commits;
  // As for end. A worktree's task branch stays in the shared mirror, but without its commit restore-repo fails.
  const unreadable = unreadableBranches(repoPath, unpushed.revisions);
  if (unreadable.length > 0) {
    plan.blockers.push({
      reason: 'unreadable-branches',
      forceable: false,
      count: unreadable.length,
      detail: unreadable.map((branch) => branch.report),
      hint: unreadableBranchesHint(target.name, repoPath, unreadable, (it) => `The restore point could not hold the commits that only ${it}, not even with --force.`,
        `the plan of ${target.name}, in detail of the blocker unreadable-branches`)
    });
  }
  if (isClone(backend)) {
    // The clone is deleted whole, so the point keeps every commit the base does not have, pushed or not,
    // and the stashes and sparse scope that only live in the clone.
    const list = listStashEntries(repoPath);
    const stash = unreadableStash(repoPath, list);
    if (stash) {
      plan.blockers.push({
        reason: 'unreadable-stash',
        forceable: false,
        count: stash.report.entries.length,
        detail: stash.report,
        hint: unreadableStashHint(target.name, stash, 'The restore point could not hold it, not even with --force.', `the plan of ${target.name}, in detail.entries of the blocker unreadable-stash`)
      });
    }
    // Without a reason that is known here, the failure of Git is reported as it is.
    inspection.stashes = list.error && !stash ? stashEntries(repoPath) : list.entries;
    const sparseFile = path.resolve(repoPath, git(['rev-parse', '--git-path', 'info/sparse-checkout'], repoPath).stdout.trim());
    inspection.sparseCheckout = (await exists(sparseFile)) ? await fs.readFile(sparseFile, 'utf8') : null;
    const { tips, exclusions } = cloneBundleRevisions(repoPath, repo, force && !stash ? inspection.stashes.map(({ sha }) => sha) : []);
    inspection.bundleCount =
      tips.length === 0 ? 0 : Number(git(['rev-list', '--count', ...tips, '--not', ...exclusions], repoPath).stdout.trim());
    plan.bundle = inspection.bundleCount > 0;
    plan.bundleCommits = inspection.bundleCount;
  } else {
    plan.bundle = unpushed.commits.length > 0;
    plan.bundleCommits = unpushed.commits.length;
  }

  // A standalone clone is deleted whole, so every local branch has to be recorded;
  // a worktree only owns its task branch, which stays in the shared mirror.
  const branchArgs = ['for-each-ref', '--format=%(refname)%09%(objectname)', isClone(backend) ? 'refs/heads' : `refs/heads/${repo.task_branch}`];
  inspection.branches = git(branchArgs, repoPath)
    .stdout.split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref, sha] = line.split('\t');
      return { name: ref.slice('refs/heads/'.length), sha };
    });

  if (plan.midGitState) {
    plan.blockers.push({ reason: 'git-mid-state', forceable: false });
  }
  const forceable: Array<[string, number]> = [
    ['tracked-changes', plan.dirty.tracked.length],
    ['untracked-files', plan.dirty.untracked.length],
    ['protected-ignored-files', plan.dirty.protectedIgnored.length],
    ['unpushed-commits', plan.unpushed.length],
    ['stash-entries', inspection.stashes.length]
  ];
  for (const [reason, count] of forceable) {
    if (count > 0) {
      plan.blockers.push({ reason, forceable: true, count });
    }
  }
  return inspection;
}

// What to do about the submodule repositories of a checkout. `git submodule deinit` acts only on the paths that
// .gitmodules registers, so the gitlinks it does not register are named with what keeps their work.
function submodulesHint(count: number, unregistered: string[]): string {
  const hint: string[] = [];
  if (unregistered.length < count) {
    hint.push('Push the submodules\' work, then run `git submodule deinit --all` in the checkout.');
  }
  if (unregistered.length > 0) {
    const one = unregistered.length === 1;
    const names = one ? unregistered[0] : `${unregistered.slice(0, -1).join(', ')} and ${unregistered[unregistered.length - 1]}`;
    hint.push(`.gitmodules does not register ${names}, so deinit leaves ${one ? 'it' : 'them'}: push the work in ${one ? 'it' : 'each one'}, then move ${one ? 'it' : 'them'} out of the checkout and leave ${one ? 'its directory' : 'their directories'} empty.`);
  }
  return hint.join(' ');
}
