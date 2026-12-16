import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { checkControlsOption, MAX_PRESET_STEPS, MAX_PRESETS, type ControlsJson } from "./controls-config.js";
import { CLIENT_ID, CONTROLS_CONFIG_ID, iterbar, type ControlsOption } from "./index.js";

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
    // eslint-disable-next-line no-sparse-arrays
    ["a hole in presets", { presets: [, { id: "p", label: "P", steps: [{ control: "c" }] }] }, /controls\.presets\[0\] must be an object/],
    ["a hole in steps", { presets: [{ id: "p", label: "P", steps: new Array(1) }] }, /controls\.presets\[0\]\.steps\[0\] must be an object/],
    ["a hole in groups", { groups: new Array(1) }, /controls\.groups\[0\] must be a non-empty string/],
    ["a hole in step input", { presets: [{ id: "p", label: "P", steps: [{ control: "c", input: new Array(2) }] }] }, /steps\[0\]\.input must be JSON/],
    [
      "step input with a getter",
      { presets: [{ id: "p", label: "P", steps: [{ control: "c", input: { get n() { return 1; } } }] }] },
      /steps\[0\]\.input must be JSON/,
    ],
  ])("rejects %s with a clear error", (_name, option, message) => {
    expect(() => checkControlsOption(option)).toThrow(message);
    expect(() => iterbar({ controls: option as ControlsOption })).toThrow(message);
  });

  it("reads array input through its own data properties only", () => {
    const throwing: unknown[] = [1];
    Object.defineProperty(throwing, 0, { get: () => { throw new Error("getter ran"); }, enumerable: true });
    const option = (input: unknown) => ({ presets: [{ id: "p", label: "P", steps: [{ control: "c", input }] }] });
    expect(() => checkControlsOption(option(throwing))).toThrow(/steps\[0\]\.input must be JSON/);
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
    ["Mod+delete", "Mod+Delete"],
  ])("accepts the key combination %j as %j", (shortcut, written) => {
    expect(checkControlsOption({ shortcut }).shortcut).toBe(written);
  });

  it.each(["d", "Shift+D", "Mod+", "Mod+Shift", "Mod+Mod+D", "Hyper+D", "Mod+DD", "Mod+F13", "constructor+D", "toString+D", "", 1])(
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

  async function start(controls?: ControlsOption): Promise<ViteDevServer> {
    root = await mkdtemp(join(tmpdir(), "iterbar-controls-config-"));
    await writeFile(join(root, "index.html"), '<!doctype html><head><script type="module" src="/src/main.js"></script></head><p>App</p>');
    server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [iterbar(controls === undefined ? {} : { controls })],
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true },
    });
    return server;
  }

  async function load(dev: ViteDevServer, id: string): Promise<string> {
    const loaded = await dev.environments.client.pluginContainer.load(id);
    return typeof loaded === "string" ? loaded : (loaded as { code: string }).code;
  }

  /** What the config module sets on a page. */
  function pageConfig(code: string): unknown {
    const page: Record<symbol, unknown> = {};
    runInNewContext(code, { globalThis: page, Object, Symbol, JSON });
    return page[Symbol.for("iterbar.controls.config.v1")];
  }

  it("sets the presets, group order and shortcut on the page before the app's entry runs", async () => {
    const dev = await start(signedOut);
    const html = await dev.transformIndexHtml("/", await readFile(join(root, "index.html"), "utf8"));
    const configScript = '<script type="module" src="/@id/__x00__iterbar:controls-config"></script>';
    expect(html).toContain(configScript);
    expect(html.indexOf(configScript)).toBeLessThan(html.indexOf("/src/main.js"));
    expect(html.indexOf(configScript)).toBeLessThan(html.indexOf(`/@id/${CLIENT_ID}`));

    const resolved = await dev.environments.client.pluginContainer.resolveId(CONTROLS_CONFIG_ID);
    const code = await load(dev, resolved!.id);
    expect(pageConfig(code)).toEqual(checkControlsOption(signedOut));
    // Pages Vite does not serve (SvelteKit) get it through the client module, ahead of the bar.
    expect(await load(dev, "\0iterbar:client")).toMatch(new RegExp(`^import "${CONTROLS_CONFIG_ID}";\\nimport \\{ mountIterbarBar \\}`));
    // The client module's import is served from the same URL as the page's script, so the browser runs it once.
    const client = await dev.transformRequest(CLIENT_ID);
    expect(client?.code).toContain('import "/@id/__x00__iterbar:controls-config";');
  });

  it("keeps an own __proto__ key in step input as a key", async () => {
    const input = JSON.parse('{"__proto__":{"a":1},"b":"</script>"}') as ControlsJson;
    const dev = await start({ presets: [{ id: "p", label: "P", steps: [{ control: "c", input }] }] });
    const code = await load(dev, "\0iterbar:controls-config");
    expect(code).not.toContain("</script>");
    const config = pageConfig(code) as { presets: { steps: { input: object }[] }[] };
    const served = config.presets[0]!.steps[0]!.input;
    expect(Object.getPrototypeOf(served)).toBe(Object.prototype);
    expect(Object.keys(served)).toEqual(["__proto__", "b"]);
    expect(Object.getOwnPropertyDescriptor(served, "__proto__")?.value).toEqual({ a: 1 });
  });

  it("adds no config script and sets no config when the option is left out", async () => {
    const dev = await start();
    const html = await dev.transformIndexHtml("/", await readFile(join(root, "index.html"), "utf8"));
    expect(html).not.toContain(CONTROLS_CONFIG_ID);
    const client = await load(dev, "\0iterbar:client");
    expect(client).not.toContain(CONTROLS_CONFIG_ID);
    expect(client).toContain("mountIterbarBar({");
  });
});
