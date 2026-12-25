import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../index.js';
import { initRoot } from '../init.js';
import { makeTempDir } from '../testing/index.js';

let root: string;
let config: string;

beforeEach(async () => {
  const base = await makeTempDir('chora-hooks-status-');
  root = path.join(base, 'root');
  config = path.join(base, 'config');
  await fs.mkdir(config);
  vi.stubEnv('CHORA_CONFIG_HOME', config);
  await initRoot(root);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function cli(...args: string[]): Promise<{ code: number; data: any; error: any }> {
  const out: string[] = [];
  const err: string[] = [];
  let code = 0;
  await runCli(['node', 'chora', '--no-auto-update', '--root', root, '--json', ...args], {
    stdout: (value) => out.push(value), stderr: (value) => err.push(value), setExitCode: (value) => { code = value; }
  });
  return { code, data: out.length ? JSON.parse(out.join('\n')).data : null, error: err.length ? JSON.parse(err.join('\n')).error : null };
}

// A repository-free task runs only global Hooks: one that exits 0 gives the task a recorded run.
async function startWithGlobalHook(slug: string): Promise<{ id: string; name: string }> {
  await fs.writeFile(path.join(config, 'hook.mjs'), 'process.exit(0);\n');
  await fs.writeFile(path.join(config, 'hooks.json'), JSON.stringify({
    schema_version: 1, hooks: [{ id: 'global', enabled: true, events: ['workspace.create.after'], script: 'hook.mjs', interpreter: process.execPath }]
  }));
  const started = await cli('start', slug);
  expect(started.code).toBe(0);
  return { id: started.data.task.id, name: path.basename(started.data.taskRoot) };
}

describe('hooks status', () => {
  it('lists the runs of a task by its manifest id with --task-id, and by any task selector with --task', async () => {
    const task = await startWithGlobalHook('hooked');
    const byId = await cli('hooks', 'status', '--task-id', task.id);
    expect(byId.data.runs).toEqual([expect.objectContaining({ taskId: task.id, hookId: 'global' })]);
    expect(byId.data).toEqual({ runs: byId.data.runs, readiness: 'unverified' });
    for (const selector of ['hooked', task.name, task.id]) {
      expect((await cli('hooks', 'status', '--task', selector)).data).toEqual(byId.data);
    }
    expect((await cli('hooks', 'status')).data.runs).toEqual(byId.data.runs);
    expect((await cli('hooks', 'status', '--task', 'no-such-task')).error.code).toBe('CONFIG_ERROR');
  });

  it('warns when --task-id gets a slug or directory name of an active task instead of answering as if no Hook ran', async () => {
    const task = await startWithGlobalHook('hooked');
    for (const selector of ['hooked', task.name]) {
      const result = await cli('hooks', 'status', '--task-id', selector);
      expect(result.code).toBe(0);
      expect(result.data).toEqual({
        runs: [],
        readiness: 'unverified',
        resolvedTaskId: task.id,
        warning: `No Hook run has the task id ${selector}, which names the active task whose manifest id is ${task.id}. --task-id takes the manifest id: use --task-id ${task.id}, or --task ${selector}.`
      });
    }
    // Nothing to resolve, or the manifest id of a task without runs: an empty list as before.
    expect((await cli('hooks', 'status', '--task-id', 'no-such-task')).data).toEqual({ runs: [], readiness: 'unverified' });
    await fs.rm(path.join(config, 'hooks.json'));
    const quiet = await cli('start', 'quiet');
    expect((await cli('hooks', 'status', '--task-id', quiet.data.task.id)).data).toEqual({ runs: [], readiness: 'unverified' });
  });

  it('takes one of a run id, --task-id and --task', async () => {
    expect((await cli('hooks', 'status', 'run-1', '--task-id', 'x')).error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Choose a run ID or --task-id.' });
    for (const args of [['run-1', '--task', 'x'], ['--task-id', 'x', '--task', 'y']]) {
      expect((await cli('hooks', 'status', ...args)).error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Choose one of a run ID, --task-id or --task.' });
    }
  });
});
