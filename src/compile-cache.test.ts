import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileCacheDirectory, enableCompileCache, enableCompileCacheWith } from './compile-cache.js';
import { makeTempDirSync } from './testing/index.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the compile cache directory', () => {
  it('is per user, under the platform cache directory and the CLI name', () => {
    expect(compileCacheDirectory('tool', { platform: 'linux', env: {}, homedir: '/home/u' })).toBe('/home/u/.cache/tool/node-compile-cache');
    expect(compileCacheDirectory('tool', { platform: 'linux', env: { XDG_CACHE_HOME: ' /xdg ' }, homedir: '/home/u' })).toBe('/xdg/tool/node-compile-cache');
    expect(compileCacheDirectory('tool', { platform: 'freebsd', env: { XDG_CACHE_HOME: ' ' }, homedir: '/home/u' })).toBe('/home/u/.cache/tool/node-compile-cache');
    expect(compileCacheDirectory('tool', { platform: 'darwin', env: { XDG_CACHE_HOME: '/xdg' }, homedir: '/Users/u' })).toBe('/Users/u/Library/Caches/tool/node-compile-cache');
    expect(compileCacheDirectory('tool', { platform: 'win32', env: { LOCALAPPDATA: '/local' }, homedir: '/u' })).toBe(path.resolve('/local', 'tool', 'node-compile-cache'));
    expect(compileCacheDirectory('tool', { platform: 'win32', env: {}, homedir: '/u' })).toBe(path.join('/u', 'AppData', 'Local', 'tool', 'node-compile-cache'));
  });

  it('ignores a relative XDG_CACHE_HOME or LOCALAPPDATA, which would put a cache in whatever directory the CLI runs from', () => {
    for (const relative of ['cache', './cache', '../cache', ' cache ']) {
      expect(compileCacheDirectory('tool', { platform: 'linux', env: { XDG_CACHE_HOME: relative }, homedir: '/home/u' })).toBe('/home/u/.cache/tool/node-compile-cache');
      expect(compileCacheDirectory('tool', { platform: 'win32', env: { LOCALAPPDATA: relative }, homedir: '/u' })).toBe(path.join('/u', 'AppData', 'Local', 'tool', 'node-compile-cache'));
    }
    // An absolute value is still taken as it is, normalised.
    expect(compileCacheDirectory('tool', { platform: 'linux', env: { XDG_CACHE_HOME: '/xdg/../cache/' }, homedir: '/home/u' })).toBe('/cache/tool/node-compile-cache');
  });

  it('is none when the home directory it would take is empty or relative: a cache there would go under the working directory', () => {
    for (const homedir of ['', 'home', './home']) {
      expect(compileCacheDirectory('tool', { platform: 'linux', env: {}, homedir })).toBeUndefined();
      expect(compileCacheDirectory('tool', { platform: 'linux', env: { XDG_CACHE_HOME: 'cache' }, homedir })).toBeUndefined();
      expect(compileCacheDirectory('tool', { platform: 'darwin', env: { XDG_CACHE_HOME: '/xdg' }, homedir })).toBeUndefined();
      expect(compileCacheDirectory('tool', { platform: 'win32', env: { LOCALAPPDATA: 'local' }, homedir })).toBeUndefined();
      // An absolute variable needs no home directory.
      expect(compileCacheDirectory('tool', { platform: 'linux', env: { XDG_CACHE_HOME: '/xdg' }, homedir })).toBe('/xdg/tool/node-compile-cache');
      expect(compileCacheDirectory('tool', { platform: 'win32', env: { LOCALAPPDATA: '/local' }, homedir })).toBe(path.resolve('/local', 'tool', 'node-compile-cache'));
    }
  });

  it('asks for the home directory only when no absolute variable names the directory', () => {
    // os.homedir() throws when HOME is unset and the user has no passwd entry.
    const homedir = vi.spyOn(os, 'homedir').mockImplementation(() => { throw new Error('no home directory'); });
    expect(compileCacheDirectory('tool', { platform: 'linux', env: { XDG_CACHE_HOME: '/xdg' } })).toBe('/xdg/tool/node-compile-cache');
    expect(compileCacheDirectory('tool', { platform: 'win32', env: { LOCALAPPDATA: '/local' } })).toBe(path.resolve('/local', 'tool', 'node-compile-cache'));
    expect(homedir).not.toHaveBeenCalled();
    expect(() => compileCacheDirectory('tool', { platform: 'linux', env: {} })).toThrow('no home directory');
  });

  it('defaults to this process platform, environment and home', () => {
    expect(compileCacheDirectory('tool')).toBe(compileCacheDirectory('tool', { platform: process.platform, env: process.env }));
  });
});

describe('turning the compile cache on', () => {
  it('turns it on in the per-user directory from an entry of the built package', () => {
    const enable = vi.fn();
    enableCompileCacheWith('tool', 'file:///pkg/dist/launcher.js', { enableCompileCache: enable }, { XDG_CACHE_HOME: '/xdg' });
    expect(enable.mock.calls).toEqual([[compileCacheDirectory('tool', { env: { XDG_CACHE_HOME: '/xdg' } })]]);
  });

  it('does nothing from source, when Node has no API for it, or when NODE_COMPILE_CACHE already chose the directory', () => {
    const enable = vi.fn();
    enableCompileCacheWith('tool', 'file:///repo/src/launcher.ts', { enableCompileCache: enable }, {});
    enableCompileCacheWith('tool', 'file:///pkg/dist/launcher.js', { enableCompileCache: enable }, { NODE_COMPILE_CACHE: '/chosen' });
    expect(() => enableCompileCacheWith('tool', 'file:///pkg/dist/launcher.js', {}, {})).not.toThrow();
    expect(enable).not.toHaveBeenCalled();
    expect(module.getCompileCacheDir()).toBeUndefined();
  });

  it('does nothing, and never fails, when there is no absolute user cache directory or anything on the way throws', () => {
    const enable = vi.fn();
    vi.spyOn(os, 'homedir').mockReturnValueOnce('').mockImplementationOnce(() => { throw new Error('no home directory'); });
    enableCompileCacheWith('tool', 'file:///pkg/dist/launcher.js', { enableCompileCache: enable }, {});
    expect(() => enableCompileCacheWith('tool', 'file:///pkg/dist/launcher.js', { enableCompileCache: enable }, {})).not.toThrow();
    expect(enable).not.toHaveBeenCalled();
    const failing = vi.fn(() => { throw new Error('cannot'); });
    expect(() => enableCompileCacheWith('tool', 'file:///pkg/dist/launcher.js', { enableCompileCache: failing }, { XDG_CACHE_HOME: '/xdg' })).not.toThrow();
    expect(failing).toHaveBeenCalledWith('/xdg/tool/node-compile-cache');
  });

  it('uses Node\'s own switch by default, which a test process never reaches', () => {
    // Should the source guard ever fail, the cache lands in a temporary directory, not in the real user's.
    const cache = makeTempDirSync('compile-cache-guard-');
    vi.stubEnv('XDG_CACHE_HOME', cache);
    enableCompileCache('tool', import.meta.url);
    expect(module.getCompileCacheDir()).toBeUndefined();
    expect(fs.readdirSync(cache)).toEqual([]);
  });
});
