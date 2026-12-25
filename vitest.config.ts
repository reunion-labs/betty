import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { externalTimeout } from './src/testing/external-timeout.ts';

export default defineConfig({
  test: {
    environment: 'node',
    // Every test file runs without the caller's proxy, injected Git config and leftover product variables, and with its
    // own empty user config directory (never the real ~/.config or global Hooks): the shared setup file.
    setupFiles: [fileURLToPath(new URL('./src/testing/isolate-user-config.ts', import.meta.url))],
    include: ['src/**/*.test.ts'],
    // The default budget of a test that starts real Git or child processes; `TEST_EXTERNAL_TIMEOUT_SCALE` stretches it
    // (and the explicit budgets in the tests) on a slow CI runner. See `src/testing/external-timeout.ts`.
    testTimeout: externalTimeout(30000),
    hookTimeout: externalTimeout(30000),
    // Lifecycle integration files create many temporary Git repositories and
    // subprocesses. Capping file workers prevents I/O contention from turning
    // deterministic Git operations into publish-gate timeouts.
    minWorkers: 1,
    maxWorkers: 2,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.ts'],
      // The test support (src/test-support/) is test code shared by test files: neither built nor measured.
      exclude: ['src/**/*.test.ts', 'src/types.ts', 'src/test-support/**'],
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100
      }
    }
  }
});
