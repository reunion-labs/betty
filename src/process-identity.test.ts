// Which process a recorded PID means. The facts come from a made-up /proc, so that every case can be told on any
// platform; the last test reads the real one.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { comparedToRecorded, processIdentity, type ProcessIdentity } from './process-identity.js';

const BOOT = '8e2b5c1a-0f4d-4a7e-9a51-3c6d2e1f0b7a';
const IDENTITY: ProcessIdentity = { host: 'this-host', bootId: BOOT, pidNamespace: 'pid:[4026531836]', startTicks: '4711' };
// Field 22 is the start time; the command name before it has what separates the fields.
const stat = (pid: number, ticks: string) => `${pid} (a) b (c d)) S ${Array.from({ length: 18 }, (_, index) => index).join(' ')} ${ticks} 0 0\n`;

let proc: Record<string, string>;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(() => {
  proc = { '/proc/self': String(process.pid), '/proc/self/ns/pid': IDENTITY.pidNamespace, '/proc/sys/kernel/random/boot_id': `${BOOT}\n`, '/proc/42/stat': stat(42, '4711') };
  Object.defineProperty(process, 'platform', { value: 'linux' });
});
afterEach(() => { vi.restoreAllMocks(); Object.defineProperty(process, 'platform', platform); });

function madeUp(): void {
  const read = (file: unknown): never => {
    const text = proc[String(file)];
    if (text === undefined) throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
    return text as never;
  };
  vi.spyOn(fs, 'readFileSync').mockImplementation(read);
  vi.spyOn(fs, 'readlinkSync').mockImplementation(read);
  vi.spyOn(os, 'hostname').mockReturnValue('this-host');
}

describe('the identity of a process', () => {
  it('has the start time from after the command name, which can contain anything', () => {
    madeUp();
    expect(processIdentity(42)).toEqual(IDENTITY);
  });

  it('is left out as a whole when any part of it is not known', () => {
    madeUp();
    for (const [file, text] of [['/proc/42/stat', undefined], ['/proc/42/stat', '42 (cut) S 1'], ['/proc/sys/kernel/random/boot_id', undefined],
      ['/proc/self/ns/pid', undefined], ['/proc/self', undefined], ['/proc/self', '1']] as const) {
      const kept = proc[file]!;
      if (text === undefined) delete proc[file]; else proc[file] = text;
      expect(processIdentity(42), `${file}: ${text}`).toBeUndefined();
      proc[file] = kept;
    }
    expect(processIdentity(42)).toEqual(IDENTITY);
  });

  it('is only taken on Linux', () => {
    madeUp();
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    expect(processIdentity(42)).toBeUndefined();
  });
});

describe('the process that has a recorded PID now', () => {
  it('is another one when it started at another time or in another boot', () => {
    madeUp();
    expect(comparedToRecorded(42, IDENTITY)).toBe('same');
    expect(comparedToRecorded(42, { ...IDENTITY, startTicks: '4710' })).toBe('other');
    expect(comparedToRecorded(42, { ...IDENTITY, bootId: 'c0ffee00-1111-4222-8333-444455556666' })).toBe('other');
  });

  it('cannot be told without a record of this host and PID namespace, or when it cannot be looked at', () => {
    madeUp();
    expect(comparedToRecorded(42, undefined)).toBe('unknown');
    expect(comparedToRecorded(42, { ...IDENTITY, host: 'other-host', startTicks: '1' })).toBe('unknown');
    expect(comparedToRecorded(42, { ...IDENTITY, pidNamespace: 'pid:[4026532999]', startTicks: '1' })).toBe('unknown');
    expect(comparedToRecorded(43, { ...IDENTITY, startTicks: '1' })).toBe('unknown');
  });
});

it.runIf(platform.value === 'linux')('tells real processes apart, and gives the same answer each time', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const own = processIdentity(process.pid)!, other = processIdentity(child.pid!)!;
    expect(own).toEqual({ host: os.hostname(), bootId: expect.any(String), pidNamespace: expect.stringMatching(/^pid:\[\d+\]$/), startTicks: expect.stringMatching(/^\d+$/) });
    expect(processIdentity(process.pid)).toEqual(own);
    expect(Number(other.startTicks)).toBeGreaterThan(Number(own.startTicks));
    expect(comparedToRecorded(child.pid!, other)).toBe('same');
    expect(comparedToRecorded(child.pid!, own)).toBe('other');
  } finally {
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
  }
});
