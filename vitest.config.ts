import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    setupFiles: ['test/setup.ts'],
    // Each worker has its own database (see test/setup.ts), so files can run in parallel.
    // Several suites may share the machine (TEST_DB_PREFIX): a slow test is not a failed one.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    maxWorkers: 4,
  },
});
