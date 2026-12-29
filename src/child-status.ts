import { activeChildAndParent, readGivenChild } from './child.js';
import { look, shallowness } from './local-git.js';
import { assertRepoPathsUsable, repoWorkingPath } from './manifest.js';
import { repoDelivery } from './repo-delivery.js';
import { gitFailure } from './repo-reclaim.js';
import type { RunResult } from './shell.js';
import { taskRef, type ActiveTask, type TaskRef } from './task-relations.js';
import type { ManifestRepo } from './types.js';

// `child status`: how the commits of a child task relate to what its parent has checked out now. It says what is there
// and not what to do about it, takes no lock and changes nothing, not even the index that `git status` likes to refresh.

export interface CheckoutState {
  /** Null for a detached HEAD, and when the checkout cannot be read. */
  branch: string | null;
  /** The full id of the commit; null without one, and when the checkout cannot be read. */
  head: string | null;
  /** Untracked files that Git does not ignore count, as for `child create`. Null when the checkout cannot be read. */
  hasUncommittedChanges: boolean | null;
}

/** Why the child cannot be compared with the parent. */
export type NotCompared = 'not-in-parent' | 'child-head-unknown' | 'parent-head-unknown' | 'separate-repositories' | 'shallow-repository' | 'git-failed';

export interface ChildRepoStatus {
  /** The commit of the parent that the child started at. */
  baseSha: string | null;
  child: CheckoutState;
  /** Null when the parent does not have the repo any more. */
  parent: CheckoutState | null;
  /** Commits of the child that the parent does not have. */
  ahead: number | null;
  /** Commits of the parent that the child does not have. */
  behind: number | null;
  /** Whether the HEAD of the parent is an ancestor of that of the child, or the same commit. */
  canFastForward: boolean | null;
  /** As `delivery.unpushed` in `status`. */
  unpushed: number | null;
  /** Present when ahead, behind and canFastForward are null. */
  reason?: NotCompared;
  /** The Git command that failed or the branches that cannot be read, as in `delivery` of `status`. */
  error?: Record<string, unknown>;
}

export interface ChildStatusResult {
  child: TaskRef;
  parent: TaskRef;
  repos: Record<string, ChildRepoStatus>;
}

// Version 2 of the format gives the commit and the branch with the changes, in one answer. Asked for one by one, a failure
// to read the branch would look like a detached HEAD. To find renames Git reads files, which a partial clone may not have.
const STATUS_ARGS = ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=normal', '--no-renames'];

interface Checkout {
  repoPath: string;
  state: CheckoutState;
  status: RunResult;
}

function readCheckout(task: ActiveTask, repo: ManifestRepo): Checkout {
  const repoPath = repoWorkingPath(task.root, repo);
  const status = look(repoPath, STATUS_ARGS);
  const lines = status.stdout.split('\n');
  const [head, branch] = ['# branch.oid ', '# branch.head '].map((header) => lines.find((line) => line.startsWith(header))?.slice(header.length));
  if (status.status !== 0 || head === undefined || branch === undefined) {
    return { repoPath, status, state: { branch: null, head: null, hasUncommittedChanges: null } };
  }
  return {
    repoPath, status,
    state: {
      branch: branch === '(detached)' ? null : branch,
      head: head === '(initial)' ? null : head,
      hasUncommittedChanges: lines.some((line) => line !== '' && !line.startsWith('# '))
    }
  };
}

// The failure behind a commit that is not known, or nothing when no commit is checked out.
function unreadable({ state, status }: Checkout): Record<string, unknown> | undefined {
  return state.hasUncommittedChanges === null ? gitFailure(STATUS_ARGS, status) : undefined;
}

type Comparison = Pick<ChildRepoStatus, 'ahead' | 'behind' | 'canFastForward' | 'reason' | 'error'>;

function notCompared(reason: NotCompared, error?: Record<string, unknown>): Comparison {
  return { ahead: null, behind: null, canFastForward: null, reason, ...(error ? { error } : {}) };
}

const HAS_ARGS = ['cat-file', '--batch-check=%(objecttype)'];

// The two checkouts of a repo normally are worktrees of one mirror and share its commits. They do not after the parent
// got the repo anew in another way: as the clone of a checkout provider, as the user's own checkout, or from another
// source. The comparison is then still right in a repository that has both commits, because a commit names its whole
// history. A shallow one does not have all of it, and gives wrong numbers without a word.
function compare(child: Checkout, parent: Checkout): Comparison {
  const [childHead, parentHead] = [child.state.head, parent.state.head];
  if (childHead === null) return notCompared('child-head-unknown', unreadable(child));
  if (parentHead === null) return notCompared('parent-head-unknown', unreadable(parent));
  if (childHead === parentHead) return { ahead: 0, behind: 0, canFastForward: true };
  let reason: NotCompared = 'separate-repositories';
  for (const { cwd, other } of [{ cwd: child.repoPath, other: parentHead }, { cwd: parent.repoPath, other: childHead }]) {
    const asked = look(cwd, HAS_ARGS, `${other}\n`);
    if (asked.status === 0 && asked.stdout === `${other} missing\n`) continue;
    // Any other answer than these two is none, and not that the commit is not there.
    if (asked.status !== 0 || asked.stdout !== 'commit\n') return notCompared('git-failed', gitFailure(HAS_ARGS, asked));
    const { shallow, error } = shallowness(cwd);
    if (error) return notCompared('git-failed', error);
    if (shallow) {
      reason = 'shallow-repository';
      continue;
    }
    const args = ['rev-list', '--left-right', '--count', `${parentHead}...${childHead}`];
    const result = look(cwd, args);
    const counts = result.status === 0 ? /^(\d+)\t(\d+)\n$/.exec(result.stdout) : null;
    if (!counts) return notCompared('git-failed', gitFailure(args, result));
    const [behind, ahead] = [Number(counts[1]), Number(counts[2])];
    return { ahead, behind, canFastForward: behind === 0 };
  }
  return notCompared(reason);
}

export async function childStatus(root: string, childInput: string): Promise<ChildStatusResult> {
  const { child, parent } = await activeChildAndParent(root, await readGivenChild(root, childInput, 'child status'), {
    child: 'a task that is ending is not compared.',
    parent: 'A child is compared with what an active parent task has checked out.'
  });
  for (const task of [child, parent]) {
    assertRepoPathsUsable(task.root, Object.values(task.manifest.repos).map((repo) => repo.path));
  }
  const repos: Record<string, ChildRepoStatus> = {};
  for (const [name, repo] of Object.entries(child.manifest.repos)) {
    const own = readCheckout(child, repo);
    const parentRepo = parent.manifest.repos[name];
    const other = parentRepo ? readCheckout(parent, parentRepo) : null;
    const delivery = repoDelivery(own.repoPath, repo, STATUS_ARGS, own.status);
    const comparison = other ? compare(own, other) : notCompared('not-in-parent');
    const error = delivery.error ?? comparison.error;
    repos[name] = {
      baseSha: repo.base_ref_resolved_sha,
      child: own.state,
      parent: other?.state ?? null,
      ...comparison,
      unpushed: delivery.unpushed,
      ...(error ? { error } : {})
    };
  }
  return { child: taskRef(child), parent: taskRef(parent), repos };
}
