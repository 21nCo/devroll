import { defineConfig } from "vitest/config";

export default defineConfig({
  // Pure logic runs in Node; the bridge tests ask for jsdom themselves.
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
