import { existsSync } from 'node:fs';
import path from 'node:path';
import { git, type RunResult } from './shell.js';

const MID_GIT_STATE_ITEMS = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START'];
const MID_GIT_STATE_QUERIES = MID_GIT_STATE_ITEMS.flatMap((item) => ['--git-path', item]);
const REPO_QUERIES = ['--git-dir', '--show-toplevel', '--git-common-dir', '--is-bare-repository'] as const;

export type RepoQuery = (typeof REPO_QUERIES)[number];

// The repository facts doctor reads for each repo; see probeRepoGit.
export interface RepoGitProbe {
  // The result `git rev-parse <query>` gives in the repository.
  revParse(query: RepoQuery): RunResult;
  // What hasMidGitState returns for the repository.
  midGitState(): boolean;
}

// Git prints a path relative to the directory it runs in, or absolute.
export function resolvedGitPath(repoPath: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(repoPath, value);
}

function gitPathFrom(repoPath: string, item: string, result: RunResult): string {
  return result.status === 0 && result.stdout.trim()
    ? resolvedGitPath(repoPath, result.stdout.trim())
    : path.join(repoPath, '.git', item);
}

export function gitPath(repoPath: string, item: string): string {
  return gitPathFrom(repoPath, item, git(['rev-parse', '--git-path', item], repoPath, true));
}

// Runs one `git rev-parse` with several queries that each print one line, and
// returns for each query the result `git rev-parse <query>` alone gives. Null
// when the lines cannot be told apart: the call failed (rev-parse stops at the
// first query that fails, such as `--show-toplevel` outside a work tree) or a
// value spans lines (a path with a newline in it). The caller then asks with
// separate calls, so every answer stays what those calls give.
function revParseBatch(repoPath: string, args: string[], queries: number): RunResult[] | null {
  const result = git(['rev-parse', ...args], repoPath, true);
  const lines = result.stdout.replace(/\n$/, '').split('\n');
  return result.status === 0 && lines.length === queries ? lines.map((line) => ({ stdout: `${line}\n`, stderr: '', status: 0 })) : null;
}

function midGitStateFrom(repoPath: string, paths: RunResult[] | null): boolean {
  return MID_GIT_STATE_ITEMS.some((item, index) => existsSync(paths ? gitPathFrom(repoPath, item, paths[index]) : gitPath(repoPath, item)));
}

// Whether the repository is in the middle of a merge, rebase, cherry-pick, revert
// or bisect: one `git rev-parse` asks for all six state paths.
export function hasMidGitState(repoPath: string): boolean {
  return midGitStateFrom(repoPath, revParseBatch(repoPath, MID_GIT_STATE_QUERIES, MID_GIT_STATE_ITEMS.length));
}

// Doctor's repository queries and mid-state check from one git process: the four
// queries and the six state paths in one `git rev-parse`. When that call cannot
// be split, each query and the mid-state check run as their own calls when they
// are asked for, so every check reports the value the separate calls give.
export function probeRepoGit(repoPath: string): RepoGitProbe {
  const answers = revParseBatch(repoPath, [...REPO_QUERIES, ...MID_GIT_STATE_QUERIES], REPO_QUERIES.length + MID_GIT_STATE_ITEMS.length);
  return {
    revParse: (query) => answers?.[REPO_QUERIES.indexOf(query)] ?? git(['rev-parse', query], repoPath, true),
    midGitState: () => (answers ? midGitStateFrom(repoPath, answers.slice(REPO_QUERIES.length)) : hasMidGitState(repoPath))
  };
}
