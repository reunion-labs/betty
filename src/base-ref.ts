import { commandFailure, git, lastOutput, run } from './shell.js';
import { cliName } from './distribution.js';
import { storageNames } from './identity.js';
import { gitError } from './errors.js';

const DEFAULT_BRANCH_ALIASES: Record<string, string> = {
  main: 'master',
  master: 'main'
};

// Whether `recorded` is what fetchBaseRef records for a request of `requested`: the same ref, or the other default
// branch after the main/master fallback.
export function fetchedBaseRefMatches(requested: string, recorded: string): boolean {
  return requested === recorded || DEFAULT_BRANCH_ALIASES[requested] === recorded;
}

// A base is a commit: a fetched tree or blob id (git satisfies a fetch of an object it already has without asking the
// origin) is refused here instead of failing later in `worktree add`.
function resolveAndClearRef(mirror: string, ref: string): string {
  const resolved = git(['--git-dir', mirror, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], undefined, true);
  git(['--git-dir', mirror, 'update-ref', '-d', ref], undefined, true);
  if (resolved.status !== 0) {
    throw gitError(`Base ref did not resolve to a commit: ${ref}`, 'Pass a branch name or a commit SHA as the base ref.', { ref });
  }
  return resolved.stdout.trim();
}

// Resolves a full commit SHA locally when available; otherwise fetches `baseRef`
// from `origin` into `destRef` of the shared mirror and deletes `destRef` again. `destRef` must be private to the
// caller (a task branch name, a pool repo), so concurrent callers sharing the
// bare mirror never collide, and the shared-mutable FETCH_HEAD file, which a
// sibling process could overwrite between the fetch and the rev-parse, is never
// read. It lives under the product's private ref namespace (refs/<slug>/*), which the
// maintenance fetch --prune (scoped to the mirror's private remote,
// refs/remotes/<slug>-source/*)
// never removes. `main` and `master` may fall back to one another; the returned
// baseRef is the one that was actually fetched.
// `mirrorRemote` is the private remote name of the agent root the mirror belongs to.
// `timeoutMs` bounds each fetch (a background caller's guard against a stalled
// connection); without it a fetch takes as long as it takes. A fetch that times
// out ends the call with that error: the retries below would stall as well, or
// follow the other default branch only because the first connection hung.
export function fetchBaseRef(mirror: string, origin: string, baseRef: string, destRef: string, mirrorRemote = storageNames(cliName()).mirrorRemote, options: { timeoutMs?: number } = {}): { sha: string; baseRef: string } {
  const isCommitSha = /^[0-9a-f]{40}$/i.test(baseRef);
  const fetch = (args: string[]) => {
    if (options.timeoutMs === undefined) return git(args, undefined, true);
    const result = run('git', args, { allowFailure: true, timeoutMs: options.timeoutMs });
    if (result.status === 124) {
      throw commandFailure('git', args, undefined, { ...result, timedOut: true });
    }
    return result;
  };
  const resolveCommit = () => git(['--git-dir', mirror, 'rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], undefined, true);
  if (isCommitSha) {
    const local = resolveCommit();
    if (local.status === 0) return { sha: local.stdout.trim(), baseRef };
  }
  const fetchArgs = ['--git-dir', mirror, 'fetch', origin, `+${baseRef}:${destRef}`];
  const primary = fetch(fetchArgs);
  if (primary.status !== 0) {
    if (isCommitSha) {
      fetch(['--git-dir', mirror, 'fetch', origin, `+refs/heads/*:refs/remotes/${mirrorRemote}/*`]);
      const refreshed = resolveCommit();
      if (refreshed.status === 0) return { sha: refreshed.stdout.trim(), baseRef };
      throw commandFailure('git', fetchArgs, undefined, primary, {
        note: 'Commit is not in the mirror after refreshing branches. The server may not allow fetching a commit by SHA when it is not a branch head.'
      });
    }
    const alternate = DEFAULT_BRANCH_ALIASES[baseRef];
    let tried: Record<string, unknown> | undefined;
    if (alternate) {
      const retry = fetch(['--git-dir', mirror, 'fetch', origin, `+${alternate}:${destRef}`]);
      if (retry.status === 0) {
        return { sha: resolveAndClearRef(mirror, destRef), baseRef: alternate };
      }
      tried = { baseRef: alternate, status: retry.status, stderr: lastOutput(retry.stderr).text };
    }
    // The failure of the first fetch is the one reported; the fallback to the other default branch only adds what it printed.
    throw commandFailure('git', fetchArgs, undefined, primary, { details: tried ? { alternate: tried } : {} });
  }
  return { sha: resolveAndClearRef(mirror, destRef), baseRef };
}
