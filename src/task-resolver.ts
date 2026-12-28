import path from 'node:path';
import fs from 'node:fs/promises';
import { taskNotFoundError } from './archived-tasks.js';
import { SUBCODES, subcodeDetails } from './error-subcodes.js';
import { configError } from './errors.js';
import { exists } from './fsutil.js';
import { readManifestIf } from './manifest.js';
import { rootPaths } from './paths.js';

const SUBSTRING_MIN_LENGTH = 3;

export async function resolveTask(root: string, input: string): Promise<string> {
  const trimmed = input.trim();
  if (!trimmed) {
    throw configError('Task argument is required.', 'Pass a task name or task root path.', { input });
  }
  const tasksDir = rootPaths(root).tasks;
  const byName = path.join(tasksDir, trimmed);
  if (await exists(path.join(byName, 'context', 'manifest.yaml'))) {
    return byName;
  }
  const direct = path.resolve(trimmed);
  if (await exists(path.join(direct, 'context', 'manifest.yaml'))) {
    return direct;
  }
  if (!(await exists(tasksDir))) {
    throw await taskNotFoundError(root, trimmed, 'Pass the full task directory name.', { input: trimmed });
  }
  const identityMatches: string[] = [];
  const substringMatches: string[] = [];
  for (const entry of await fs.readdir(tasksDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.includes('.terminating-')) {
      continue;
    }
    const taskRoot = path.join(tasksDir, entry.name);
    if (!(await exists(path.join(taskRoot, 'context', 'manifest.yaml')))) {
      continue;
    }
    if (entry.name.includes(trimmed)) {
      substringMatches.push(taskRoot);
    }
    try {
      if (await readManifestIf(taskRoot, (task) => task.slug === trimmed || task.id === trimmed)) {
        identityMatches.push(taskRoot);
      }
    } catch {
      // Exact directory and direct-path resolution intentionally remain usable
      // for doctor/status diagnostics when a manifest is malformed. A malformed
      // candidate cannot establish a manifest identity, but keeps its legacy
      // directory-substring fallback behavior.
    }
  }
  if (identityMatches.length === 1) {
    return identityMatches[0];
  }
  if (identityMatches.length > 1) {
    throw configError(`Ambiguous task: ${trimmed}`, 'Pass the full task directory name.', { matches: identityMatches, ...subcodeDetails(SUBCODES.taskAmbiguous, false) });
  }
  if (
    trimmed.length < SUBSTRING_MIN_LENGTH ||
    trimmed.includes('/') ||
    trimmed.includes(path.sep) ||
    trimmed.startsWith('.')
  ) {
    throw await taskNotFoundError(root, trimmed, 'Pass the full task directory name.', { input: trimmed });
  }
  if (substringMatches.length === 1) {
    return substringMatches[0];
  }
  if (substringMatches.length === 0) {
    throw await taskNotFoundError(root, trimmed, 'Pass the full task directory name.', { input: trimmed });
  }
  throw configError(`Ambiguous task: ${trimmed}`, 'Pass the full task directory name.', { matches: substringMatches, ...subcodeDetails(SUBCODES.taskAmbiguous, false) });
}
