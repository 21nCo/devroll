import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { runCli } from "../../src/cli/index.js";
import { CaddyProxyController } from "../../src/proxy/index.js";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

const tempDir = temporaryDirectories(afterEach);
afterEach(() => { vi.restoreAllMocks(); });

it("refuses --dry-run for proxy restart and restarts nothing", async () => {
  const restart = vi.spyOn(CaddyProxyController.prototype, "restart").mockResolvedValue({ outcome: "no-routes" });
  const cwd = tempDir("devfn-proxy-restart-");
  let stderr = "";
  const run = async (...args: string[]) => await runCli(["proxy", "restart", ...args, "--state-dir", path.join(cwd, "state")], { cwd, stdout: () => undefined, stderr: (text) => { stderr += text; } });
  expect(await run("--dry-run")).toBe(1);
  expect(stderr).toContain("proxy restart has no --dry-run, so nothing was stopped.");
  expect(restart).not.toHaveBeenCalled();
  expect(await run()).toBe(0);
  expect(restart).toHaveBeenCalledOnce();
});
