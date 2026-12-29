// What `child return` says about links that will not work in the parent.
import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linkWarnings, linkWarningsHint, type HandBack, type LinkWarning } from './return-links.js';
import { initRoot, jsonSchemaDirectory, makeTempDir, runCli, writeManifest } from './testing/index.js';

const NAME = 'task-kid-c1c1c1c1';
const runningAsRoot = process.getuid?.() === 0;
let base: string;
let root: string;
let child: string;
let parent: string;
let results: string;
let validate: ReturnType<Ajv2020['compile']>;

beforeEach(async () => {
  validate = new Ajv2020({ allErrors: true, strict: true, strictTypes: false }).compile(JSON.parse(await fs.readFile(path.join(jsonSchemaDirectory(), 'child-return-result.schema.json'), 'utf8')));
  base = await makeTempDir('betty-return-links-');
  root = path.join(base, 'root');
  await initRoot(root);
  [child, parent] = [path.join(root, 'tasks', NAME), path.join(root, 'tasks', 'task-main-a1a1a1a1')];
  for (const [taskRoot, id, slug, extra] of [[parent, 'a1a1a1a1', 'main', {}], [child, 'c1c1c1c1', 'kid', { parent_id: 'a1a1a1a1' }]] as const) {
    await writeManifest(taskRoot, { schema_version: 3, task: { id, slug, workspace_name: null, created_at: '2026-09-12T08:00:00.000Z', ...extra }, defaults: { freshness_window_seconds: 300 }, repos: {} });
  }
  results = path.join(parent, 'context/child-results', NAME);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function write(relative: string, content: string | Buffer = 'x\n', directory = path.join(child, 'context')): Promise<void> {
  await fs.mkdir(path.dirname(path.join(directory, relative)), { recursive: true });
  await fs.writeFile(path.join(directory, relative), content);
}

async function giveBack(paths: string[], ...options: string[]): Promise<any> {
  const result = await runCli(['--json', 'child', 'return', 'kid', ...paths.flatMap((one) => ['--path', one]), ...options], { root });
  expect(result.exitCode, result.stderr).toBe(0);
  const envelope = JSON.parse(result.stdout);
  expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
  expect('warningsHint' in envelope.data).toBe(envelope.data.warnings.length > 0);
  return envelope.data;
}

/** The warnings as `[link, reason, path]`, from a dry run. */
async function warned(paths: string[], ...options: string[]): Promise<unknown[][]> {
  const { warnings } = await giveBack(paths, '--dry-run', ...options);
  return warnings.map((warning: LinkWarning) => [warning.link, warning.reason, ...(warning.path === undefined ? [] : [warning.path])]);
}

describe('warnings of child return', () => {
  it('says for each link why it will not work, and with the paths it names the links work', async () => {
    for (const file of ['evidence/a.png', 'evidence/b c.txt', 'notes/plan.md', 'src/a.ts', 'src/b.ts:7', 'data/x.csv', '100%.md', 'q&a.md', 'runs/log.txt']) await write(file);
    await fs.symlink('/etc/hostname', path.join(child, 'context/link.txt'));
    const text = [
      '![a](evidence/a.png)', '[b](<evidence/b c.txt> "title")', '[same](evidence/b%20c.txt#part)', '[ref]', '', '[ref]: notes/plan.md?x=1 "t"', '', '[line](src/a.ts:12) [again](src/a.ts:80-90) [named](src/b.ts:7)',
      '[directory](data/) [percent](100%.md) [entity](q&amp;a.md)', '[gone](evidence/gone.png) [gone](evidence/gone.png#x) [line](src/gone.ts:3) [line](src/gone.ts:4)', '[code](../repos/web/src/a.ts:1) [code](../repos/web/src/a.ts:9)',
      `[own](${child}/context/notes/plan.md) [own](file://${child}/repos/web)`, '[never](runs/log.txt) [never](manifest.yaml) [behind](link.txt)', '`[code](no.md)`', '```', '[block](no.md)', '```',
      '[web](https://example.com/a.md) [mail](mailto:a@example.com) [anchor](#top) [query](?a) [host](//example.com/x) [port](localhost:3000) [port](http://localhost:3000) [port](https://example.com/a:8080) [drive](C:/x.md) [home](~/x.md) [other](/etc/hosts) [empty]()', '[self](result.md) [here](.) [here](./)'
    ].join('\n');
    await write('result.md', text);
    const first = await giveBack(['result.md'], '--dry-run');
    expect(first.warnings).toEqual([
      { file: 'result.md', line: 1, link: 'evidence/a.png', reason: 'not-returned', path: 'evidence/a.png' },
      { file: 'result.md', line: 2, link: 'evidence/b c.txt', reason: 'not-returned', path: 'evidence/b c.txt' },
      { file: 'result.md', line: 6, link: 'notes/plan.md?x=1', reason: 'not-returned', path: 'notes/plan.md' },
      { file: 'result.md', line: 8, link: 'src/a.ts:12', reason: 'not-returned', path: 'src/a.ts' },
      { file: 'result.md', line: 8, link: 'src/b.ts:7', reason: 'not-returned', path: 'src/b.ts:7' },
      { file: 'result.md', line: 9, link: 'data/', reason: 'not-returned', path: 'data' },
      { file: 'result.md', line: 9, link: '100%.md', reason: 'not-returned', path: '100%.md' },
      { file: 'result.md', line: 9, link: 'q&amp;a.md', reason: 'not-returned', path: 'q&a.md' },
      { file: 'result.md', line: 10, link: 'evidence/gone.png', reason: 'missing' },
      { file: 'result.md', line: 10, link: 'src/gone.ts:3', reason: 'missing' },
      { file: 'result.md', line: 11, link: '../repos/web/src/a.ts:1', reason: 'outside-context' },
      { file: 'result.md', line: 12, link: `${child}/context/notes/plan.md`, reason: 'absolute-path' },
      { file: 'result.md', line: 12, link: `file://${child}/repos/web`, reason: 'absolute-path' },
      { file: 'result.md', line: 13, link: 'runs/log.txt', reason: 'not-returnable' },
      { file: 'result.md', line: 13, link: 'manifest.yaml', reason: 'not-returnable' },
      { file: 'result.md', line: 13, link: 'link.txt', reason: 'not-returnable' }
    ]);
    for (const reason of ['not-returned', 'missing', 'outside-context', 'absolute-path', 'not-returnable']) expect(first.warningsHint).toContain(`${reason}: `);
    expect(first.warningsHint).toMatch(/^These links in the Markdown files will not work in the parent\. Nothing was changed/);
    expect(first.warningsHint).not.toContain('not-checked');

    const needed = first.warnings.flatMap((warning: LinkWarning) => warning.path ?? []);
    const second = await giveBack(['result.md', ...needed]);
    expect(second.warnings).toEqual(first.warnings.filter((warning: LinkWarning) => warning.path === undefined));
    for (const file of ['evidence/a.png', 'evidence/b c.txt', 'notes/plan.md', 'src/a.ts', 'data/x.csv']) expect((await fs.stat(path.join(results, file))).isFile()).toBe(true);
    expect(await fs.readFile(path.join(results, 'result.md'), 'utf8')).toBe(text);
  });

  it('goes by the place of each file, and reads the files in a directory', async () => {
    await write('notes/deep/a.md', '[up](../../result.md) [side](b.md) [out](../../../AGENTS.md) [near](../c.md)');
    await write('notes/deep/b.md', '[a](a.md) [back](../../notes/deep/a.md)');
    await write('notes/c.MD', '[lost](x.md)');
    await write('notes/c.md');
    await write('notes/skip.txt', '[lost](x.md)');
    await write('result.md', '[notes](notes) [deep](notes/deep/a.md)');
    expect(await warned(['notes/deep'])).toEqual([['../../result.md', 'not-returned', 'result.md'], ['../../../AGENTS.md', 'outside-context'], ['../c.md', 'not-returned', 'notes/c.md']]);
    // A directory that only a part of is handed back is there afterwards.
    expect(await warned(['notes/deep/b.md', 'result.md'])).toEqual([['a.md', 'not-returned', 'notes/deep/a.md'], ['notes/deep/a.md', 'not-returned', 'notes/deep/a.md']]);
    expect(await warned(['notes', 'result.md'])).toEqual([['x.md', 'missing'], ['../../../AGENTS.md', 'outside-context']]);
  });

  it('counts what an earlier return left, unless this one replaces it, and what is in the parent already', async () => {
    await write('evidence/a.png');
    await write('evidence/b.png');
    await giveBack(['evidence']);
    await fs.rm(path.join(child, 'context/evidence/a.png'));
    await write('result.md', '![a](evidence/a.png) ![b](evidence/b.png) [design](../../notes/design.md) [far](../../../../../../x.md)');
    await write('notes/design.md', 'x\n', path.join(parent, 'context'));
    expect(await warned(['result.md'])).toEqual([['../../../../../../x.md', 'outside-context']]);
    expect(await warned(['result.md', 'evidence'], '--replace')).toEqual([['evidence/a.png', 'missing'], ['../../../../../../x.md', 'outside-context']]);
    await fs.rm(path.join(parent, 'context/notes/design.md'));
    expect(await warned(['result.md'])).toEqual([['../../notes/design.md', 'outside-context'], ['../../../../../../x.md', 'outside-context']]);
  });

  it('names a directory once instead of the files in it, because two paths must not overlap', async () => {
    for (const file of ['data/x.csv', 'data/deep/y.csv', 'data2.csv']) await write(file);
    await write('result.md', '[x](data/x.csv) [y](data/deep/y.csv) [all](data) [other](data2.csv)');
    const { warnings } = await giveBack(['result.md'], '--dry-run');
    expect(warnings.map((warning: LinkWarning) => warning.path)).toEqual(['data', 'data', 'data', 'data2.csv']);
    expect((await giveBack(['result.md', 'data', 'data2.csv'])).warnings).toEqual([]);
  });

  it('warns of nothing without links or Markdown, and copies every file as it is', async () => {
    const binary = Buffer.from([0, 255, 254, 13, 10, 91, 97, 93, 40, 98, 41]);
    await write('plain.md', 'No links.\r\n');
    await write('image.png', binary);
    await write('empty.md', '');
    expect(await giveBack(['image.png'], '--dry-run')).toMatchObject({ warnings: [], dryRun: true });
    expect((await giveBack(['plain.md', 'image.png', 'empty.md'])).warnings).toEqual([]);
    expect(await fs.readFile(path.join(results, 'image.png'))).toEqual(binary);
    expect(await fs.readFile(path.join(results, 'plain.md'), 'utf8')).toBe('No links.\r\n');
  });

  it('reads only the text of the files that are handed back, and says which it cannot check', async () => {
    await write('binary.md', Buffer.from([255, 254, 91, 97, 93]));
    await write('big.md', `[a](a.md)\n${'x'.repeat(2 * 1024 * 1024)}`);
    await write('fine.md', '[b](b.md)');
    const all = await giveBack(['binary.md', 'big.md', 'fine.md'], '--dry-run');
    expect(all.warnings).toEqual([
      { file: 'binary.md', line: null, link: null, reason: 'not-checked', detail: 'The file is not UTF-8 text.' },
      { file: 'big.md', line: null, link: null, reason: 'not-checked', detail: 'The file is larger than 2 MiB.' },
      { file: 'fine.md', line: 1, link: 'b.md', reason: 'missing' }
    ]);
    expect(all.warningsHint).toMatch(/^Some links in the Markdown files will not work in the parent, and not everything could be checked\. Nothing was changed/);
    // Nothing is known to be broken, so the hint does not say that anything is.
    const { warningsHint } = await giveBack(['binary.md', 'big.md'], '--dry-run');
    expect(warningsHint).toMatch(/^Not everything in the Markdown files could be checked; no broken link was found in the rest\. Nothing was changed/);
    expect(warningsHint).toContain('not-checked: ');
  });

  it('says so when a symbolic link in the parent leads nowhere, and reads nothing behind one', async () => {
    await write('design.md', 'x\n', path.join(base, 'elsewhere'));
    await write('kept.md');
    await fs.mkdir(results, { recursive: true });
    for (const [target, name] of [[path.join(base, 'elsewhere'), 'context/notes'], [path.join(base, 'gone'), 'context/dead'], ['loop', 'context/loop'], [path.join(base, 'gone'), `context/child-results/${NAME}/kept.md`]] as const) await fs.symlink(target, path.join(parent, name));
    await write('result.md', '[a](../../notes/design.md) [b](../../notes/none.md) [c](../../dead/x.md) [d](../../dead) [e](../../loop) [f](kept.md)');
    const opened = vi.spyOn(fsSync, 'openSync');
    const { warnings } = await giveBack(['result.md'], '--dry-run');
    expect(opened.mock.calls.filter(([file]) => String(file).endsWith('.md')).map(([file]) => path.basename(String(file)))).toEqual(['result.md']);
    const detail = 'The parent has a symbolic link there, and nothing can be found behind it.';
    expect(warnings).toEqual(['../../notes/none.md', '../../dead/x.md', '../../dead', '../../loop', 'kept.md'].map((link) => ({ file: 'result.md', line: 1, link, reason: 'not-checked', detail })));
  });

  it.skipIf(runningAsRoot)('says what it may not look at', async () => {
    await write('closed.md', '[a](a.md)');
    await write('secret/x.md');
    await write('result.md', '[x](secret/x.md) [y](../../shut/y.md)');
    await write('context/shut/y.md', 'x\n', parent);
    await fs.chmod(path.join(child, 'context/closed.md'), 0);
    const shut = [path.join(child, 'context/secret'), path.join(parent, 'context/shut')];
    for (const directory of shut) await fs.chmod(directory, 0);
    const { warnings } = await giveBack(['closed.md', 'result.md'], '--dry-run');
    for (const directory of shut) await fs.chmod(directory, 0o755);
    expect(warnings).toEqual([
      { file: 'closed.md', line: null, link: null, reason: 'not-checked', detail: expect.stringContaining('The file cannot be read: EACCES') },
      { file: 'result.md', line: 1, link: 'secret/x.md', reason: 'not-checked', detail: 'It cannot be looked up whether the file is there.' },
      { file: 'result.md', line: 1, link: '../../shut/y.md', reason: 'not-checked', detail: 'It cannot be looked up whether the parent has the file.' }
    ]);
  });
});

describe('linkWarnings', () => {
  const given = (files: string[], extra: Partial<HandBack> = {}): HandBack => ({ childRoots: [child], parentRoot: parent, destination: `context/child-results/${NAME}`, paths: files, files, takes: () => true, ...extra });

  it('stops at each limit and says so', async () => {
    const files = ['a.md', 'b.md', 'c.md'];
    for (const file of files) await write(file, '[x](x.md) [y](y.md)\n');
    const last = (detail: string) => ({ file: null, line: null, link: null, reason: 'not-checked', detail });
    const tail = 'there can be more links that do not work.';
    expect(linkWarnings(given(files))).toHaveLength(6);
    expect(linkWarnings(given(files), { maxWarnings: 6 })).toHaveLength(6);
    expect(linkWarnings(given(files), { maxWarnings: 3 }).slice(2)).toEqual([expect.objectContaining({ file: 'b.md', link: 'x.md' }), last(`There are more than 3 warnings. 1 of 3 Markdown files were checked to the end; ${tail}`)]);
    expect(linkWarnings(given(files), { maxFiles: 2 }).slice(3)).toEqual([expect.objectContaining({ file: 'b.md', link: 'y.md' }), last(`More than 2 Markdown files are handed back. 2 of 3 Markdown files were checked to the end; ${tail}`)]);
    await write('many.md', '[a](a1.md) [b](b1.md) [c](c1.md) [d](d1.md)\n[e](e1.md)');
    expect(linkWarnings(given(['many.md']), { maxWarnings: 2 }).map((warning) => warning.link)).toEqual(['a1.md', 'b1.md', null]);
    let time = 0;
    // The time is looked at once for each file and each link.
    expect(linkWarnings(given(files), { maxMs: 3000, now: () => (time += 1000) })).toEqual([expect.objectContaining({ link: 'x.md' }), last(`The check took longer than 3 seconds. 0 of 3 Markdown files were checked to the end; ${tail}`)]);
    expect(linkWarnings(given(files), { maxMs: 0 })).toEqual([last(`The check took longer than 0 seconds. 0 of 3 Markdown files were checked to the end; ${tail}`)]);
    expect(linkWarnings(given([]), { maxMs: 0 })).toEqual([]);
  });

  it('never ends early with an empty list, whatever look at the clock is the first that is too late', async () => {
    const files = ['a.md', 'b.md', 'c.md'];
    await write('a.md', '[here](b.md) [here](c.md)');
    await write('b.md', 'No links.');
    await write('c.md', '[lost](x.md)');
    const clock = (...times: number[]) => () => times.shift() ?? 2000;
    const stop = (count: number) => [{ file: null, line: null, link: null, reason: 'not-checked', detail: `The check took longer than 2 seconds. ${count} of 3 Markdown files were checked to the end; there can be more links that do not work.` }];
    // The first look sets the end; then there is one for each file and each link.
    for (const [looks, count] of [0, 0, 0, 1, 2, 2].entries()) expect(linkWarnings(given(files), { now: clock(0, ...Array(looks).fill(1999)) }), `${looks}`).toEqual(stop(count));
    expect(linkWarnings(given(files), { now: clock(0, ...Array(6).fill(1999)) })).toEqual([{ file: 'c.md', line: 1, link: 'x.md', reason: 'missing' }]);
  });

  it('does not count a file as checked that it skipped, and goes on behind it', async () => {
    await write('a.md', Buffer.from([255, 254]));
    await write('b.md', '[x](x.md)');
    await write('c.md', '[x](x.md)');
    const warnings = linkWarnings(given(['a.md', 'b.md', 'c.md']), { maxWarnings: 2 });
    expect(warnings.map((warning) => [warning.file, warning.reason])).toEqual([['a.md', 'not-checked'], ['b.md', 'missing'], [null, 'not-checked']]);
    expect(warnings[2]!.detail).toContain('There are more than 2 warnings. 1 of 3 Markdown files were checked to the end');
  });

  it('looks up a path of 4096 characters and none that is longer', async () => {
    const [longest, longer] = ['x'.repeat(4096), 'x'.repeat(4097)];
    const [real, up] = [`${'d/'.repeat(200)}a.md`, `${'y/../'.repeat(400)}b.md`];
    await write(real);
    await write('b.md');
    // Neither an anchor nor percent-encoding nor a line number makes a path longer.
    await write('a.md', `[a](${longest}) [b](${longer}) [b](${longer}#x) [real](${real}) [up](${up}) [c](%62.md?${longer}) [d](${'%7A'.repeat(4096)}) [e](n/${'x'.repeat(4094)}:12) [f](data:image/png;base64,${longer}) [g](data:image/png;base64,${longer}:12) [h](/${longer})`);
    const cut = (link: string) => `${link.slice(0, 300)}…`;
    const long = { reason: 'not-checked', detail: 'The link is too long: its path has more than 4096 characters.' };
    expect(linkWarnings(given(['a.md']))).toEqual([
      { link: cut(longest), reason: 'missing' },
      { link: cut(longer), ...long },
      { link: cut(real), reason: 'not-returned', path: real },
      { link: cut(up), reason: 'not-returned', path: 'b.md' },
      { link: cut('%7A'.repeat(4096)), reason: 'missing' },
      { link: cut(`n/${longest}`), reason: 'missing' },
      { link: cut(`/${longer}`), ...long }
    ].map((warning) => ({ file: 'a.md', line: 1, ...warning })));
  });

  it('takes about the same time for one link of two megabytes as for any other text', async () => {
    const half = 1024 * 1024 - 20;
    for (const unit of ['y/../', '../', '\\.', '%41', ':1']) {
      await write('a.md', `[a](${'x/'.repeat(half / 2)}${unit.repeat(half / unit.length)})`);
      const start = performance.now();
      expect(linkWarnings(given(['a.md']), { maxMs: 60_000 }), unit).toEqual([expect.objectContaining({ line: 1, reason: 'not-checked' })]);
      expect(performance.now() - start, unit).toBeLessThan(5000);
    }
  });

  it('reads nothing when a directory has become a symbolic link', async () => {
    const outside = path.join(base, 'outside');
    await write('a.md', '[secret](secret.md)', outside);
    await write('notes/a.md', '[own](own.md)');
    const [notes, aside] = [path.join(child, 'context/notes'), path.join(base, 'aside')];
    const replaced = [{ file: 'notes/a.md', line: null, link: null, reason: 'not-checked', detail: 'The file, or a directory above it, was replaced during the check.' }];
    const swap = () => {
      fsSync.renameSync(notes, aside);
      fsSync.symlinkSync(outside, notes);
    };
    const back = () => {
      fsSync.unlinkSync(notes);
      fsSync.renameSync(aside, notes);
    };
    const read = vi.spyOn(fsSync, 'readFileSync');
    swap();
    expect(linkWarnings(given(['notes/a.md']))).toEqual(replaced);
    back();
    // It is a directory again by the time that the way to it is looked at.
    const { openSync } = fsSync;
    vi.spyOn(fsSync, 'openSync').mockImplementationOnce((...args) => {
      swap();
      const descriptor = openSync(...args);
      back();
      return descriptor;
    });
    expect(linkWarnings(given(['notes/a.md']))).toEqual(replaced);
    expect(read).not.toHaveBeenCalled();
    expect(linkWarnings(given(['notes/a.md']))).toEqual([{ file: 'notes/a.md', line: 1, link: 'own.md', reason: 'missing' }]);
  });

  it('never waits for a pipe or follows a link that a file has become, and says that it did not check them', async () => {
    await write('a.md', `[nul](a%00b) [real](${path.join(base, 'real')}/x)`);
    await fs.symlink('/etc/hostname', path.join(child, 'context/linked.md'));
    execFileSync('mkfifo', [path.join(child, 'context/pipe.md')]);
    const warnings = linkWarnings(given(['pipe.md', 'linked.md', 'a.md', 'gone.md'], { childRoots: [child, path.join(base, 'real')] }));
    expect(warnings).toEqual([
      { file: 'pipe.md', line: null, link: null, reason: 'not-checked', detail: 'It is not a regular file.' },
      expect.objectContaining({ file: 'linked.md', reason: 'not-checked', detail: expect.stringContaining('ELOOP') }),
      { file: 'a.md', line: 1, link: 'a%00b', reason: 'missing' },
      { file: 'a.md', line: 1, link: `${path.join(base, 'real')}/x`, reason: 'absolute-path' },
      expect.objectContaining({ file: 'gone.md', reason: 'not-checked', detail: expect.stringContaining('ENOENT') })
    ]);
    expect(linkWarningsHint([])).toBeUndefined();
  });

  it('takes a name with a colon for a file only when there is one', async () => {
    await write('main.go');
    await write('a.md', '[a](main.go:80) [b](other.go:80) [c](127.0.0.1:80) [d](sub/other.go:80) [e](http://127.0.0.1:80) [f](ssh://git@example.com:22)');
    expect(linkWarnings(given(['a.md'])).map((warning) => [warning.link, warning.reason])).toEqual([['main.go:80', 'not-returned'], ['sub/other.go:80', 'missing']]);
  });
});
