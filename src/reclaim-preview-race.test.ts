import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { hookStore } from './hooks-store.js';
import { rootPaths } from './paths.js';
import { previewTerminating, reapTerminating } from './reclaim.js';
import { makeTempDir } from './testing/index.js';

// What another process does once, right after `gc --dry-run` has read the workspace locks.
const afterLockRead = vi.hoisted(() => ({ step: null as null | (() => Promise<void>) }));

vi.mock('./hooks-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hooks-lock.js')>();
  return {
    ...actual,
    listHookLocks: async (root: string) => {
      const owners = await actual.listHookLocks(root);
      const step = afterLockRead.step;
      afterLockRead.step = null;
      await step?.();
      return owners;
    }
  };
});

describe('gc --dry-run while an end --execute starts', () => {
  it('never reports the staging of an end that holds its workspace lock as unlocked', async () => {
    const root = await makeTempDir('chora-gc-preview-race-');
    const staging = path.join(rootPaths(root).archive, 'ffff6666.terminating-1700000000000-cafef00d');
    // An end --execute of task ffff6666 takes its workspace lock, then creates its staging and moves protected files
    // into it, between the preview's read of the locks and the rest of the preview.
    afterLockRead.step = async () => {
      const locks = path.join(hookStore(root), 'workspace-locks');
      await fs.mkdir(locks, { recursive: true });
      await fs.writeFile(
        path.join(locks, 'end.json'),
        JSON.stringify({ id: 'end', taskId: 'ffff6666', runId: null, pid: process.pid, createdAt: new Date().toISOString() })
      );
      await fs.mkdir(path.join(staging, 'protected-untracked', 'repo-a'), { recursive: true });
    };

    const preview = await previewTerminating(root);
    expect(afterLockRead.step).toBeNull();
    // A staging that the preview lists while its end is running is marked taskLocked, whenever that end started.
    expect(preview.sentinels.filter((sentinel) => sentinel.taskId === 'ffff6666' && sentinel.taskLocked !== true)).toEqual([]);
    expect((await previewTerminating(root)).sentinels).toEqual([
      { path: staging, kind: 'archive-staging', holdsProtectedFiles: true, taskId: 'ffff6666', taskLocked: true, skipReason: 'task-locked' }
    ]);
  });
});

describe('gc while an end --execute starts', () => {
  it('never removes the staging of an end that takes its workspace lock while gc runs, also with --delete-protected', async () => {
    for (const deleteProtected of [false, true]) {
      const root = await makeTempDir('chora-gc-race-');
      const staging = path.join(rootPaths(root).archive, 'ffff6666.terminating-1700000000000-cafef00d');
      const leftover = path.join(rootPaths(root).archive, 'ffff6666.terminating-1600000000000-cafef00d');
      // A leftover staging without protected files, from an end of the same task that died long ago.
      await fs.mkdir(path.join(leftover, 'context'), { recursive: true });
      // A new end --execute of the task takes its workspace lock, creates its own staging and moves protected files into
      // it after gc has listed the sentinels and read the locks.
      afterLockRead.step = async () => {
        const locks = path.join(hookStore(root), 'workspace-locks');
        await fs.mkdir(locks, { recursive: true });
        await fs.writeFile(
          path.join(locks, 'end.json'),
          JSON.stringify({ id: 'end', taskId: 'ffff6666', runId: null, pid: process.pid, createdAt: new Date().toISOString() })
        );
        await fs.mkdir(path.join(staging, 'protected-untracked', 'repo-a'), { recursive: true });
      };

      const result = await reapTerminating(root, { deleteProtected });
      expect(afterLockRead.step).toBeNull();
      // The leftover, which no end writes into, goes; the new end's staging was not listed and is untouched.
      expect(result).toEqual({ reaped: [leftover], skipped: [] });
      await expect(fs.access(path.join(staging, 'protected-untracked', 'repo-a'))).resolves.toBeUndefined();
      // The next gc finds it, and leaves it while that end holds its lock.
      expect(await reapTerminating(root, { deleteProtected })).toMatchObject({
        reaped: [],
        skipped: [{ path: staging, kind: 'archive-staging', reason: 'task-locked', taskId: 'ffff6666' }]
      });
    }
  });
});
