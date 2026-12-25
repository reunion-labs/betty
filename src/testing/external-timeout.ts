// A test that starts a real external process (Git, npm, a shell script, a child Node process) gets a time budget that
// scales with the machine it runs on, so a slow CI runner does not fail it while a developer machine keeps the tight
// default. The budget is written in the test as its default (`externalTimeout(60_000)`) and is multiplied by
// `TEST_EXTERNAL_TIMEOUT_SCALE` when that variable is set to a number of at least 1; unset or empty means 1, so a
// local run is exactly what the number says. There is deliberately no retry: a real hang still fails, only later.
//
// Not a vitest-only file: the vitest configs of every package call it in the main process for the global
// `testTimeout` and `hookTimeout`, and the tests call it in their worker (the variable is inherited). It must not be
// cleared by the shared setup file (`isolate-user-config.ts` clears only session variables and product prefixes).

/** The environment variable that multiplies every external-process test budget. */
export const EXTERNAL_TIMEOUT_SCALE_VARIABLE = 'TEST_EXTERNAL_TIMEOUT_SCALE';

/**
 * The multiplier set by `TEST_EXTERNAL_TIMEOUT_SCALE`: 1 when it is unset or empty. A value that is not a finite
 * number of at least 1 throws, so a typo in a CI configuration cannot silently turn a budget off or shrink it.
 */
export function externalTimeoutScale(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env[EXTERNAL_TIMEOUT_SCALE_VARIABLE] ?? '').trim();
  if (raw === '') {
    return 1;
  }
  const scale = Number(raw);
  if (!Number.isFinite(scale) || scale < 1) {
    throw new Error(`${EXTERNAL_TIMEOUT_SCALE_VARIABLE} must be a number of at least 1 (got "${raw}")`);
  }
  return scale;
}

/** A budget in milliseconds for a test that starts a real external process: `ms` times the scale, rounded up. */
export function externalTimeout(ms: number, env: NodeJS.ProcessEnv = process.env): number {
  return Math.ceil(ms * externalTimeoutScale(env));
}
