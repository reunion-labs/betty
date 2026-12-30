import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { enableCompileCache } from './compile-cache.js';
import { bundledPlugins, cliName, getDistribution } from './distribution.js';
import type { WorkerKind } from './worker-command.js';

/**
 * Runs one detached worker: `update`, `pool <root> <repo>`, `hooks <root> <run id>`
 * or `describe`, which prints the distribution the worker runs under. A
 * distribution's `dist/worker.js` establishes its distribution and then calls this.
 * Each kind imports only its own modules, so this module stays light: the update
 * worker never loads the CLI, the Hook runner or the pool.
 */
export async function runWorker(args: string[]): Promise<void> {
  const kind = args[0] as WorkerKind | undefined;
  if (kind === 'update') await (await import('./update.js')).executeUpdate({ automatic: true });
  else if (kind === 'pool') await (await import('./pool-dispatch.js')).runPoolFillWorker(args[1], args[2]);
  else if (kind === 'hooks') {
    await (await import('./hooks.js')).executeHookRun(args[1], args[2]);
    await (await import('./hooks-interrupt.js')).endInterrupted();
  } else if (kind === 'describe') {
    const { identity, packageRoot, version } = getDistribution();
    process.stdout.write(`${JSON.stringify({ identity, packageRoot, version, plugins: bundledPlugins().map((plugin) => plugin.name) })}\n`);
  } else {
    process.stderr.write(`Unknown worker kind: ${kind ?? '(none)'}\n`);
    process.exitCode = 2;
  }
}

/* c8 ignore next 5 -- Direct worker entry is exercised by subprocess integration tests. */
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The default distribution's worker: the cache is on before the kind's modules load.
  enableCompileCache(cliName(), import.meta.url);
  await runWorker(process.argv.slice(2));
}
