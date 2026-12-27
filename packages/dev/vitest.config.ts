import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    env: {
      DEVFN_FORWARD_ANCHOR_FILE: "/nonexistent/devfn-forward-anchor",
      DEVFN_PROXY_SUPERVISOR: "off",
    },
    fileParallelism: process.env.DEVFN_REAL_PROXY !== "1",
    globalSetup: ["./test-support/leak-guard.mjs", "./test-support/occupy-default-proxy-ports.mjs"],
    setupFiles: ["./test-support/proxy-ports.setup.mjs", "./test/core/leak-guard.setup.ts"],
  },
});
