// A failure that is not a CliError while an entry is built (nothing the manifest reader raises today) is reported like an unreadable manifest.
import fs from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initRoot } from './init.js';
import { listTasks, startTask } from './task.js';
import { listSelectedTasks } from './task-list.js';
import { exists } from './fsutil.js';
import { makeTempDir, removeTemporaries } from './testing/index.js';

// The setup file has already loaded the core; reset the module cache so that the mock below applies to it.
const drift = vi.hoisted(() => {
  vi.resetModules();
  return { name: '', ended: '' };
});

vi.mock('./manifest.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./manifest.js')>();
  return {
    ...original,
    readManifest: async (taskRoot: string) => {
      if (drift.name && taskRoot.includes(drift.name)) throw new Error('entry drifted');
      // What an end --execute does between the listing of the directory and the reading of its manifest.
      if (drift.ended && taskRoot.includes(drift.ended)) await fs.rename(taskRoot, `${taskRoot}.terminating-1-x`);
      return original.readManifest(taskRoot);
    }
  };
});

let root = '';

beforeEach(async () => {
  root = await makeTempDir('betty-ls-entry-');
  await initRoot(root);
});

afterEach(async () => {
  drift.name = '';
  drift.ended = '';
  await removeTemporaries();
});

it('lists a task whose entry fails with a plain Error as { name, root, error } with UNEXPECTED_ERROR, and keeps listTasks failing', async () => {
  await startTask(root, 'fine', [], {});
  await startTask(root, 'drifted', [], {});
  drift.name = 'drifted';
  const entries = await listSelectedTasks(root);
  expect(entries).toHaveLength(2);
  expect(entries.find((entry) => entry.slug === 'fine')).toBeDefined();
  const failed = entries.find((entry) => entry.error);
  expect(failed).toMatchObject({ name: expect.stringContaining('drifted'), root: expect.stringContaining('drifted'), error: { code: 'UNEXPECTED_ERROR', message: 'entry drifted' } });
  expect(Object.keys(failed ?? {}).sort()).toEqual(['error', 'name', 'root']);
  await expect(listTasks(root)).rejects.toThrow('entry drifted');
});

it('leaves out a task whose root an end --execute renamed after its directory was listed, instead of listing it as unreadable', async () => {
  await startTask(root, 'fine', [], {});
  const ended = (await startTask(root, 'ended', [], {})).taskRoot as string;
  drift.ended = 'task-ended-';
  const entries = await listSelectedTasks(root);
  expect(entries.map((entry) => entry.slug)).toEqual(['fine']);
  expect(entries.some((entry) => entry.error)).toBe(false);
  // The task root is where that end put it; ls touched nothing.
  expect(await exists(ended)).toBe(false);
  expect(await exists(`${ended}.terminating-1-x`)).toBe(true);
});
