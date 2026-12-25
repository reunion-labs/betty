import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnHandoff, type HandoffOptions } from './shell.js';
import { makeTempDir } from './testing/index.js';

const OPTIONS: HandoffOptions = { waitMs: 10_000, stderrTailChars: 2_000 };

// The content of a file a background process writes, or null when it has not
// been written within the deadline.
async function waitForFile(file: string, deadlineMs = 5_000): Promise<string | null> {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    const content = await fs.readFile(file, 'utf8').catch(() => '');
    if (content.endsWith('\n')) {
      return content;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

// Process groups a test leaves behind: the helper is detached, so it leads its
// own group, and what it started in the background stays in that group.
const groups: number[] = [];
afterEach(() => {
  for (const pgid of groups.splice(0)) {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // The group has already exited.
    }
  }
});

describe('spawnHandoff', () => {
  it('returns the exit status and a bounded stderr tail, in the given cwd', async () => {
    const cwd = await makeTempDir('chora-handoff-cwd-');
    const outcome = await spawnHandoff(process.execPath, ['-e', "process.stderr.write(process.cwd() + 'x'.repeat(5000) + 'END'); process.exit(3)"], { ...OPTIONS, cwd });
    expect(outcome.exit).toMatchObject({ status: 3, signal: null });
    expect(outcome.exit?.stderrTail).toHaveLength(2_000);
    expect(outcome.exit?.stderrTail.endsWith('END')).toBe(true);
    expect(typeof outcome.pid).toBe('number');
    const where = await spawnHandoff(process.execPath, ['-e', 'process.stderr.write(process.cwd()); process.exit(1)'], { ...OPTIONS, cwd });
    expect(where.exit?.stderrTail).toBe(await fs.realpath(cwd));
  });

  it('reports a signalled exit', async () => {
    const outcome = await spawnHandoff(process.execPath, ['-e', "process.kill(process.pid, 'SIGTERM')"], OPTIONS);
    expect(outcome.exit).toEqual({ status: null, signal: 'SIGTERM', stderrTail: '' });
  });

  // The stream `close` waits for every process holding the pipe; a helper's exit
  // must be seen even when what it started keeps its stderr open. The waits are
  // shorter than the background sleep, so a close-based wait would give up with
  // `exit: null` instead.
  it('reports the exit of a helper that fails while a process it started still holds its stderr', async () => {
    const outcome = await spawnHandoff('/bin/sh', ['-c', "printf 'denied\\n' >&2; sleep 30 & exit 1"], { ...OPTIONS, waitMs: 3_000 });
    groups.push(outcome.pid);
    expect(outcome.exit).toEqual({ status: 1, signal: null, stderrTail: 'denied' });
  });

  it('returns at the exit, not after the full wait, when a successful helper leaves its stderr held open', async () => {
    const outcome = await spawnHandoff('/bin/sh', ['-c', 'sleep 30 & exit 0'], { ...OPTIONS, waitMs: 3_000 });
    groups.push(outcome.pid);
    expect(outcome.exit).toEqual({ status: 0, signal: null, stderrTail: '' });
  });

  // What the helper started can outlive this CLI. Its stderr must stay writable
  // after the call returns: on a pipe whose read end is gone, its next write
  // would kill it with SIGPIPE.
  it('leaves stderr writable for a process the helper started, after the call returns', async () => {
    const dir = await makeTempDir('chora-handoff-late-');
    const marker = path.join(dir, 'survived');
    const outcome = await spawnHandoff('/bin/sh', ['-c', `(sleep 1; echo late-warning >&2; echo survived > '${marker}') & exit 0`], OPTIONS);
    groups.push(outcome.pid);
    expect(outcome.exit).toEqual({ status: 0, signal: null, stderrTail: '' });
    await expect(waitForFile(marker)).resolves.toBe('survived\n');
  });

  it('leaves stderr writable for a helper still running when the wait ends', async () => {
    const dir = await makeTempDir('chora-handoff-late-');
    const marker = path.join(dir, 'survived');
    const outcome = await spawnHandoff('/bin/sh', ['-c', `sleep 1; echo late-warning >&2; echo survived > '${marker}'`], { ...OPTIONS, waitMs: 100 });
    groups.push(outcome.pid);
    expect(outcome.exit).toBeNull();
    await expect(waitForFile(marker)).resolves.toBe('survived\n');
  });

  it('stops waiting for a helper that keeps running and leaves it running', async () => {
    const outcome = await spawnHandoff(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { ...OPTIONS, waitMs: 50 });
    groups.push(outcome.pid);
    expect(outcome.exit).toBeNull();
    // Still alive: signal 0 only checks that the process exists.
    expect(() => process.kill(outcome.pid, 0)).not.toThrow();
  });

  it('rejects when the helper cannot be started', async () => {
    await expect(spawnHandoff('/nonexistent/chora-handoff-helper', [], OPTIONS)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('the stderr file', () => {
    const savedTmpdir = process.env.TMPDIR;
    afterEach(() => {
      vi.restoreAllMocks();
      if (savedTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = savedTmpdir;
      }
    });

    it('is removed once the helper has exited or the wait has ended', async () => {
      const tmp = await makeTempDir('chora-handoff-tmp-');
      process.env.TMPDIR = tmp;
      const exited = await spawnHandoff('/bin/sh', ['-c', "printf 'warning\\n' >&2; exit 0"], OPTIONS);
      expect(exited.exit).toEqual({ status: 0, signal: null, stderrTail: 'warning' });
      expect(await fs.readdir(tmp)).toEqual([]);
      const running = await spawnHandoff(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { ...OPTIONS, waitMs: 50 });
      groups.push(running.pid);
      expect(running.exit).toBeNull();
      expect(await fs.readdir(tmp)).toEqual([]);
    });

    it('falls back to discarding stderr when the temporary directory cannot hold it', async () => {
      const tmp = await makeTempDir('chora-handoff-tmp-');
      process.env.TMPDIR = path.join(tmp, 'missing');
      const outcome = await spawnHandoff('/bin/sh', ['-c', "printf 'warning\\n' >&2; exit 2"], OPTIONS);
      expect(outcome.exit).toEqual({ status: 2, signal: null, stderrTail: '' });
    });

    it('falls back to discarding stderr, and removes its directory, when it cannot be opened', async () => {
      const tmp = await makeTempDir('chora-handoff-tmp-');
      process.env.TMPDIR = tmp;
      const openSync = fsSync.openSync;
      vi.spyOn(fsSync, 'openSync').mockImplementation((file, ...rest) => {
        if (String(file).startsWith(tmp)) {
          throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
        }
        return openSync(file, ...rest);
      });
      const outcome = await spawnHandoff('/bin/sh', ['-c', "printf 'warning\\n' >&2; exit 2"], OPTIONS);
      expect(outcome.exit).toEqual({ status: 2, signal: null, stderrTail: '' });
      expect(await fs.readdir(tmp)).toEqual([]);
    });
  });
});
