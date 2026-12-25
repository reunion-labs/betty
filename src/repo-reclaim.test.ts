import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyReclaim, isReclaimDeleteArtifact, submodulePath, submoduleRepositories } from './repo-reclaim.js';
import { git } from './shell.js';
import { makeTempDir } from './testing/index.js';

// end and remove-repo both classify a checkout's untracked ('??') and ignored ('!!') entries with classifyReclaim.
const DEPENDENCY_PATHS = [
  'node_modules/',
  'packages/a/node_modules/pkg/index.js',
  '.next/',
  '.turbo/',
  '.venv/',
  'venv/lib/python3.11/site-packages/x.py',
  'lib/dist-packages/',
  '.gradle/',
  '.pnpm-store/',
  '.parcel-cache/',
  'common/temp/',
  'common/temp/pnpm-lock.yaml',
  '.rush/temp/shrinkwrap.yaml',
  'dist/node_modules/'
];
const BUILD_PATHS = ['dist/', 'packages/a/dist/', 'build/webpack.cdn.conf.js', 'build/ci/', 'target/', 'coverage/lcov.info', '.rush-temp/', '.cache/'];

describe('classifyReclaim', () => {
  it.each(DEPENDENCY_PATHS)('deletes the dependency or cache path %s whether Git ignores it or not', (filePath) => {
    expect(classifyReclaim('??', filePath)).toBe('delete');
    expect(classifyReclaim('!!', filePath)).toBe('delete');
    expect(isReclaimDeleteArtifact(filePath)).toBe(true);
  });

  it.each(BUILD_PATHS)('archives the untracked build-output path %s as unsaved work and deletes it when Git ignores it', (filePath) => {
    expect(classifyReclaim('??', filePath)).toBe('archive');
    expect(classifyReclaim('!!', filePath)).toBe('delete');
    expect(isReclaimDeleteArtifact(filePath)).toBe(true);
  });

  it('keeps the protected patterns for ignored entries, except under a dependency, cache or build-output name', () => {
    expect(classifyReclaim('!!', '.env.local')).toBe('archive');
    expect(classifyReclaim('!!', 'secrets/')).toBe('delete');
    expect(classifyReclaim('!!', 'dist/.env')).toBe('delete');
    expect(classifyReclaim('!!', 'node_modules/p/.env')).toBe('delete');
    expect(classifyReclaim('??', 'dist/.env')).toBe('archive');
    expect(classifyReclaim('??', 'node_modules/p/.env')).toBe('delete');
    expect(classifyReclaim('??', 'scratch.txt')).toBe('archive');
    // A segment only counts as a whole name, and a pair only as adjacent segments.
    expect(classifyReclaim('??', 'distribution/x.js')).toBe('archive');
    expect(classifyReclaim('??', 'common/src/temp/x.js')).toBe('archive');
    expect(isReclaimDeleteArtifact('src/temp/x.js')).toBe(false);
  });
});

describe('submodulePath', () => {
  const sha = 'ea18497931757c752340d7e6a2981d5a6cdc7465';
  it.each([
    [` ${sha} libs/sub (heads/main)`, 'libs/sub'],
    [`+${sha} libs/my sub (heads/main-1-g3d71518)`, 'libs/my sub'],
    [`U${sha} vendor/x`, 'vendor/x'],
    [` ${sha} nested/a/b (v1.2.0)`, 'nested/a/b']
  ])('reads the path of %j', (line, expected) => {
    expect(submodulePath(line)).toBe(expected);
  });
});

describe('submoduleRepositories', () => {
  const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];
  // Submodules come from local paths here, which Git refuses by default.
  const allowFile = ['-c', 'protocol.file.allow=always'];
  async function repository(dir: string): Promise<string> {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'README.md'), `# ${path.basename(dir)}\n`);
    git(['init', '-q', '-b', 'main'], dir);
    git(['add', '-A'], dir);
    git([...identity, 'commit', '-q', '-m', 'init'], dir);
    return dir;
  }

  // Git reads a path after `--` as a pattern: `x?` also matches the unregistered gitlink `x-`, which sorts before it, and
  // `git submodule status` stops there before it prints `x?` and the submodules nested in it. Each pattern character
  // has its case: the unregistered gitlink sorts before the registered path, as the failing run needs.
  it.each([
    ['?', 'x?', 'x-'],
    ['*', 'x*', 'x!'],
    ['[', 'x[1]', 'x1']
  ])('reads a registered path with %s literally, and lists the submodules nested in it', async (_character, registered, unregistered) => {
    const base = await makeTempDir('chora-submodule-pathspec-');
    const nested = await repository(path.join(base, 'nested'));
    const library = await repository(path.join(base, 'library'));
    git([...allowFile, 'submodule', 'add', '--quiet', nested, 'n'], library);
    git([...identity, 'commit', '-q', '-m', 'add n'], library);
    const checkout = await repository(path.join(base, 'super'));
    await repository(path.join(checkout, 'a-embedded'));
    git(['add', 'a-embedded'], checkout);
    git([...allowFile, 'submodule', 'add', '--quiet', library, registered], checkout);
    await repository(path.join(checkout, unregistered));
    git(['add', unregistered], checkout);
    git([...identity, 'commit', '-q', '-m', 'gitlinks'], checkout);
    git([...allowFile, 'submodule', 'update', '--init', '--recursive', '--quiet', '--', `:(literal)${registered}`], checkout);
    // The reviewer's reproduction: the pattern fails on the unregistered gitlink, the literal path does not.
    expect(git(['submodule', 'status', '--recursive', '--', registered], checkout, true).stderr).toContain(`no submodule mapping found in .gitmodules for path '${unregistered}'`);

    const found = submoduleRepositories(checkout);
    expect(found.error).toBeNull();
    expect(found.unregistered).toEqual(['a-embedded', unregistered]);
    expect(found.paths).toEqual(['a-embedded', unregistered, registered, `${registered}/n`]);
    expect(found.entries.slice(0, 2)).toEqual(['a-embedded', unregistered]);
    expect(submodulePath(found.entries[2]!)).toBe(registered);
    expect(found.entries[2]).toMatch(/^.[0-9a-f]{40} /);
    expect(submodulePath(found.entries[3]!)).toBe(`${registered}/n`);
    expect(found.entries[3]).toMatch(/^.[0-9a-f]{40} /);
  });
});
