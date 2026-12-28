import fs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { SUBCODES, subcodeDetails } from './error-subcodes.js';

const contract = await fs.readFile(new URL('../docs/cli-contract.md', import.meta.url), 'utf8');

describe('error subcodes', () => {
  // A published value is a promise: this list only grows.
  it('keeps every published value', () => {
    expect(Object.values(SUBCODES)).toEqual([
      'task-not-found', 'task-archived', 'task-ambiguous', 'lock-held', 'hook-running', 'unknown-command', 'unknown-option',
      'unsupported-file-version', 'unknown-key'
    ]);
  });

  it('are lower-case words joined with dashes, each listed in the contract table', () => {
    const section = contract.slice(contract.indexOf('### Subcodes'), contract.indexOf('## Installation updates'));
    const listed = [...section.matchAll(/^\| `([^`.]+)` \|/gm)].map((match) => match[1]);
    expect(listed.sort()).toEqual(Object.values(SUBCODES).sort());
    for (const value of listed) expect(value).toMatch(/^[a-z]+(-[a-z]+)*$/);
  });

  it('come with whether another try may succeed', () => {
    expect(subcodeDetails(SUBCODES.lockHeld, true)).toEqual({ subcode: 'lock-held', retryable: true });
  });
});
