import { gitFailure } from './repo-reclaim.js';
import { run, type RunResult } from './shell.js';

/**
 * The environment of Git commands that only look at a repository. A partial clone would ask its remote for a commit that
 * it does not have. Versions of Git before 2.45 do not know the first variable; the second leaves them no protocol to do
 * it with. What Git says is read as well as shown, so it is not to be translated.
 */
export const LOCAL_GIT: NodeJS.ProcessEnv = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', LC_ALL: 'C' };

/** Runs a Git command that only looks at the repository, and gives its result also when it fails. */
export function look(repoPath: string, args: string[], input?: string): RunResult {
  return run('git', args, { cwd: repoPath, allowFailure: true, input, env: LOCAL_GIT });
}

/** Whether the history in a repository is cut off, as in a clone with `--depth`; `error` when Git does not say. */
export function shallowness(repoPath: string): { shallow: boolean; error: Record<string, unknown> | null } {
  const args = ['rev-parse', '--is-shallow-repository'];
  const result = look(repoPath, args);
  const answered = result.status === 0 && ['true\n', 'false\n'].includes(result.stdout);
  return { shallow: result.stdout === 'true\n', error: answered ? null : gitFailure(args, result) };
}
