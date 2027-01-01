import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { LayoutFile } from "@designplane/core";
import { registerProject } from "@designplane/core/node";
import { afterEach, describe, expect, it } from "vitest";
import { cleanUp, startTestDaemon, temporaryProject } from "./test-support.js";
import { createDesignplaneToolHost, DESIGNPLANE_MCP_INSTRUCTIONS } from "./tools.js";

afterEach(cleanUp);

const PROJECT = {
  "package.json": JSON.stringify({ name: "sample-shop" }),
  "src/design/landing/hero.frame.svelte": "<h1>Hero</h1>\n",
};

type Result = Awaited<ReturnType<ReturnType<typeof createDesignplaneToolHost>["call"]>>;
const data = (result: Result) => result.structuredContent as Record<string, unknown>;
const images = (result: Result) => result.content.filter((block) => block.type === "image");

describe("the Designplane tools", () => {
  it("offers the frame tools and the thread tools, with short instructions", () => {
    const host = createDesignplaneToolHost("/nowhere");
    const tools = host.registry.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "list_frames", "list_projects", "read_frame", "write_frame", "delete_frame", "screenshot_frame", "get_selection", "set_layout", "promote_frame", "check",
      "list_threads", "get_thread", "reply", "set_status", "claim_thread", "release_thread", "wait_for_thread",
    ].sort());
    for (const tool of tools) {
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema, tool.name).toMatchObject({ type: "object" });
    }
    expect(DESIGNPLANE_MCP_INSTRUCTIONS.split(/\s+/).length).toBeLessThan(200);
  });

  it("lists the projects on this machine without a running daemon", async () => {
    const file = join(await temporaryProject(), "designplane-projects.json");
    const [shop, blog] = [await temporaryProject(PROJECT), await temporaryProject({ "package.json": JSON.stringify({ name: "blog" }) })];
    await registerProject({ root: blog, name: "blog", now: new Date("2026-01-02T00:00:00Z") }, file);
    await registerProject({ root: shop, name: "sample-shop", framesDirectory: "src/design", now: new Date("2026-01-01T00:00:00Z") }, file);
    const host = createDesignplaneToolHost(shop, undefined, { projects: { file } });
    const result = await host.call("list_projects", {});
    expect(result.isError).toBeFalsy();
    expect(data(result).projects).toMatchObject([
      { root: shop, name: "sample-shop", current: true, running: false, canvasUrl: null, frames: 1, screens: 1 },
      { root: blog, name: "blog", current: false, running: false, canvasUrl: null, frames: null },
    ]);
  });

  it("says how to start the daemon when none runs", async () => {
    const host = createDesignplaneToolHost(await temporaryProject(PROJECT));
    const result = await host.call("list_frames", {});
    expect(result.isError).toBe(true);
    expect(data(result)).toMatchObject({ ok: false, error: { code: "daemon_unavailable" } });
    expect(JSON.stringify(data(result))).toContain("designplane dev");
  });

  it("lists, reads, writes and deletes frames through the daemon", async () => {
    const test = await startTestDaemon(PROJECT);
    const host = createDesignplaneToolHost(test.projectRoot);

    const listed = data(await host.call("list_frames", {}));
    expect(listed).toMatchObject({
      framesDirectory: "src/design", devServerOrigin: null, frames: [{ id: "landing/hero", url: null }],
      layout: { widths: [390, 768, 1440], screens: [{ name: "landing", path: null, frames: ["landing/hero"], id: "screen:landing", url: null }] },
    });

    const read = data(await host.call("read_frame", { id: "landing/hero" }));
    expect(read).toMatchObject({ source: "<h1>Hero</h1>\n" });

    // Without a dev server there is no image, and the result says why.
    const written = await host.call("write_frame", { id: "landing/cta", source: "<a href=\"#\">Go</a>\n", expectedSha256: "absent" });
    expect(data(written)).toMatchObject({ created: true, frame: { id: "landing/cta" }, url: null, diagnostics: [] });
    expect(data(written).screenshotUnavailable).toMatch(/dev server/i);
    expect(images(written)).toEqual([]);

    const conflict = await host.call("write_frame", { id: "landing/hero", source: "x", expectedSha256: "0".repeat(64), screenshot: false });
    expect(conflict.isError).toBe(true);
    expect(data(conflict)).toMatchObject({ error: { code: "conflict" } });

    expect(data(await host.call("delete_frame", { id: "landing/cta" }))).toMatchObject({ frame: { id: "landing/cta" } });
    expect((data(await host.call("list_frames", {})).frames as unknown[])).toHaveLength(1);
  });

  it("returns images once a dev server is registered", async () => {
    const test = await startTestDaemon(PROJECT);
    await test.call("POST", "/origins", { origins: [], devServerOrigin: "http://localhost:5173" });
    const host = createDesignplaneToolHost(test.projectRoot);

    const written = await host.call("write_frame", { id: "landing/hero", source: "<h1>New</h1>\n" });
    expect(data(written)).toMatchObject({ created: false, url: "http://localhost:5173/__designplane/frame/landing/hero" });
    expect(images(written)).toHaveLength(1);
    expect(test.screenshots.calls.at(-1)).toMatchObject({ widths: [1440] });

    const shots = await host.call("screenshot_frame", { id: "landing/hero", widths: [390, 768], variants: { hero: "bold" } });
    expect(data(shots)).toEqual({ id: "landing/hero", widths: [390, 768], unavailableReason: null });
    expect(images(shots)).toEqual([
      { type: "image", mimeType: "image/png", data: Buffer.from("png-390").toString("base64") },
      { type: "image", mimeType: "image/png", data: Buffer.from("png-768").toString("base64") },
    ]);

    const whole = await host.call("screenshot_frame", { id: "screen:landing", widths: [1440] });
    expect(data(whole)).toEqual({ id: "screen:landing", widths: [1440], unavailableReason: null });
    expect(test.screenshots.calls.at(-1)).toMatchObject({ urlPath: "/__designplane/screen/landing", widths: [1440] });
    expect((data(await host.call("list_frames", {})).layout as { screens: unknown[] }).screens).toMatchObject([
      { id: "screen:landing", url: "http://localhost:5173/__designplane/screen/landing" },
    ]);
  });

  it("refuses arguments that do not match a tool's schema", async () => {
    const test = await startTestDaemon(PROJECT);
    const host = createDesignplaneToolHost(test.projectRoot);
    for (const [name, args] of [["read_frame", { id: "../escape" }], ["write_frame", { id: "landing/hero" }], ["screenshot_frame", { id: "landing/hero", widths: [1] }]] as const) {
      expect((await host.call(name, args)).isError, name).toBe(true);
    }
    expect(await readFile(join(test.projectRoot, "src/design/landing/hero.frame.svelte"), "utf8")).toBe("<h1>Hero</h1>\n");
  });

  it("changes the layout in parts, reads the selection, promotes and checks", async () => {
    const test = await startTestDaemon({ ...PROJECT, "src/design/pricing/table.frame.svelte": "<table></table>\n" });
    const host = createDesignplaneToolHost(test.projectRoot);

    const layout = data(await host.call("set_layout", { widths: [390], routes: [{ id: "route-home", title: "Home", urlPath: "/" }] })).layout;
    expect(layout).toMatchObject({ widths: [390], routes: [{ id: "route-home" }], screens: [{ name: "landing" }, { name: "pricing" }] });

    // A screen's path is set with the screens, shown by list_frames, and two screens cannot share one.
    const screens = [{ name: "landing", path: "/", frames: ["landing/hero"] }, { name: "pricing", path: "/pricing/", frames: ["pricing/table"] }];
    expect(data(await host.call("set_layout", { screens })).layout).toMatchObject({ widths: [390], screens: [{ name: "landing", path: "/" }, { name: "pricing", path: "/pricing" }] });
    expect((data(await host.call("list_frames", {})).layout as { screens: unknown[] }).screens).toMatchObject([{ name: "landing", path: "/" }, { name: "pricing", path: "/pricing" }]);
    for (const bad of [[{ ...screens[0], path: "/pricing?plan=pro" }], [screens[0], { ...screens[1], path: "/" }]]) {
      expect((await host.call("set_layout", { screens: bad })).isError).toBe(true);
    }
    expect(JSON.parse(await readFile(join(test.projectRoot, "src/design/designplane.json"), "utf8"))).toMatchObject({ screens: [{ path: "/" }, { path: "/pricing" }] });

    // A screen sent without a path keeps it, a screen left out stays, and null removes a path.
    const screensAfter = async (sent: unknown[]) => (data(await host.call("set_layout", { screens: sent })).layout as LayoutFile).screens;
    expect(await screensAfter([{ name: "pricing", frames: ["pricing/table"] }])).toEqual([
      { name: "pricing", path: "/pricing", frames: ["pricing/table"] }, { name: "landing", path: "/", frames: ["landing/hero"] },
    ]);
    expect(await screensAfter([{ name: "landing", path: "/home", frames: ["landing/hero"] }])).toEqual([
      { name: "landing", path: "/home", frames: ["landing/hero"] }, { name: "pricing", path: "/pricing", frames: ["pricing/table"] },
    ]);
    expect(await screensAfter([{ name: "pricing", path: null, frames: ["pricing/table"] }])).toEqual([
      { name: "pricing", frames: ["pricing/table"] }, { name: "landing", path: "/home", frames: ["landing/hero"] },
    ]);
    expect((data(await host.call("set_layout", { widths: [390] })).layout as LayoutFile).screens).toEqual([
      { name: "pricing", frames: ["pricing/table"] }, { name: "landing", path: "/home", frames: ["landing/hero"] },
    ]);

    expect(data(await host.call("get_selection", {}))).toMatchObject({ selection: null });

    const promoted = data(await host.call("promote_frame", { id: "pricing/table", to: "src/lib/PricingTable.svelte" }));
    expect(promoted).toMatchObject({ from: "src/design/pricing/table.frame.svelte", to: "src/lib/PricingTable.svelte" });
    expect(promoted).not.toHaveProperty("layout");
    expect(await readFile(join(test.projectRoot, "src/lib/PricingTable.svelte"), "utf8")).toBe("<table></table>\n");

    expect(data(await host.call("check", {}))).toEqual({ ok: true, problems: [] });
  });

  it("reaches the shared thread tools on the same daemon", async () => {
    const test = await startTestDaemon(PROJECT);
    const host = createDesignplaneToolHost(test.projectRoot);
    expect(data(await host.call("list_threads", {}))).toMatchObject({ threads: [] });
    expect(data(await host.call("wait_for_thread", { timeoutSeconds: 0 }))).toEqual({ outcome: "timeout", threads: [] });
  });

  describe("wait_for_thread on a real daemon", () => {
    type Test = Awaited<ReturnType<typeof startTestDaemon>>;
    type Waited = { outcome: string; threads: { id: string; status: string; newMessages: { id: string; text: string }[] }[] };
    let count = 0;
    async function say(daemon: Test["daemon"], threadId: string, text: string): Promise<string> {
      const clientMessageId = `client-${String(count += 1).padStart(6, "0")}`;
      const form = new FormData();
      form.append("message", new Blob([JSON.stringify({ text, author: { kind: "user", name: null }, runAgent: false, clientMessageId })], { type: "application/json" }));
      const posted = await fetch(`${daemon.url}/iteration/threads/${threadId}/messages`, { method: "POST", headers: { authorization: `Bearer ${daemon.info.token}` }, body: form });
      expect(posted.status).toBe(201);
      return clientMessageId;
    }
    const thread = async (test: Test) => ((await test.call("POST", "/iteration/threads", { kind: "comment" })).body.thread as { id: string }).id;
    const wait = async (host: ReturnType<typeof createDesignplaneToolHost>, agent: string, timeoutSeconds = 0) => data(await host.call("wait_for_thread", { agent, timeoutSeconds })) as Waited;
    const heard = (waited: Waited) => waited.threads.flatMap(({ newMessages }) => newMessages.map(({ id }) => id));

    it("brings a message the user adds while the agent works, once, and the agent's done does not hide it", async () => {
      const test = await startTestDaemon(PROJECT);
      const host = createDesignplaneToolHost(test.projectRoot);
      const threadId = await thread(test);
      const waiting = wait(host, "Codex", 10);
      const first = await say(test.daemon, threadId, "Make it blue");
      expect(heard(await waiting)).toEqual([first]);
      await host.call("claim_thread", { threadId, agent: "Codex" });
      await host.call("set_status", { threadId, status: "working" });
      const second = await say(test.daemon, threadId, "And larger");
      await host.call("reply", { threadId, text: "It is blue.", agent: "Codex" });
      expect(data(await host.call("set_status", { threadId, status: "done" }))).toMatchObject({ thread: { status: "open", needsAgent: false, claimedBy: "Codex" } });
      const next = await wait(host, "Codex");
      expect(next.threads).toMatchObject([{ id: threadId, newMessages: [{ id: second, text: "And larger" }] }]);
      expect(heard(await wait(host, "Codex"))).toEqual([]);
      expect(data(await host.call("set_status", { threadId, status: "done" }))).toMatchObject({ thread: { status: "done" } });
    });

    it("gives a message to one of two agents that wait together, and counts one an agent read by itself as read", async () => {
      const test = await startTestDaemon(PROJECT);
      const [one, two] = [createDesignplaneToolHost(test.projectRoot), createDesignplaneToolHost(test.projectRoot)];
      const threadId = await thread(test);
      const waiting = [wait(one, "Codex", 2), wait(two, "Claude Code", 2)];
      const id = await say(test.daemon, threadId, "Make it blue");
      expect((await Promise.all(waiting)).flatMap(heard)).toEqual([id]);
      await say(test.daemon, threadId, "And larger");
      await one.call("get_thread", { threadId, agent: "Codex" });
      expect([...heard(await wait(one, "Codex")), ...heard(await wait(two, "Claude Code"))]).toEqual([]);
    });

    it("brings a message after the call was cancelled and after the daemon started again", async () => {
      const test = await startTestDaemon(PROJECT);
      const host = createDesignplaneToolHost(test.projectRoot);
      const threadId = await thread(test);
      const cancel = new AbortController();
      const cancelled = host.call("wait_for_thread", { agent: "Codex", timeoutSeconds: 30 }, cancel.signal);
      await expect.poll(async () => (await test.call("GET", "/iteration/outside-agents")).body.agents).toHaveLength(1);
      cancel.abort();
      expect((await cancelled).isError).toBe(true);
      const id = await say(test.daemon, threadId, "Make it blue");
      await test.daemon.close();
      const again = await startTestDaemon({}, { projectRoot: test.projectRoot });
      expect(heard(await wait(host, "Codex", 5))).toEqual([id]);
      expect(heard(await wait(host, "Codex"))).toEqual([]);
      const later = await say(again.daemon, threadId, "And larger");
      expect(heard(await wait(createDesignplaneToolHost(test.projectRoot), "Claude Code"))).toEqual([later]);
    });
  });
});
