import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from './fsutil.js';
import { restorePointDirectory, type RestorePoint } from './restore-points.js';
import { git, run } from './shell.js';

// The snapshot of a checkout: its staged and unstaged changes as patches and its untracked and protected ignored
// files, captured by remove-repo and applied again by restore-repo.

async function copyEntry(source: string, destination: string): Promise<void> {
  await ensureDir(path.dirname(destination));
  await fs.cp(source, destination, { recursive: true, force: true, errorOnExist: false, verbatimSymlinks: true });
}

export async function snapshotCheckout(
  directory: string,
  repoPath: string,
  inspection: { snapshotFiles: string[]; intentToAdd: string[] }
): Promise<NonNullable<RestorePoint['snapshot']>> {
  const snapshotDirectory = path.join(directory, 'snapshot');
  await ensureDir(snapshotDirectory);
  // --output keeps the patch bytes exactly; a patch read back through a string would lose non-UTF-8 content.
  const writePatch = async (name: string, args: string[]): Promise<string | null> => {
    const file = path.join(snapshotDirectory, name);
    // Nothing from the user's Git configuration (colors, prefixes, textconv, relative paths) may change what `git apply` reads back.
    git(['diff', ...args, '--binary', '--no-color', '--no-textconv', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--no-relative', `--output=${file}`], repoPath);
    if ((await fs.stat(file)).size > 0) {
      return `snapshot/${name}`;
    }
    await fs.rm(file);
    return null;
  };
  const indexPatch = await writePatch('index.patch', ['--cached']);
  const worktreePatch = await writePatch('worktree.patch', []);
  for (const file of inspection.snapshotFiles) {
    await copyEntry(path.join(repoPath, file), path.join(snapshotDirectory, 'files', file));
  }
  return { indexPatch, worktreePatch, files: inspection.snapshotFiles, intentToAdd: inspection.intentToAdd };
}

// The patches must apply to what HEAD and the index will be after a restore, and the checkout is
// deleted right after: a patch that cannot be applied again has to fail while everything is still there.
export function verifySnapshotApplies(directory: string, repoPath: string, snapshot: NonNullable<RestorePoint['snapshot']>): void {
  if (!snapshot.indexPatch && !snapshot.worktreePatch) {
    return;
  }
  const env = { GIT_INDEX_FILE: path.join(directory, 'verify.index') };
  run('git', ['read-tree', 'HEAD'], { cwd: repoPath, env });
  if (snapshot.indexPatch) {
    run('git', ['apply', '--cached', '--whitespace=nowarn', path.join(directory, snapshot.indexPatch)], { cwd: repoPath, env });
  }
  if (snapshot.worktreePatch) {
    run('git', ['apply', '--cached', '--check', '--whitespace=nowarn', path.join(directory, snapshot.worktreePatch)], { cwd: repoPath, env });
  }
}

export async function applySnapshot(taskRoot: string, point: RestorePoint, repoPath: string): Promise<void> {
  const snapshot = point.snapshot;
  if (!snapshot) {
    return;
  }
  const directory = restorePointDirectory(taskRoot, point.repo, point.id);
  if (snapshot.indexPatch) {
    git(['apply', '--index', '--binary', '--whitespace=nowarn', path.join(directory, snapshot.indexPatch)], repoPath);
  }
  if (snapshot.worktreePatch) {
    git(['apply', '--binary', '--whitespace=nowarn', path.join(directory, snapshot.worktreePatch)], repoPath);
  }
  for (const file of snapshot.files) {
    await copyEntry(path.join(directory, 'snapshot', 'files', file), path.join(repoPath, file));
  }
  // The worktree patch created these files as untracked; intent-to-add entries are not in the index patch.
  if (snapshot.intentToAdd.length > 0) {
    git(['add', '-N', '--', ...snapshot.intentToAdd], repoPath);
  }
}
