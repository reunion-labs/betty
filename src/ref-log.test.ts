// How a log is read that Git cannot be asked for. Git itself says which lines it reads.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { commitDigits, linePattern, readRefLog } from './ref-log.js';
import { externalTimeout } from './testing/external-timeout.js';
import { git, makeTempDir } from './testing/index.js';

const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((digit) => digit.repeat(40)) as [string, string, string, string];
const none = '0'.repeat(40);
const line = (before: string, sha: string, message = 'commit: x') => `${before} ${sha} Fixture <fixture@example.local> 1700000000 +0000\t${message}`;

let file: string;
beforeEach(async () => {
  file = path.join(await makeTempDir('betty-ref-log-'), 'log');
});
const read = (text: string, digits = 40) => {
  writeFileSync(file, text, 'latin1');
  return readRefLog(file, digits);
};
const pairs = (text: string) => read(text).lines.map((one) => one.pairs);

describe('a log', () => {
  it('has the commits of its lines, the oldest first', () => {
    expect(read(`${line(none, a, 'branch: Created')}\n${line(a, b, `revert ${c}, not ${d}`)}\n`)).toEqual({
      lines: [
        { before: none, entry: { sha: a, message: 'branch: Created' }, read: true, pairs: [[none, a]], named: [none, a] },
        { before: a, entry: { sha: b, message: `revert ${c}, not ${d}` }, read: true, pairs: [[a, b]], named: [a, b] }
      ],
      ended: true,
      whole: true,
      last: { sha: b, more: false }
    });
    expect(read('')).toEqual({ lines: [], ended: true, whole: false, last: null });
  });

  it('has more than one pair in lines that ran together', () => {
    const cut = (length: number) => line(a, b).slice(0, length);
    // After both commits, in the name, and without an end.
    for (const length of [82, 90, 200]) expect(pairs(`${cut(length)}${line(b, c)}\n`)).toEqual([[[a, b], [b, c]]]);
    // After the first commit the next line says where it led.
    expect(pairs(`${cut(41)}${line(b, c)}\n`)).toEqual([[[a, b], [b, c]]]);
    // In a commit: only the second line is left, and that the first one was there.
    for (const length of [20, 24, 60]) expect(read(`${cut(length)}${line(b, c)}\n`)).toMatchObject({ lines: [{ entry: null, read: false, pairs: [[b, c]] }], whole: false });
    expect(pairs(`${line(a, b)}${cut(90)}${line(b, d)}\n`)).toEqual([[[a, b], [a, b], [b, d]]]);
  });

  // A second or two, or the better part of an hour when a run is tried from each of its commits at each length: which of the two
  // it is does not depend on how fast the machine is. The context is there to stop it: nothing else ends a regular expression.
  it('is read soon when thousands of commits stand next to each other in a line', () => {
    const many = Array.from({ length: 3000 }, (_, index) => index.toString(16).padStart(40, 'a'));
    const limit = externalTimeout(40_000);
    const { lines } = runInNewContext('read()', { read: () => read(`${line(a, b, `squash ${many.join(' ')}`)}\n${many.join(' ')}\n`) }, { timeout: limit }) as ReturnType<typeof read>;
    expect(lines.map(({ named }) => named.length)).toEqual([3002, 3000]);
  }, externalTimeout(60_000));

  it.each([
    ['without an end', line(a, b)],
    ['with a NUL in its message', `${line(a, b)}\0\0\n`],
    ['after NULs', `\0\0${line(a, b)}\n`],
    ['of nothing but NULs', '\0\0\0\n'],
    ['with a digit too few', `${line(a, b).slice(1)}\n`],
    ['with the time 0', `${line(a, b).replace(/> \d+/, '> 0')}\n`],
    ['with two commits in its message, which are the start of another', `${line(a, b, `commit: ${c} ${d} Fix`)}\n`],
    ['with the end of another in its message', `${line(a, b, `comm${line(c, d).slice(20)}`)}\n`],
    ['with a commit in the name of a person', `${line(a, b).replace('Fixture', `Fixt ${c} Fixture`)}\n`],
    ['without the tab before its message', `${line(a, b).replace('\t', '')}\n`]
  ])('is not whole with a last line %s', (_name, last) => {
    expect(read(`${line(none, a)}\n${last}`).whole).toBe(false);
    expect(read(`${last.trimEnd()}\n${line(a, b)}\n`).whole).toBe(true);
  });

  it.each([
    ['is whole', `${line(a, b)}\n`, false],
    ['has no end', line(a, b), false],
    ['has no message', `${line(a, b, '').trimEnd()}\n`, false],
    ['says in its message where it moved to', `${line(a, b, `reset: moving to ${b}`)}\n`, false],
    ['has a message with other commits', `${line(a, b, `merge ${c} ${d} into ${a}`)}\n`, false],
    ['was not written to the end of its message', `${line(a, b).slice(0, -5)}${'\0'.repeat(6)}`, false],
    ['is followed by NULs', `${line(a, b)}\n${'\0'.repeat(20)}`, true],
    ['is followed by NULs and an end', `${line(a, b)}\n${'\0'.repeat(20)}\n`, true],
    ['is followed by a line that was cut in the first commit', `${line(a, b)}\n${b.slice(0, 20)}`, true],
    ['is followed by a line that was cut in the second commit', `${line(a, b)}\n${b} ${c.slice(0, 20)}`, true],
    ['is followed by garbage', `${line(a, b)}\nx\n`, true],
    ['has no end and the start of another behind it', `${line(a, b)}${b} ${c.slice(0, 20)}`, true],
    ['has no end and more NULs behind it than belong to it', `${line(a, b)}${'\0'.repeat(120)}`, true],
    ['has something else behind its NULs', `${line(a, b)}\0\0 +0000\tcommit: y\n`, true],
    ['was cut before its message, where something else is', `${line(a, b).slice(0, line(a, b).indexOf('\t'))}x\n`, true]
  ])('says whether something comes after a last line that %s', (_name, text, more) => {
    expect(read(`${line(none, a)}\n${text}`).last).toEqual({ sha: b, more });
  });

  it('names what is left of a line that is damaged, in its order', () => {
    const named = (text: string) => read(`${text}\n`).lines.at(-1)!.named;
    expect(named(line(a, b).replace(/> \d+/, '> 0'))).toEqual([a, b]);
    expect(named(`${line(a, b).replace(/> \d+/, '> 0')}${line(b, c)}`)).toEqual([a, b, b, c]);
    expect(named(line(a, b, `commit: ${c} ${d} Fix`))).toEqual([a, b, c, d]);
    expect(named(line(a, b, `comm${line(c, d).slice(20)}`))).toEqual([a, b, d]);
    expect(named(line(a, b).replace('Fixture', `Fixt ${c} Fixture`))).toEqual([a, b, c]);
    expect(named(`zz${line(a, b).slice(2)}`)).toEqual([b]);
    expect(read(`zz${line(a, b).slice(2)}\n`).lines[0]!.before).toBeNull();
    expect(read(`${a}zz\n`).lines[0]).toMatchObject({ before: a, entry: null });
  });

  it('is read as Git reads it, also with SHA-256', async () => {
    vi.stubEnv('LC_ALL', 'C');
    for (const format of ['sha1', 'sha256']) {
      const repo = path.join(await makeTempDir('betty-ref-log-'), format);
      git(['init', '-q', '-b', 'main', `--object-format=${format}`, repo]);
      const as = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.local'];
      for (const name of ['one', 'two', 'three']) git([...as, 'commit', '-q', '--allow-empty', '-m', name], repo);
      const digits = commitDigits(repo);
      expect(digits).toBe(format === 'sha1' ? 40 : 64);
      const log = path.join(repo, '.git/logs/refs/heads/main');
      const [first, second, third] = readFileSync(log, 'utf8').trimEnd().split('\n') as [string, string, string];
      const changes: Array<(text: string) => string> = [
        (text) => text, (text) => text.slice(0, digits + 1) + text.slice(digits + 1, 2 * digits + 1).toUpperCase() + text.slice(2 * digits + 1), (text) => text.slice(1), (text) => `0${text}`,
        (text) => text.replace(/> \d+/, '> 0'), (text) => text.replace(' +', ' '), (text) => text.replace('>', ''), (text) => text.replace('Fixture', 'Fix\0ture'), (text) => text.replace('commit', 'com\0mit'),
        (text) => text.replace('\t', ''), (text) => text.slice(0, digits + 30) + third, (text) => text.slice(0, 24) + third, (text) => `${text}\r`, () => 'x', () => ''
      ];
      for (const change of changes) {
        mkdirSync(path.dirname(log), { recursive: true });
        writeFileSync(log, `${first}\n${change(second)}\n${third}\n`, 'latin1');
        const byGit = git(['reflog', 'show', '--format=%H', 'refs/heads/main'], repo).stdout.trim().split('\n').reverse();
        const { lines } = readRefLog(log, digits);
        expect(lines.filter((one) => one.read).map((one) => one.entry!.sha), String(change)).toEqual(byGit);
        const grep = new RegExp(`^${linePattern(digits)}`);
        expect(change(second).split('\0').some((piece) => grep.test(piece))).toBe(lines.length === 3 && lines[1]!.entry !== null);
      }
    }
  });
});
