import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    fileParallelism: false,
    include: ['test/**/*.test.ts'],
    // Browser-backed suites start dev servers and Chromium sessions in their hooks.
    hookTimeout: 120_000,
    testTimeout: 60_000,
  },
});
