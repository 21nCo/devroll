import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { checkControlsOption, MAX_PRESET_STEPS, MAX_PRESETS } from "./controls-config.js";
import { iterbar, type ControlsOption } from "./index.js";

const signedOut: ControlsOption = {
  presets: [
    {
      id: "signed-out",
      label: "Signed out, offline",
      steps: [
        { control: "session.role", input: "guest" },
        { control: "network.offline", input: true },
        { control: "inbox.seed", input: { asks: 3, urgent: [1, 2] } },
        { control: "inbox.clear" },
      ],
    },
  ],
  groups: ["Session", "Inbox"],
  shortcut: "mod+shift+d",
};

describe("checkControlsOption", () => {
  it("returns the checked config, frozen, with every field present", () => {
    const config = checkControlsOption(signedOut);
    expect(config).toEqual({
      presets: [
        {
          id: "signed-out",
          label: "Signed out, offline",
          steps: [
            { control: "session.role", input: "guest" },
            { control: "network.offline", input: true },
            { control: "inbox.seed", input: { asks: 3, urgent: [1, 2] } },
            { control: "inbox.clear" },
          ],
        },
      ],
      groups: ["Session", "Inbox"],
      shortcut: "Mod+Shift+D",
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.presets[0]!.steps[0])).toBe(true);
    expect(checkControlsOption({})).toEqual({ presets: [], groups: [], shortcut: null });
  });

  it("copies step input, so later changes to the option do not reach the page", () => {
    const input = { asks: 1 };
    const config = checkControlsOption({ presets: [{ id: "p", label: "P", steps: [{ control: "c", input }] }] });
    input.asks = 2;
    expect(config.presets[0]!.steps[0]!.input).toEqual({ asks: 1 });
  });

  it.each([
    ["an option that is not an object", [], /controls must be an object/],
    ["an unknown key", { presets: [], shortcuts: "Mod+D" }, /controls has an unknown key "shortcuts"; its keys are presets, groups, shortcut/],
    ["a preset with an unknown key", { presets: [{ id: "p", label: "P", steps: [{ control: "c" }], run: [] }] }, /controls\.presets\[0\] has an unknown key "run"/],
    ["a step with an unknown key", { presets: [{ id: "p", label: "P", steps: [{ control: "c", value: 1 }] }] }, /controls\.presets\[0\]\.steps\[0\] has an unknown key "value"/],
    ["a step without control", { presets: [{ id: "p", label: "P", steps: [{ input: true }] }] }, /controls\.presets\[0\]\.steps\[0\] needs a control/],
    ["a step whose control is not an id", { presets: [{ id: "p", label: "P", steps: [{ control: "bad id" }] }] }, /steps\[0\]\.control must be a control id/],
    ["a step whose input is not JSON", { presets: [{ id: "p", label: "P", steps: [{ control: "c", input: Number.NaN }] }] }, /steps\[0\]\.input must be JSON/],
    ["a preset without steps", { presets: [{ id: "p", label: "P", steps: [] }] }, /controls\.presets\[0\]\.steps must list 1 to 50 steps/],
    ["a preset without an id", { presets: [{ label: "P", steps: [{ control: "c" }] }] }, /controls\.presets\[0\]\.id must be 1 to 64/],
    ["a preset without a label", { presets: [{ id: "p", steps: [{ control: "c" }] }] }, /controls\.presets\[0\]\.label must be a non-empty string/],
    ["a repeated preset id", { presets: [{ id: "p", label: "P", steps: [{ control: "c" }] }, { id: "p", label: "Q", steps: [{ control: "c" }] }] }, /controls\.presets\[1\]\.id repeats the preset id "p"/],
    ["presets that are not an array", { presets: {} }, /controls\.presets must be an array/],
    ["groups that are not an array", { groups: "Session" }, /controls\.groups must be an array/],
    ["an empty group name", { groups: ["Session", " "] }, /controls\.groups\[1\] must be a non-empty string/],
    ["a repeated group", { groups: ["Session", "Session"] }, /controls\.groups\[1\] repeats the group "Session"/],
  ])("rejects %s with a clear error", (_name, option, message) => {
    expect(() => checkControlsOption(option)).toThrow(message);
    expect(() => iterbar({ controls: option as ControlsOption })).toThrow(message);
  });

  it("rejects more presets or steps than the limits", () => {
    const step = { control: "c" };
    const presets = Array.from({ length: MAX_PRESETS + 1 }, (_, index) => ({ id: `p${index}`, label: "P", steps: [step] }));
    expect(() => checkControlsOption({ presets })).toThrow(/at most 100 presets/);
    const steps = Array.from({ length: MAX_PRESET_STEPS + 1 }, () => step);
    expect(() => checkControlsOption({ presets: [{ id: "p", label: "P", steps }] })).toThrow(/must list 1 to 50 steps/);
  });

  it.each([
    ["Mod+Shift+D", "Mod+Shift+D"],
    ["shift+ctrl+k", "Ctrl+Shift+K"],
    ["Alt+.", "Alt+."],
    ["Cmd+F2", "Meta+F2"],
    ["Mod++", "Mod++"],
    ["Ctrl+escape", "Ctrl+Escape"],
  ])("accepts the key combination %j as %j", (shortcut, written) => {
    expect(checkControlsOption({ shortcut }).shortcut).toBe(written);
  });

  it.each(["d", "Shift+D", "Mod+", "Mod+Shift", "Mod+Mod+D", "Hyper+D", "Mod+DD", "Mod+F13", "", 1])(
    "rejects the shortcut %j, which is not a key combination",
    (shortcut) => {
      expect(() => checkControlsOption({ shortcut })).toThrow(/controls\.shortcut must be a key combination/);
    },
  );
});

describe("the controls config in vite dev", () => {
  let root: string;
  let server: ViteDevServer | null = null;

  afterEach(async () => {
    await server?.close();
    server = null;
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function clientModule(controls?: ControlsOption): Promise<string> {
    root = await mkdtemp(join(tmpdir(), "iterbar-controls-config-"));
    await writeFile(join(root, "index.html"), "<!doctype html><p>App</p>");
    server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [iterbar(controls === undefined ? {} : { controls })],
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true },
    });
    const loaded = await server.environments.client.pluginContainer.load("\0iterbar:client");
    return typeof loaded === "string" ? loaded : (loaded as { code: string }).code;
  }

  it("sets the presets, group order and shortcut on the page before the bar mounts", async () => {
    const code = await clientModule(signedOut);
    const statement = code.split("\n").find((line) => line.includes('Symbol.for("iterbar.controls.config.v1")'));
    expect(statement).toBeDefined();
    expect(code.indexOf(statement!)).toBeLessThan(code.indexOf("mountIterbarBar({"));
    const page: Record<symbol, unknown> = {};
    runInNewContext(statement!, { globalThis: page, Object, Symbol });
    expect(JSON.parse(JSON.stringify(page[Symbol.for("iterbar.controls.config.v1")]))).toEqual(checkControlsOption(signedOut));
  });

  it("escapes < in the config, so a label cannot close a script element", async () => {
    const code = await clientModule({ presets: [{ id: "p", label: "</script><b>", steps: [{ control: "c" }] }] });
    expect(code).not.toContain("</script>");
    expect(code).toContain("\\u003c/script>");
  });

  it("sets no controls config when the option is left out", async () => {
    const code = await clientModule();
    expect(code).not.toContain("iterbar.controls.config");
    expect(code).toContain("mountIterbarBar({");
  });
});
