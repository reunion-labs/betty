// Which process a recorded PID means. A PID alone says that some process has it now, not that it is still the one that
// was recorded: after a restart, or once PIDs wrap around, another process can have it.
import fs from 'node:fs';
import os from 'node:os';
import { run } from './shell.js';

const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// An identifier that changes on every boot: the kernel's random boot ID on Linux,
// the boot session UUID on macOS; undefined where neither can be read. A wall-clock
// start time is not used, because the clock can move after boot.
export function currentBootId(): string | undefined {
  try {
    const value = process.platform === 'darwin'
      ? run('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { allowFailure: true, timeoutMs: 2000 }).stdout
      : fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');
    return BOOT_ID.test(value.trim()) ? value.trim() : undefined;
  } catch { return undefined; }
}
// The PID namespace of this process on Linux (`pid:[4026531836]`); undefined where
// /proc does not say. Containers that share the host network (and so its host name)
// but not its PIDs differ here.
export function currentPidNamespace(): string | undefined {
  try { return fs.readlinkSync('/proc/self/ns/pid'); } catch { return undefined; }
}
// Whether a PID recorded with this host and PID namespace means anything here. A
// directory can be shared with another host or kernel (a network home, a container
// that mounts it), or with a container that has this host's name but its own PID
// namespace, whose PIDs and boot IDs prove nothing. Only an owner that recorded
// this host is local. One that recorded no host is not: an earlier release wrote it
// (or a process that could not read its host name), and it may still run on such a
// host or in such a container. Of this host's owners, one that recorded another PID
// namespace (or one this process cannot read to compare) is not local either; one
// that recorded none (macOS, or /proc unreadable when it was written) is.
export function localOwner(owner: { host?: unknown; pidNamespace?: unknown }): boolean {
  if (typeof owner.host !== 'string' || owner.host !== os.hostname()) return false;
  return typeof owner.pidNamespace !== 'string' || owner.pidNamespace === currentPidNamespace();
}

/** What the Hook records keep beside a PID. Linux only: elsewhere, and where /proc does not give all of it, there is none. */
export interface ProcessIdentity {
  host: string;
  bootId: string;
  pidNamespace: string;
  /** When the process started, in clock ticks since boot, as /proc/<pid>/stat has it. */
  startTicks: string;
}

/** The identity of a process that runs here and now, or undefined where it cannot be told. */
export function processIdentity(pid: number): ProcessIdentity | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    // A /proc of another PID namespace shows other processes under these PIDs.
    if (fs.readlinkSync('/proc/self') !== String(process.pid)) return undefined;
    // The second field is the command name in parentheses, which may itself have spaces and parentheses. The start time
    // is field 22, so the 20th after it.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const startTicks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const host = os.hostname(), bootId = currentBootId(), pidNamespace = currentPidNamespace();
    return host && bootId && pidNamespace && startTicks ? { host, bootId, pidNamespace, startTicks } : undefined;
  } catch { return undefined; }
}

/**
 * Whether the process that has `pid` now is the recorded one: `same` or `other` when that is certain, and `unknown`
 * without a recorded identity, with one of another host or PID namespace, and where the process cannot be looked at. An
 * `unknown` one must be judged by its PID alone, so that a live process is never taken for one that has exited.
 */
export function comparedToRecorded(pid: number, recorded: ProcessIdentity | undefined): 'same' | 'other' | 'unknown' {
  if (!recorded || !localOwner(recorded)) return 'unknown';
  const current = processIdentity(pid);
  if (!current) return 'unknown';
  return current.bootId === recorded.bootId && current.startTicks === recorded.startTicks ? 'same' : 'other';
}
