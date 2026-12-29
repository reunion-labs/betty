import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { z } from 'zod';
import { locateTask } from './locate.js';
import { parseManifestHeader, readManifest, readManifestIf, writeManifest } from './manifest.js';
import { resolveTask } from './task-resolver.js';
import { activeChildTasks, activeTasks, findActiveTaskById } from './task-relations.js';
import type { Manifest } from './types.js';
import { makeTempDir, resetTestDistribution, useFakeCheckoutProvider } from './testing/index.js';

function manifest(id: string, extra: Partial<Manifest['task']> = {}): Manifest {
  return {
    schema_version: 3,
    task: { id, slug: `slug-${id}`, workspace_name: null, created_at: '2026-12-15T00:00:00.000Z', ...extra },
    defaults: { freshness_window_seconds: 300 },
    repos: {}
  };
}

// The task block is valid, the repos are not: the full read refuses the manifest.
function badRepos(id: string, extra: Partial<Manifest['task']> = {}): string {
  return YAML.stringify({ ...manifest(id, extra), repos: { web: { path: 'outside' } } }, { lineWidth: 0 });
}

// A valid manifest whose keys are not in the order writeManifest emits: its header cannot be read.
function reordered(id: string, extra: Partial<Manifest['task']> = {}): string {
  const { schema_version, task, defaults, repos } = manifest(id, extra);
  return YAML.stringify({ repos, defaults, task, schema_version }, { lineWidth: 0 });
}

async function rawTask(tasks: string, name: string, text: string): Promise<string> {
  const taskRoot = path.join(tasks, name);
  await fs.mkdir(path.join(taskRoot, 'context'), { recursive: true });
  await fs.writeFile(path.join(taskRoot, 'context', 'manifest.yaml'), text);
  return taskRoot;
}

describe('manifest header', () => {
  it('reads the same task block as the full parse from what writeManifest emits', () => {
    const prompts = [
      undefined,
      null,
      'one line',
      'a: b',
      'first\nrepos: inside the prompt\ndefaults: also inside\n  indented',
      ' leading space\nline',
      'kept trailing breaks\n\n\n',
      '#hash\nrepos:',
      // YAML breaks lines only at LF (and CRLF); these separators stay raw inside a plain or block scalar.
      'keep\u2028repos:untouched',
      'Rules\nKeep these\u2028repos: untouched\nEnd',
      'a\u2029defaults:\nb',
      'keep\u2029defaults: x'
    ];
    for (const personalPrompt of prompts) {
      const instructed = personalPrompt === undefined ? {} : { instructions: personalPrompt };
      // The key order writeManifest emits: parent_id comes after personal_prompt.
      const { task } = manifest('a1', { workspace_name: 'Espace de travail é' });
      const value = { ...manifest('a1'), task: { ...task, ...(personalPrompt === undefined ? {} : { personal_prompt: personalPrompt }), ...instructed, parent_id: 'p1' } };
      const text = YAML.stringify(value, { lineWidth: 0 });
      expect(parseManifestHeader(text)).toEqual(value.task);
      expect(parseManifestHeader(text)).toEqual((YAML.parse(text) as Manifest).task);
    }
  });

  it('reads a hand-written quoted multi-line prompt and CRLF line ends', () => {
    const text = [
      'schema_version: 3',
      'task:',
      '  id: q1',
      '  slug: quoted',
      '  workspace_name: null',
      '  created_at: "2026-12-15T00:00:00.000Z"',
      '  personal_prompt: "first line',
      '    second line\\nthird"',
      'defaults:',
      '  freshness_window_seconds: 300',
      'repos: {}',
      ''
    ].join('\r\n');
    expect(parseManifestHeader(text)).toEqual((YAML.parse(text) as Manifest).task);
    expect(parseManifestHeader(text)).toMatchObject({ id: 'q1', personal_prompt: 'first line second line\nthird' });
  });

  it('cuts only at a line that starts after LF, not after a lone CR', () => {
    const text = [
      'schema_version: 3',
      'task:',
      '  id: r1',
      '  slug: lone-cr',
      '  workspace_name: null',
      '  created_at: "2026-12-15T00:00:00.000Z"',
      '  personal_prompt: |-',
      '    first\rrepos: still the prompt',
      '  parent_id: p1',
      'defaults:',
      '  freshness_window_seconds: 300',
      'repos: {}',
      ''
    ].join('\n');
    expect((YAML.parse(text) as Manifest).task).toMatchObject({ personal_prompt: 'first\rrepos: still the prompt', parent_id: 'p1' });
    expect(parseManifestHeader(text)).toEqual((YAML.parse(text) as Manifest).task);
  });

  it('prints no YAML warning, so a manifest read in full still warns once and one ruled out does not', async () => {
    const text = YAML.stringify(manifest('w1'), { lineWidth: 0 }).replace('workspace_name: null', 'workspace_name: !custom tagged');
    const taskRoot = await rawTask(path.join(await makeTempDir('betty-header-warn-'), 'tasks'), 'task-warn', text);
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      expect(parseManifestHeader(text)).toMatchObject({ id: 'w1', workspace_name: 'tagged' });
      await expect(readManifestIf(taskRoot, (task) => task.id === 'other')).resolves.toBeNull();
      expect(warn).not.toHaveBeenCalled();
      await expect(readManifestIf(taskRoot, (task) => task.id === 'w1')).resolves.toMatchObject({ task: { workspace_name: 'tagged' } });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('gives nothing when the text before the first defaults: or repos: key is not a valid header', () => {
    const flow = JSON.stringify(manifest('f1'));
    expect(YAML.parse(flow)).toEqual(manifest('f1'));
    expect(parseManifestHeader(flow)).toBeNull();
    expect(parseManifestHeader(reordered('r1'))).toBeNull();
    expect(parseManifestHeader('schema_version: 3\ntask: [unclosed\nrepos: {}\n')).toBeNull();
    expect(parseManifestHeader('schema_version: 3\ntask:\n  id: x\nrepos: {}\n')).toBeNull();
    expect(parseManifestHeader(YAML.stringify({ ...manifest('v2'), schema_version: 2 }))).toBeNull();
    expect(parseManifestHeader('')).toBeNull();
  });
});

describe('readManifestIf', () => {
  it('skips the full read only when a readable header fails the test', async () => {
    const tasks = path.join(await makeTempDir('betty-header-'), 'tasks');
    const bad = await rawTask(tasks, 'task-bad', badRepos('b1'));
    await expect(readManifest(bad)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    // The header rules it out, so the malformed repos are never read...
    await expect(readManifestIf(bad, (task) => task.id === 'other')).resolves.toBeNull();
    // ...but a header that passes leads to the full read, which refuses it as before.
    await expect(readManifestIf(bad, (task) => task.id === 'b1')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });

    const moved = await rawTask(tasks, 'task-moved', reordered('m1'));
    await expect(readManifestIf(moved, (task) => task.id === 'm1')).resolves.toMatchObject({ task: { id: 'm1' } });
    await expect(readManifestIf(moved, (task) => task.id === 'other')).resolves.toBeNull();

    const good = path.join(tasks, 'task-good');
    await writeManifest(good, manifest('g1'));
    await expect(readManifestIf(good, (task) => task.id === 'g1')).resolves.toEqual(await readManifest(good));
    await expect(readManifestIf(path.join(tasks, 'task-missing'), () => true)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      message: expect.stringContaining('Manifest not found')
    });
  });
});

describe('identity scans with manifest headers', () => {
  it('resolveTask matches only fully valid manifests and keeps the substring fallback', async () => {
    const root = await makeTempDir('betty-header-resolve-');
    const tasks = path.join(root, 'tasks');
    const moved = await rawTask(tasks, 'task-moved-1111', reordered('m1'));
    const bad = await rawTask(tasks, 'task-bad-2222', badRepos('b1'));
    await rawTask(tasks, 'task-broken-3333', 'schema_version: 3\ntask: [unclosed\nrepos: {}\n');
    expect(await resolveTask(root, 'm1')).toBe(moved);
    expect(await resolveTask(root, 'slug-m1')).toBe(moved);
    await expect(resolveTask(root, 'b1')).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: 'Task not found: b1' });
    expect(await resolveTask(root, '2222')).toBe(bad);
    expect(await resolveTask(root, 'task-bad-2222')).toBe(bad);
  });

  it('identity scans do not count a valid task block with invalid repos, a scan for children does, and neither counts a header-less non-match', async () => {
    const root = await makeTempDir('betty-header-relations-');
    const tasks = path.join(root, 'tasks');
    const parent = path.join(tasks, 'task-a-parent');
    await writeManifest(parent, manifest('p1'));
    const bad = await rawTask(tasks, 'task-b-bad-child', badRepos('c1', { parent_id: 'p1' }));
    const moved = await rawTask(tasks, 'task-c-moved-child', reordered('c2', { parent_id: 'p1' }));
    await rawTask(tasks, 'task-d-moved-other', reordered('o1'));
    await rawTask(tasks, 'task-e-bad-id', badRepos('p2'));
    expect((await activeChildTasks(root, 'p1')).map((task) => [task.root, 'error' in task])).toEqual([[moved, false], [bad, true]]);
    expect((await findActiveTaskById(root, 'p1'))?.root).toBe(parent);
    await expect(findActiveTaskById(root, 'p2')).resolves.toBeNull();
    expect((await activeTasks(root)).map((task) => task.name)).toEqual(['task-a-parent', 'task-c-moved-child', 'task-d-moved-other']);
  });

  it('relation and identity scans find a task whose prompt holds a line separator before repos: or defaults:', async () => {
    const root = await makeTempDir('betty-header-separator-');
    const tasks = path.join(root, 'tasks');
    await writeManifest(path.join(tasks, 'task-par-p1aaaaaa'), manifest('p1aaaaaa', { slug: 'par' }));
    const block = path.join(tasks, 'task-kid-c1bbbbbb');
    await writeManifest(block, manifest('c1bbbbbb', { slug: 'kid', personal_prompt: 'Rules\nKeep these\u2028repos: untouched\nEnd', parent_id: 'p1aaaaaa' }));
    const plain = path.join(tasks, 'task-kid-c2cccccc');
    await writeManifest(plain, manifest('c2cccccc', { slug: 'kid-two', personal_prompt: 'keep\u2029defaults:untouched', parent_id: 'p1aaaaaa' }));
    // writeManifest puts parent_id after the prompt, so a header cut inside the prompt would lose it.
    expect(await fs.readFile(path.join(block, 'context', 'manifest.yaml'), 'utf8')).toMatch(/\u2028repos: untouched\n {4}End\n {2}parent_id: p1aaaaaa\n/);
    expect((await activeChildTasks(root, 'p1aaaaaa')).map((task) => task.root)).toEqual([block, plain]);
    expect((await findActiveTaskById(root, 'c1bbbbbb'))?.root).toBe(block);
    expect(await resolveTask(root, 'kid-two')).toBe(plain);
  });

  it('every id, slug and relation scan rules a non-matching manifest out from its header alone', async () => {
    const root = await makeTempDir('betty-header-scans-');
    const tasks = path.join(root, 'tasks');
    const target = path.join(tasks, 'task-target-t1');
    await writeManifest(target, manifest('t1', { slug: 'target' }));
    await writeManifest(path.join(tasks, 'task-kid-k1'), manifest('k1', { parent_id: 't1' }));
    // Only a full read of this sibling prints the YAML warning of its tag.
    await rawTask(tasks, 'task-tagged-w1', YAML.stringify(manifest('w1'), { lineWidth: 0 }).replace('workspace_name: null', 'workspace_name: !custom tagged'));
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      expect(await resolveTask(root, 't1')).toBe(target);
      expect(await resolveTask(root, 'target')).toBe(target);
      expect(await locateTask(root, 't1')).toMatchObject({ taskName: 'task-target-t1' });
      expect((await findActiveTaskById(root, 't1'))?.root).toBe(target);
      expect((await activeChildTasks(root, 't1')).map((task) => task.name)).toEqual(['task-kid-k1']);
      expect(warn).not.toHaveBeenCalled();
      // activeTasks reads every manifest in full, so the sibling's warning shows there.
      expect((await activeTasks(root)).map((task) => task.name)).toEqual(['task-kid-k1', 'task-tagged-w1', 'task-target-t1']);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('locate takes the exact directory before reading any manifest and scans the rest by header', async () => {
    const root = await makeTempDir('betty-header-locate-');
    const tasks = path.join(root, 'tasks');
    const exact = path.join(tasks, 'task-exact-aaaa');
    await writeManifest(exact, manifest('aaaa', { slug: 'exact' }));
    await rawTask(tasks, 'task-broken-bbbb', 'schema_version: 3\ntask: [unclosed\nrepos: {}\n');
    await rawTask(tasks, 'task-bad-cccc', badRepos('cccc'));
    const moved = await rawTask(tasks, 'task-moved-dddd', reordered('dddd'));
    // A sibling named like the exact directory's id and slug does not compete with it.
    await writeManifest(path.join(tasks, 'task-other-eeee'), manifest('task-exact-aaaa', { slug: 'task-exact-aaaa' }));
    expect(await locateTask(root, 'task-exact-aaaa')).toMatchObject({ taskName: 'task-exact-aaaa', task: { id: 'aaaa' } });
    expect(await locateTask(root, 'exact')).toMatchObject({ taskName: 'task-exact-aaaa' });
    // A directory named like the selector but without a manifest gives way to the identity scan.
    await fs.mkdir(path.join(tasks, 'dddd'));
    expect(await locateTask(root, 'dddd')).toMatchObject({ taskName: path.basename(moved) });
    await expect(locateTask(root, 'cccc')).rejects.toMatchObject({ code: 'CONFIG_ERROR', message: 'Task not found: cccc' });
  });
});

describe('manifest runtime schema', () => {
  afterEach(() => resetTestDistribution());

  it('is built again whenever the loaded checkout providers change', async () => {
    const taskRoot = path.join(await makeTempDir('betty-runtime-schema-'), 'tasks', 'task-fake');
    const value = manifest('f1');
    value.repos.web = {
      source: { canonical: 'git@example.com:web.git', value: 'git@example.com:web.git', type: 'git_url', preference: 'git-url-first', git_url: 'git@example.com:web.git', local_path: null },
      cache: '/tmp/cache/web.git',
      path: 'repos/web',
      base_ref: 'main',
      base_ref_resolved_sha: null,
      task_branch: 'task/slug-f1/f1',
      read_only: false,
      runtime: { checkout: { type: 'fake' }, materialization: { type: 'fake' }, fake: { selectors: [] } },
      fetch: { last_at: null, last_status: 'unknown' }
    };
    await fs.mkdir(path.join(taskRoot, 'context'), { recursive: true });
    await fs.writeFile(path.join(taskRoot, 'context', 'manifest.yaml'), YAML.stringify(value));
    resetTestDistribution();
    // No provider of type fake is loaded: the generic arm accepts the repo, also on the next read.
    await expect(readManifest(taskRoot)).resolves.toMatchObject({ repos: { web: { path: 'repos/web' } } });
    await expect(readManifest(taskRoot)).resolves.toMatchObject({ repos: { web: { path: 'repos/web' } } });
    // A provider that requires a selector refuses the empty list...
    useFakeCheckoutProvider();
    await expect(readManifest(taskRoot)).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    // ...and a different provider of the same type, loaded in its place, accepts it again.
    useFakeCheckoutProvider({ runtimeSchema: z.object({ selectors: z.array(z.string()) }).strict() });
    await expect(readManifest(taskRoot)).resolves.toMatchObject({ repos: { web: { path: 'repos/web' } } });
  });
});
