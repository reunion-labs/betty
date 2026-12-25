import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as api from './launch-api.js';

const src = path.dirname(fileURLToPath(import.meta.url));

/**
 * The source modules and the packages a module loads before any of its statements runs: its static imports and
 * re-exports that are not type-only (`import type` and `export type` are erased), followed through relative modules.
 * Dynamic `import()` is not followed: that is what keeps a closure light.
 */
function staticClosure(entry: string): { modules: string[]; packages: string[] } {
  const modules = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string): void => {
    if (modules.has(file)) return;
    modules.add(file);
    const text = fs.readFileSync(path.join(src, file), 'utf8');
    for (const match of text.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^'";]*?\bfrom\s*)?['"]([^'"]+)['"]/gm)) {
      const specifier = match[1];
      if (specifier.startsWith('.')) visit(path.posix.join(path.posix.dirname(file), specifier.replace(/\.js$/, '.ts')));
      else packages.add(specifier);
    }
  };
  visit(entry);
  return { modules: [...modules].sort(), packages: [...packages].sort() };
}

describe('the light entry API', () => {
  it('exports what the entries of a distribution call before the CLI, under the ./launch subpath', () => {
    expect(Object.keys(api).sort()).toEqual(['enableCompileCache', 'launch', 'runDistribution', 'runWorker', 'setDistribution']);
    const exported = (JSON.parse(fs.readFileSync(path.join(src, '..', 'package.json'), 'utf8')) as { exports: Record<string, unknown> }).exports;
    expect(exported['./launch']).toEqual({ types: './dist/launch-api.d.ts', default: './dist/launch-api.js' });
  });

  it('loads seven small modules and no dependency package before it runs', () => {
    const closure = staticClosure('launch-api.ts');
    expect(closure.modules).toEqual(['compile-cache.ts', 'distribution.ts', 'identity.ts', 'launch-api.ts', 'launch.ts', 'update-store.ts', 'worker.ts']);
    expect(closure.packages.filter((name) => !name.startsWith('node:'))).toEqual([]);
  });

  it('is told apart from a heavy closure by the same reading', () => {
    expect(staticClosure('index.ts').packages).toContain('commander');
    expect(staticClosure('plugin-api.ts').packages).toEqual(expect.arrayContaining(['zod', 'yaml']));
  });
});
