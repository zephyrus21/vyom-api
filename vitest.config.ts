import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    setupFiles: ['test/setup.ts'],
    // Each worker has its own database (see test/setup.ts), so files can run in parallel.
    maxWorkers: 4,
  },
});
