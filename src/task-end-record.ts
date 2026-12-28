import path from 'node:path';
import { writeJson } from './fsutil.js';
import { repoWorkingPath } from './manifest.js';
import { materializationType } from './materialization.js';
import { git } from './shell.js';
import type { RepoEndPlan } from './task-end-plan.js';
import type { Manifest } from './types.js';

// archive/<task-id>/end-record.json: what a task and its repos were when it ended, to be read later without Git, the
// mirrors or the manifest format of that time.

export const END_RECORD_FILE = 'end-record.json';

export interface EndRecordRepo {
  name: string;
  /** Relative to the task root, which is gone. */
  path: string;
  task_branch: string;
  /** The branch that was checked out, null when HEAD was detached or there was no checkout. */
  branch: string | null;
  head: string | null;
  /** The value of the same name in the manifest: the commit the task branch started from. */
  base_ref_resolved_sha: string | null;
  /** From the plan of `end`, so as of the last fetch; null for a source-backed repo, which `end` neither checks nor removes. */
  has_unpushed_commits: boolean | null;
}

// Reads the checkouts, so it runs while the task root still has its name. Git is only asked, and an answer it does not
// give is null.
export function recordRepos(taskRoot: string, manifest: Manifest, repoPlans: Record<string, RepoEndPlan>): EndRecordRepo[] {
  return Object.entries(manifest.repos).map(([name, repo]) => {
    const plan = repoPlans[name]!;
    const repoPath = repoWorkingPath(taskRoot, repo);
    // A checkout that was never created: Git would answer for a repository around the task instead.
    const ask = (args: string[]) => (plan.neverCreated ? null : git(args, repoPath, true).stdout.trim() || null);
    return {
      name,
      path: repo.path,
      task_branch: repo.task_branch,
      branch: ask(['branch', '--show-current']),
      head: ask(['rev-parse', '--verify', '--quiet', 'HEAD']),
      base_ref_resolved_sha: repo.base_ref_resolved_sha,
      has_unpushed_commits: materializationType(repo) === 'dangerously-cursor-source' ? null : plan.unpushed.length > 0
    };
  });
}

// Like the archive index, it is written after the commit point: a write that fails is reported as null and does not
// fail the teardown.
export async function writeEndRecord(archiveRoot: string, manifest: Manifest, endedAt: string, repos: EndRecordRepo[]): Promise<string | null> {
  const file = path.join(archiveRoot, END_RECORD_FILE);
  try {
    await writeJson(file, { schema_version: 1, task_id: manifest.task.id, slug: manifest.task.slug, ended_at: endedAt, repos });
    return file;
  } catch {
    return null;
  }
}
