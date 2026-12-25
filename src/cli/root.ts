import type { Command } from 'commander';
import { guardedRoot } from '../paths.js';

// The one way a command gets its root: resolved and refused when it belongs to another product, before anything is read or written.
export function rootFrom(program: Command): string {
  return guardedRoot(program.optsWithGlobals().root as string | undefined);
}
