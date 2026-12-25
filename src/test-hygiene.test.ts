import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = path.dirname(fileURLToPath(import.meta.url));

// Test files that create a directory in the system temporary directory themselves, and why.
const ALLOWED = new Set([
  // Tests how the shared setup treats a temporary directory behind a symlink, so it makes its own and removes it.
  'testing/isolate-config.test.ts',
  // This file: its synthetic samples contain the calls it forbids.
  'test-hygiene.test.ts'
]);

/**
 * The raw `mkdtemp` and `mkdtempSync` calls that build their path from the system temporary directory; `files` maps a
 * path to its text. A directory made this way is never removed by the shared setup file, and a full run leaves
 * hundreds of them (with Git repositories in them) in `/tmp`: a test makes it with `makeTempDir` or `makeTempDirSync`
 * of `testing/index.ts`, which the setup file removes in the `afterAll` of the test file. A call counts when `tmpdir`
 * appears in its arguments, however many lines they take; one inside a directory the test already has does not.
 */
function rawTemporaryDirectories(files: Record<string, string>): string[] {
  const found: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    for (const match of text.matchAll(/\bmkdtemp(?:Sync)?\s*\(/g)) {
      let depth = 1;
      let end = match.index + match[0].length;
      for (; end < text.length && depth > 0; end++) depth += text[end] === '(' ? 1 : text[end] === ')' ? -1 : 0;
      if (/\btmpdir\b/.test(text.slice(match.index, end))) found.push(`${file}:${text.slice(0, match.index).split('\n').length}`);
    }
  }
  return found;
}

describe('temporary directories in tests', () => {
  it('flags a raw mkdtemp under the system temporary directory, in either form, however it is imported and over several lines', () => {
    const files = {
      'a.test.ts': "const root = await fs.mkdtemp(path.join(os.tmpdir(), 'betty-a-'));\nconst ok = await makeTempDir('betty-b-');",
      'b.test.ts': "const sync = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), `x-${n}`)));",
      'c.test.ts': "const inside = fs.mkdtempSync(path.join(work, 'run-')), other = os.tmpdir();\nconst ok = makeTempDirSync('betty-c-');",
      'd.ts': "const base = await fs.mkdtemp(\n  path.join(\n    os.tmpdir(),\n    'betty-d-'\n  )\n);",
      'e.ts': 'const unclosed = fs.mkdtemp(path.join(os.tmpdir()'
    };
    expect(rawTemporaryDirectories(files)).toEqual(['a.test.ts:1', 'b.test.ts:1', 'd.ts:1', 'e.ts:1']);
  });

  it('is not used by any test file or test support of the core: they make temporary directories with makeTempDir or makeTempDirSync', () => {
    const scanned = (fs.readdirSync(src, { recursive: true }) as string[])
      .map((file) => file.split(path.sep).join('/'))
      .filter((file) => (file.endsWith('.test.ts') || (file.startsWith('test-support/') && file.endsWith('.ts'))) && !ALLOWED.has(file));
    expect(scanned.length).toBeGreaterThan(100);
    expect(scanned).toContain('test-support/repo-session-examples.ts');
    const files = Object.fromEntries(scanned.map((file) => [file, fs.readFileSync(path.join(src, file), 'utf8')]));
    expect(rawTemporaryDirectories(files), 'make the directory with makeTempDir or makeTempDirSync of testing/index.ts, or add the file to ALLOWED with the reason').toEqual([]);
  });
});
