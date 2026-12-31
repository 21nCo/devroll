import { defineConfig } from "vitest/config";

export default defineConfig({
  // Some tests start real Vite servers on temporary projects.
  test: { environment: "node", include: ["src/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 30_000 },
});
