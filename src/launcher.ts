#!/usr/bin/env node
// The `bin` of the core's own default distribution. A distribution that wraps the
// core has its own bin that establishes its distribution and calls `launch`.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { enableCompileCache } from './compile-cache.js';
import { cliName } from './distribution.js';
import { launch } from './launch.js';

/* c8 ignore next 5 -- Direct installed shebang is exercised by subprocess integration tests. */
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Before launch() imports the CLI of the active generation, so the whole CLI loads with the cache.
  enableCompileCache(cliName(), import.meta.url);
  await launch();
}
