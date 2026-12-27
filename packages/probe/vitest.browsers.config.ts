import { defineConfig } from 'vitest/config';

// Explicit acceptance gate requiring the matching Firefox and WebKit installations.
export default defineConfig({ test: { fileParallelism: false, include: ['test/browser-runner/browser-engine-matrix.acceptance.ts'] } });
