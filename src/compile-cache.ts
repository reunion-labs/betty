import module from 'node:module';
import os from 'node:os';
import path from 'node:path';

// Node's on-disk compile cache (V8 code caches, Node 22.8+): a process that turns it on reuses the compiled code of
// every module it loads afterwards instead of compiling the source again. Only start-up time changes; a missing,
// stale or unwritable cache costs a compile, never a failure.

export interface CompileCacheContext {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}

/** Node's `module`, as far as the compile cache needs it (tests pass another). */
export interface CompileCacheModule {
  enableCompileCache?: (directory?: string) => unknown;
}

/** The directory an environment variable names, when it names an absolute one. */
function absoluteVariable(value: string | undefined): string | undefined {
  const directory = value?.trim();
  return directory && path.isAbsolute(directory) ? path.resolve(directory) : undefined;
}

/**
 * Where the CLI `name` keeps the compile cache: `<user cache directory>/<name>/node-compile-cache`, the user cache
 * directory being `$XDG_CACHE_HOME` (default `~/.cache`) on Linux and other POSIX systems, `~/Library/Caches` on macOS
 * and `%LOCALAPPDATA%` (default `~/AppData/Local`) on Windows. Only an absolute directory is taken: a relative value of
 * either variable is ignored, as the XDG Base Directory specification says, and an empty or relative home directory
 * (`HOME=`) gives no directory at all, because Node would resolve either against whatever directory the CLI runs
 * from. The home directory is read only when no absolute variable names the directory. Node keeps one subdirectory
 * per Node version, architecture and user inside it. Per user, unlike Node's default under the temporary directory,
 * which on Linux is shared by every user and in some sessions changes with each session.
 */
export function compileCacheDirectory(name: string, context: CompileCacheContext = {}): string | undefined {
  const platform = context.platform ?? process.platform;
  const env = context.env ?? process.env;
  const underHome = (...segments: string[]): string | undefined => {
    const home = context.homedir ?? os.homedir();
    return path.isAbsolute(home) ? path.join(home, ...segments) : undefined;
  };
  const base = platform === 'win32' ? absoluteVariable(env.LOCALAPPDATA) ?? underHome('AppData', 'Local')
    : platform === 'darwin' ? underHome('Library', 'Caches')
      : absoluteVariable(env.XDG_CACHE_HOME) ?? underHome('.cache');
  return base && path.join(base, name, 'node-compile-cache');
}

/**
 * Turns on Node's compile cache for the rest of this process, in compileCacheDirectory(name). An entry of the built
 * package calls it before it imports the CLI (static imports load before any statement runs, so the entry imports the
 * rest dynamically). From source (`moduleUrl` ending in `.ts`: tsx, a test runner) it does nothing, so a test process
 * never writes a cache. A set `NODE_COMPILE_CACHE` is left to Node, which has then turned the cache on in that
 * directory already; `NODE_DISABLE_COMPILE_CACHE=1` turns it off (Node checks it). On Node 22.0 to 22.7, which lack
 * the API, with no absolute user cache directory, or when anything on the way throws, nothing happens.
 */
export function enableCompileCache(name: string, moduleUrl: string): void {
  enableCompileCacheWith(name, moduleUrl, module, process.env);
}

/** enableCompileCache with Node's `module` and the environment given: the tests' seam, not part of the light entry API. */
export function enableCompileCacheWith(name: string, moduleUrl: string, node: CompileCacheModule, env: NodeJS.ProcessEnv): void {
  if (moduleUrl.endsWith('.ts') || typeof node.enableCompileCache !== 'function' || env.NODE_COMPILE_CACHE) return;
  try {
    const directory = compileCacheDirectory(name, { env });
    if (directory) node.enableCompileCache(directory);
  } catch {
    // os.homedir() throws when HOME is unset and the user has no passwd entry. The cache only saves time: run without it.
  }
}
