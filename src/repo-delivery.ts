import { asCliError } from './errors.js';
import { LOCAL_GIT, look, shallowness } from './local-git.js';
import { materializationType } from './materialization.js';
import { countCommits, gitFailure, unpushedRevisions, type CommitCount, type UnpushedRevisions } from './repo-reclaim.js';
import type { RunResult } from './shell.js';
import { checkoutIsStandaloneClone } from './task-end-plan.js';
import type { ManifestRepo } from './types.js';
import { unreadableBranches } from './unreadable-branches.js';

/**
 * How far the work in a checkout has come, in numbers of commits and without a verdict. A number that is not known is
 * null, never 0. Both are as of the last fetch: nothing here contacts a remote.
 */
export interface RepoDelivery {
  /** From the commit that the task started at to `HEAD`, merged-in commits included. */
  commits: number | null;
  /** What `end --dry-run` lists in `unpushed`; null where it does not look, and where its list can be too short or wrong. */
  unpushed: number | null;
  /**
   * As in the errors of the plan of `end --dry-run`: the Git command that failed, or the branches that cannot be read and for
   * which `end` refuses the repo, here without the hint.
   */
  error?: Record<string, unknown>;
}

// What is not known because something failed, with the Git command when it was one.
function notKnown(error: unknown): CommitCount {
  const { args, ...result } = (asCliError(error).details ?? {}) as unknown as RunResult & { args?: string[] };
  return { count: null, error: args ? gitFailure(args, result) : null };
}

/** `status` is the result of `git <statusArgs>` in the checkout, with which `end` begins as well. */
export function repoDelivery(repoPath: string, repo: ManifestRepo, statusArgs: string[], status: RunResult): RepoDelivery {
  if (status.status !== 0) {
    return { commits: null, unpushed: null, error: gitFailure(statusArgs, status) };
  }
  const includeLocalBranches = checkoutIsStandaloneClone(repo, repoPath);
  let revisions: UnpushedRevisions;
  try {
    revisions = unpushedRevisions(repoPath, repo, { includeLocalBranches, env: LOCAL_GIT });
  } catch (failure) {
    // The local branches could not be listed, or Git gave no answer, for which `end` fails. That is no reason to fail for the
    // whole task. No Git command was run when a manifest was edited and the start commit in it cannot be passed to one.
    const { error } = notKnown(failure);
    return { commits: null, unpushed: null, ...(error ? { error } : {}) };
  }
  const base = repo.base_ref_resolved_sha;
  // unpushedRevisions leaves out what does not resolve to a commit in this repository.
  const commits = base !== null && revisions.exclusions.includes(base) && revisions.tips.includes('HEAD')
    ? countCommits(repoPath, { tips: ['HEAD'], exclusions: [base] }, LOCAL_GIT)
    : null;
  // `end` never removes the user's own checkout, so it does not look for commits that would be lost with it.
  const unpushed = materializationType(repo) === 'dangerously-cursor-source' ? null : countUnpushed(repoPath, revisions);
  const counts = certain(repoPath, [commits, unpushed]);
  // Of two, the branches that cannot be read say more: `end` refuses the repo for them and has the commands to mend them.
  const error = (counts.find((count) => count?.error?.reason) ?? counts.find((count) => count?.error))?.error;
  return { commits: counts[0]?.count ?? null, unpushed: counts[1]?.count ?? null, ...(error ? { error } : {}) };
}

function countUnpushed(repoPath: string, revisions: UnpushedRevisions): CommitCount | null {
  try {
    // Nobody knows what such a branch holds, and `end` refuses the repo for it, so there is no number then.
    const branches = unreadableBranches(repoPath, revisions, LOCAL_GIT).map(({ report }) => report);
    if (branches.length > 0) return { count: null, error: { reason: 'unreadable-branches', branches } };
  } catch (error) {
    return notKnown(error);
  }
  return revisions.tips.length > 0 ? countCommits(repoPath, revisions, LOCAL_GIT) : null;
}

// In a shallow clone, commits behind the cut are missing from a number, and one that a remote-tracking branch or the
// start commit reaches only behind the cut is counted although it should not be. Nothing to count is right all the same:
// the tips are then reached without crossing the cut.
function certain(repoPath: string, counts: Array<CommitCount | null>): Array<CommitCount | null> {
  if (!counts.some((count) => count?.count)) return counts;
  const { shallow, error } = shallowness(repoPath);
  return shallow || error ? counts.map((count) => (count?.count ? { count: null, error } : count)) : counts;
}
