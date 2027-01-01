import { defineConfig } from "@playwright/test";

// One worker: each example runs one dev server with its daemon, and the tests of an example share it.
export default defineConfig({
  testDir: "./test",
  testMatch: "**/*.pw.ts",
  outputDir: "./test-results",
  forbidOnly: Boolean(process.env.CI),
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  // The pages of plugins are held by rules each engine enforces in its own way; the canvas is driven in Chromium.
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", testMatch: "**/places*.pw.ts", use: { browserName: "webkit" } },
    { name: "firefox", testMatch: "**/places.pw.ts", use: { browserName: "firefox" } },
  ],
  use: {
    headless: true,
    viewport: { width: 1600, height: 1000 },
    trace: "retain-on-failure",
  },
});
