import { chmod, cp, lstat, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { designplaneEventSchema, projectInfoSchema, WS_PROTOCOL, WS_TOKEN_PROTOCOL_PREFIX, type DesignplaneEvent, type LayoutFile } from "@designplane/core";
import { openFilePath, readDaemonInfo } from "@designplane/core/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { CANVAS_HTML, cleanUp, startTestDaemon, temporaryDirectory, temporaryProject, type TestDaemon } from "../test-support.js";
import { designplaneDaemonClient } from "../tools.js";
import { canvasCsp } from "./daemon.js";
import { ProjectState, type ProjectStateOptions } from "./routes.js";

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanUp();
});

const HERO = "<section><h1>Hero</h1></section>\n";
const PROJECT = {
  "designplane.config.json": JSON.stringify({ agentChat: true }),
  "package.json": JSON.stringify({ name: "sample-shop" }),
  "src/design/landing/hero.frame.svelte": HERO,
  "src/design/pricing/table.frame.tsx": "export default function Table() {\n  return <table />;\n}\n",
};

it("keeps MCP comments available with chat off and rejects built-in commands", async () => {
  const test = await startTestDaemon({});
  expect((await test.call("GET", "/info")).body.agentChat).toBe(false);
  expect((await test.call("GET", "/iteration/agent-homes")).body.homes).toEqual([]);
  expect((await test.call("POST", "/iteration/threads", { kind: "chat" })).status).toBe(400);
  const made = await test.call("POST", "/iteration/threads", { kind: "comment" });
  expect(made.body.thread).toMatchObject({ kind: "comment", recipient: "outside", agent: null });
  const { id } = made.body.thread as { id: string };
  const client = designplaneDaemonClient(test.projectRoot);
  const author = { kind: "user", name: null } as const;
  await expect(client.postMessage(id, { text: "Run locally", runAgent: true, author, clientMessageId: "test-run" })).rejects.toMatchObject({ code: "invalid_request" });
  await client.postMessage(id, { text: "Move this label", runAgent: false, author, clientMessageId: "test-comment" });
  const waiting = await client.waitForMessages({ agent: "test-agent", timeoutMs: 0 });
  expect(waiting?.deliveries).toMatchObject([{ thread: { id, messages: [{ text: "Move this label" }] } }]);
});

it("refuses writes from the MCP client of a copy with no daemon of its own", async () => {
  const { projectRoot } = await startTestDaemon(PROJECT);
  const original = designplaneDaemonClient(projectRoot);
  const created = await original.request("POST", "/iteration/threads", { json: { kind: "chat" } }) as { thread: { id: string } };
  const copy = await temporaryDirectory("copied-project");
  await cp(projectRoot, copy, { recursive: true });
  const copied = designplaneDaemonClient(copy);
  await expect(copied.setStatus(created.thread.id, "done")).rejects.toMatchObject({
    code: "daemon_unavailable",
    message: expect.stringContaining("No Designplane daemon is running for this project."),
  });
  expect((await original.getThread(created.thread.id)).status).toBe("open");
});

/** A request with headers a browser sets and `fetch` may refuse to send. */
function browserGet(url: string, headers: Record<string, string>): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    request(url, { method: "GET", headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
    }).on("error", reject).end();
  });
}

const NAVIGATION = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none" };

interface EventStream {
  /** Resolves with the first event of the type that arrives, or that already has. */
  next<Type extends DesignplaneEvent["type"]>(type: Type): Promise<Extract<DesignplaneEvent, { type: Type }>>;
  close(): void;
}

async function openEvents({ daemon }: TestDaemon): Promise<EventStream> {
  const socket = new WebSocket(`${daemon.url.replace("http", "ws")}/events`, [WS_PROTOCOL, `${WS_TOKEN_PROTOCOL_PREFIX}${daemon.info.token}`]);
  const seen: DesignplaneEvent[] = [];
  const waiting: (() => void)[] = [];
  socket.on("message", (data: Buffer) => {
    const parsed = designplaneEventSchema.safeParse(JSON.parse(data.toString("utf8")));
    if (!parsed.success) return;
    seen.push(parsed.data);
    for (const wake of waiting.splice(0)) wake();
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  return {
    async next(type) {
      for (;;) {
        const index = seen.findIndex((event) => event.type === type);
        if (index !== -1) return seen.splice(index, 1)[0] as never;
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
    },
    close: () => socket.close(),
  };
}

describe("the Designplane daemon", () => {
  it("says so when its port is taken, and leaves the project free for the next start", async () => {
    const taken = await startTestDaemon(PROJECT);
    const projectRoot = await temporaryProject(PROJECT);
    await expect(startTestDaemon({}, { projectRoot, port: taken.daemon.info.port })).rejects.toThrow(/EADDRINUSE|in use/);
    await startTestDaemon({}, { projectRoot });
  });

  it("fails, and does not hang, when the file that opens the canvas cannot be written", async () => {
    const projectRoot = await temporaryProject({ ...PROJECT, ".designplane/open.html/in-the-way.txt": "" });
    await expect(startTestDaemon({}, { projectRoot })).rejects.toThrow(/EISDIR|ENOTEMPTY|EEXIST|EPERM/);
    expect(await readDaemonInfo(projectRoot)).toBeNull();
    await rm(join(projectRoot, ".designplane/open.html"), { recursive: true });
    await startTestDaemon({}, { projectRoot });
  });

  it("publishes where it listens and describes the project", async () => {
    const test = await startTestDaemon(PROJECT);
    const { daemon, projectRoot } = test;
    expect(daemon.url).toBe(`http://127.0.0.1:${daemon.info.port}`);
    expect(await readDaemonInfo(projectRoot)).toMatchObject({ port: daemon.info.port, token: daemon.info.token, projectRoot, devServerOrigin: null });
    expect(await readFile(join(projectRoot, ".designplane", ".gitignore"), "utf8")).toBe("*\n");

    const info = await test.call("GET", "/info");
    expect(info.status).toBe(200);
    expect(projectInfoSchema.parse(info.body)).toMatchObject({ name: "sample-shop", root: projectRoot, framesDirectory: "src/design", devServerOrigin: null, frameworks: ["react", "svelte"] });

    await daemon.close();
    expect(await readDaemonInfo(projectRoot)).toBeNull();
  });

  it("refuses requests without the token and a second daemon for the same project", async () => {
    const test = await startTestDaemon(PROJECT);
    expect((await fetch(`${test.daemon.url}/frames`)).status).toBe(401);
    expect((await fetch(`${test.daemon.url}/frames`, { headers: { authorization: "Bearer not-the-token" } })).status).toBe(401);
    await expect(startTestDaemon({}, { projectRoot: test.projectRoot })).rejects.toMatchObject({ code: "EEXIST" });
    // The first daemon is untouched by the failed start.
    expect((await test.call("GET", "/frames")).status).toBe(200);
  });

  it("lists, reads, writes and deletes frames", async () => {
    const test = await startTestDaemon(PROJECT);
    const listed = await test.call("GET", "/frames");
    expect((listed.body.frames as { id: string }[]).map((frame) => frame.id).sort()).toEqual(["landing/hero", "pricing/table"]);

    const read = await test.call("GET", "/frame?id=landing/hero");
    expect(read.body).toMatchObject({ frame: { id: "landing/hero", framework: "svelte", filePath: "src/design/landing/hero.frame.svelte" }, source: HERO });

    const created = await test.call("POST", "/frame", { id: "landing/footer", source: "<footer>Bye</footer>\n", expectedSha256: "absent" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ created: true, frame: { id: "landing/footer", framework: "svelte" }, diagnostics: [] });
    expect(await readFile(join(test.projectRoot, "src/design/landing/footer.frame.svelte"), "utf8")).toBe("<footer>Bye</footer>\n");

    expect((await test.call("POST", "/frame", { id: "landing/footer", source: "x", expectedSha256: "absent" })).status).toBe(409);
    const stale = await test.call("POST", "/frame", { id: "landing/hero", source: "x", expectedSha256: "0".repeat(64) });
    expect(stale).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    const updated = await test.call("POST", "/frame", { id: "landing/hero", source: "<h1>New</h1>\n", expectedSha256: read.body.sha256 });
    expect(updated).toMatchObject({ status: 200, body: { created: false } });

    expect((await test.call("DELETE", "/frame?id=landing/footer")).status).toBe(200);
    await expect(stat(join(test.projectRoot, "src/design/landing/footer.frame.svelte"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await test.call("GET", "/frame?id=landing/footer")).status).toBe(404);
  });

  it("validates bodies and keeps frame ids inside the frames directory", async () => {
    const test = await startTestDaemon(PROJECT);
    for (const id of ["../../package", "landing/../../x", "Landing/Hero", "landing"]) {
      expect((await test.call("POST", "/frame", { id, source: "x" })).status, id).toBe(400);
      expect((await test.call("GET", `/frame?id=${encodeURIComponent(id)}`)).status, id).toBe(400);
    }
    expect((await test.call("POST", "/frame", { id: "landing/hero" })).status).toBe(400);
    expect((await test.call("POST", "/origins", { origins: ["javascript:alert(1)"] })).status).toBe(400);
    expect((await test.call("POST", "/promote", { id: "landing/hero", to: "../outside.svelte" })).status).toBe(400);
    expect(await readFile(join(test.projectRoot, "package.json"), "utf8")).toBe(PROJECT["package.json"]);
  });

  it("leaves a running turn alone when a second daemon is refused", async () => {
    const test = await startTestDaemon(PROJECT);
    const made = await test.call("POST", "/iteration/threads", { kind: "chat" });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    const { id } = made.body.thread as { id: string };
    const file = join(test.projectRoot, ".designplane/threads", id, "thread.json");
    const running = { ...JSON.parse(await readFile(file, "utf8")) as object, activeTurnId: "turn-running" };
    await writeFile(file, JSON.stringify(running));
    await expect(startTestDaemon({}, { projectRoot: test.projectRoot })).rejects.toMatchObject({ code: "EEXIST" });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(running);
  });

  it("does not write over a layout file it cannot read", async () => {
    const damaged = "<<<<<<< ours\n{ \"schemaVersion\": 1 }\n";
    const test = await startTestDaemon({ ...PROJECT, "src/design/designplane.json": damaged });
    const { layout } = (await test.call("GET", "/layout")).body;
    const refused = await test.call("POST", "/layout", layout);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toMatch(/designplane\.json/);
    expect(await readFile(join(test.projectRoot, "src/design/designplane.json"), "utf8")).toBe(damaged);
  });

  it("normalises the layout against the frames on disk", async () => {
    const test = await startTestDaemon(PROJECT);
    const first = await test.call("GET", "/layout");
    expect(first.body.layout).toMatchObject({
      widths: [390, 768, 1440],
      screens: [{ name: "landing", frames: ["landing/hero"] }, { name: "pricing", frames: ["pricing/table"] }],
    });

    const wanted: LayoutFile = {
      schemaVersion: 1, widths: [390, 1440],
      screens: [{ name: "pricing", title: "Pricing", frames: ["pricing/table", "pricing/gone"] }],
      routes: [{ id: "route-home", title: "Home", urlPath: "/" }],
      tiles: {},
    };
    const set = await test.call("POST", "/layout", wanted);
    expect(set.status).toBe(200);
    expect(set.body.layout).toMatchObject({
      widths: [390, 1440],
      screens: [{ name: "pricing", title: "Pricing", frames: ["pricing/table"] }, { name: "landing", frames: ["landing/hero"] }],
      routes: wanted.routes,
    });
    const stored = JSON.parse(await readFile(join(test.projectRoot, "src/design/designplane.json"), "utf8")) as LayoutFile;
    expect(stored.screens.map((screen) => screen.name)).toEqual(["pricing", "landing"]);
    expect((await test.call("POST", "/layout", { widths: [1] })).status).toBe(400);

    // A screen keeps the path it is given; a path with a query, or one two screens share, is refused and nothing is written.
    const paths = (landing: string, pricing: string): LayoutFile => ({
      ...wanted, screens: [{ name: "pricing", path: pricing, frames: ["pricing/table"] }, { name: "landing", path: landing, frames: ["landing/hero"] }],
    });
    expect((await test.call("POST", "/layout", paths("/", "/pricing/"))).body.layout).toMatchObject({ screens: [{ name: "pricing", path: "/pricing" }, { name: "landing", path: "/" }] });
    expect((await test.call("POST", "/layout", paths("/pricing", "/pricing/"))).status).toBe(400);
    expect((await test.call("POST", "/layout", paths("/", "/pricing?plan=pro"))).status).toBe(400);
    expect((await test.call("GET", "/layout")).body.layout).toMatchObject({ screens: [{ name: "pricing", path: "/pricing" }, { name: "landing", path: "/" }] });

    // A write that leaves a path or a screen out keeps both; null takes a path away and is not stored.
    const screensAfter = async (screens: unknown[]) => (await test.call("POST", "/layout", { ...wanted, screens })).body.layout as LayoutFile | undefined;
    expect((await screensAfter([{ name: "landing", frames: ["landing/hero"] }]))?.screens).toEqual([
      { name: "landing", path: "/", frames: ["landing/hero"] }, { name: "pricing", path: "/pricing", frames: ["pricing/table"] },
    ]);
    expect((await screensAfter([{ name: "pricing", path: "/plans", frames: ["pricing/table"] }]))?.screens).toEqual([
      { name: "pricing", path: "/plans", frames: ["pricing/table"] }, { name: "landing", path: "/", frames: ["landing/hero"] },
    ]);
    // Landing was left out, so it still has "/".
    expect((await test.call("POST", "/layout", { ...wanted, screens: [{ name: "pricing", path: "/", frames: ["pricing/table"] }] })).status).toBe(400);
    expect((await screensAfter([{ name: "pricing", path: null, frames: ["pricing/table"] }]))?.screens).toEqual([
      { name: "pricing", frames: ["pricing/table"] }, { name: "landing", path: "/", frames: ["landing/hero"] },
    ]);
    expect(await readFile(join(test.projectRoot, "src/design/designplane.json"), "utf8")).not.toContain("null");
  });

  it("keeps the latest selection and tells every client about it", async () => {
    const test = await startTestDaemon(PROJECT);
    const events = await openEvents(test);
    expect((await test.call("GET", "/selection")).body).toEqual({ selection: null });
    const selection = {
      tileId: "landing/hero", frameId: "landing/hero", filePath: "src/design/landing/hero.frame.svelte",
      pageUrl: "http://localhost:5173/__designplane/frame/landing/hero", viewportWidth: 390, activeVariants: {},
      target: null, at: "2026-03-01T10:00:00.000Z",
    };
    expect((await test.call("POST", "/selection", selection)).status).toBe(200);
    expect((await events.next("selection.changed")).selection).toEqual(selection);
    expect((await test.call("GET", "/selection")).body).toEqual({ selection });
    expect((await test.call("POST", "/selection", { tileId: 7 })).status).toBe(400);
    events.close();
  });

  it("registers the dev server's origins and announces the project change", async () => {
    const test = await startTestDaemon(PROJECT);
    const events = await openEvents(test);
    const origin = "http://localhost:5173";
    const registered = await test.call("POST", "/origins", { origins: [origin, "http://127.0.0.1:5173"], devServerOrigin: origin });
    expect(registered.status).toBe(200);
    expect(registered.body.project).toMatchObject({ devServerOrigin: origin });
    expect((await events.next("project.changed")).project.devServerOrigin).toBe(origin);
    expect(test.daemon.info.devServerOrigin).toBe(origin);

    // A registered origin may now call the daemon from a browser; an unknown one still may not.
    const headers = { authorization: `Bearer ${test.daemon.info.token}` };
    expect((await fetch(`${test.daemon.url}/frames`, { headers: { ...headers, origin } })).status).toBe(200);
    expect((await fetch(`${test.daemon.url}/frames`, { headers: { ...headers, origin: "https://example.com" } })).status).toBe(403);
    events.close();
  });

  it("asks the dev server for a written frame's module below the base path it registered", async () => {
    const asked: string[] = [];
    const test = await startTestDaemon(PROJECT, {
      fetch: (url) => {
        asked.push(String(url));
        return Promise.resolve(new Response("export default {}", { status: 200 }));
      },
    });
    const origin = "http://localhost:5173";
    const write = (id: string) => test.call("POST", "/frame", { id, source: "<p>Fake</p>\n" });

    expect((await test.call("POST", "/origins", { origins: [origin], devServerOrigin: origin, devServerBase: "/app/" })).status).toBe(200);
    expect((await write("landing/one")).body).toMatchObject({ diagnostics: [] });
    // Origins alone say nothing about the dev server, so its base stays.
    await test.call("POST", "/origins", { origins: ["https://tunnel.example"] });
    await write("landing/two");
    // A dev server that names itself without a base serves from the root, as one that predates the base does.
    await test.call("POST", "/origins", { origins: [origin], devServerOrigin: origin });
    await write("landing/three");
    expect(asked).toEqual([
      `${origin}/app/src/design/landing/one.frame.svelte`, `${origin}/app/src/design/landing/two.frame.svelte`, `${origin}/src/design/landing/three.frame.svelte`,
    ]);

    // A base is a path of the dev server, never another host.
    for (const devServerBase of ["app/", "//evil.example/", "/\\evil.example/", "https://evil.example/", "/app/?x=1"]) {
      expect((await test.call("POST", "/origins", { origins: [origin], devServerOrigin: origin, devServerBase })).status, devServerBase).toBe(400);
    }
  });

  it("announces frames that change on disk and frames written through the API", async () => {
    const test = await startTestDaemon(PROJECT);
    const events = await openEvents(test);
    await test.call("POST", "/frame", { id: "landing/cta", source: "<a href=\"#\">Go</a>\n" });
    expect((await events.next("frames.changed")).frames.map((frame) => frame.id)).toContain("landing/cta");
    expect((await events.next("layout.changed")).layout.screens[0]?.frames).toContain("landing/cta");

    await writeFile(join(test.projectRoot, "src/design/pricing/faq.frame.tsx"), "export default function Faq() {\n  return <dl />;\n}\n");
    for (;;) {
      if ((await events.next("frames.changed")).frames.some((frame) => frame.id === "pricing/faq")) break;
    }
    events.close();
  });

  it("runs the agents the user's adapters file names beside its own, and registers its tools the way each says", async () => {
    const directory = await temporaryDirectory("adapters");
    const adapter = join(directory, "my-agent.mjs");
    await writeFile(adapter, `export default {
  kind: "my-agent", versionFloor: "1.0.0",
  description: {
    displayName: "My Agent", shortName: "Mine", home: { variable: "MY_AGENT_HOME", hint: "Its folder." }, executable: "my-agent",
    commands: { install: null, signIn: "my-agent login", update: null }, models: [], mcp: "session",
    sessionKeeps: { model: true, permission: true }, permissions: ["edit", "read-only"], versionFloor: "1.0.0",
    usage: { cachedInInput: false, tokens: "turn", cost: "turn" },
  },
  capabilities: { approvals: false, streamingText: false, sessionMcpServers: true, presetChangeable: false },
  start() { throw new Error("No test may start an agent session"); },
  probe: async () => ({ installed: true, version: "1.0.0", meetsVersionFloor: true, signedIn: true, account: null, error: null }),
};\n`);
    const adaptersFile = join(directory, "adapters.json");
    await writeFile(adaptersFile, JSON.stringify({ adapters: [adapter] }));

    const test = await startTestDaemon(PROJECT, { adaptersFile });
    const { homes, agents } = (await test.call("GET", "/iteration/agent-homes")).body as { homes: Array<Record<string, unknown>>; agents: Array<Record<string, unknown>> };
    expect(agents.map(({ kind, displayName }) => [kind, displayName])).toEqual([["claude-code", "Claude Code"], ["codex", "Codex"], ["my-agent", "My Agent"]]);
    expect(homes.at(-1)).toMatchObject({ id: "default-my-agent", agent: "my-agent", label: "My Agent default", installed: true, signedIn: true, mcpRegistered: true });
    // Without the file a test daemon has only the adapters it was given.
    const plain = await startTestDaemon(PROJECT);
    expect(((await plain.call("GET", "/iteration/agent-homes")).body.homes as unknown[])).toHaveLength(2);
  });

  it("reads the agent logins from the file the environment names, and from the user's own without it", async () => {
    const home = await temporaryProject({
      ".config/devroll/agents.json": JSON.stringify({ homes: [{ id: "own-login", agent: "my-agent", label: "Own", directory: null }] }),
      "preview.json": JSON.stringify({ homes: [{ id: "preview-login", agent: "my-agent", label: "Preview", directory: null }] }),
    });
    // The first two are the default logins, which are in neither file.
    const logins = async () => {
      const test = await startTestDaemon(PROJECT, { iteration: {} });
      return ((await test.call("GET", "/iteration/agent-homes")).body.homes as Array<{ id: string }>).map(({ id }) => id).slice(2);
    };
    vi.stubEnv("HOME", home);
    vi.stubEnv("DESIGNPLANE_AGENTS_FILE", undefined);
    expect(await logins()).toEqual(["own-login"]);
    vi.stubEnv("DESIGNPLANE_AGENTS_FILE", join(home, "preview.json"));
    expect(await logins()).toEqual(["preview-login"]);
  });

  it("refuses an event stream without the token", async () => {
    const { daemon } = await startTestDaemon(PROJECT);
    for (const protocols of [[WS_PROTOCOL], [WS_PROTOCOL, `${WS_TOKEN_PROTOCOL_PREFIX}not-the-token`]]) {
      const socket = new WebSocket(`${daemon.url.replace("http", "ws")}/events`, protocols, { origin: daemon.url });
      const outcome = await new Promise<string>((resolve) => {
        socket.once("open", () => resolve("open"));
        socket.once("error", () => resolve("refused"));
      });
      socket.terminate();
      expect(outcome).toBe("refused");
    }
    expect((await fetch(`${daemon.url}/events`, { headers: { authorization: `Bearer ${daemon.info.token}` } })).status).toBe(426);
  });

  it("serves the canvas to a browser navigation with a policy that names only the dev server", async () => {
    const test = await startTestDaemon(PROJECT);
    const { daemon } = test;
    const before = await browserGet(`${daemon.url}/`, NAVIGATION);
    expect(before.status).toBe(200);
    expect(before.body).toBe(CANVAS_HTML);
    expect(before.headers["content-security-policy"]).toBe(canvasCsp(daemon.info.port, []));
    expect(before.headers["content-security-policy"]).toContain("frame-src 'none'");

    await test.call("POST", "/origins", { origins: ["http://localhost:5173"], devServerOrigin: "http://localhost:5173" });
    const after = await browserGet(`${daemon.url}/`, NAVIGATION);
    expect(after.headers["content-security-policy"]).toContain("frame-src http://localhost:5173;");
    expect(after.headers["content-security-policy"]).toContain("ws://localhost:5173");

    // Whatever headers a program sends, the project's content needs the key.
    const page = { "sec-fetch-site": "same-origin", origin: daemon.url };
    for (const path of ["/info", "/frames", "/frame?id=landing/hero", "/layout", "/selection", "/projects", "/iteration/threads", "/iteration/agent-homes", "/iteration/threads/a/attachments/b"]) {
      for (const headers of [{}, NAVIGATION, page, { "sec-fetch-site": "same-origin" }, { ...page, authorization: `Bearer ${"0".repeat(64)}` }] as Record<string, string>[]) {
        expect((await browserGet(`${daemon.url}${path}`, headers)).status, `${path} ${JSON.stringify(headers)}`).toBe(401);
      }
    }
    for (const path of ["/frame", "/layout", "/origins", "/shutdown", "/projects/open", "/projects/start", "/iteration/threads", "/iteration/threads/a/messages", "/iteration/threads/a/approvals/b", "/open"]) {
      expect((await fetch(`${daemon.url}${path}`, { method: "POST", headers: { ...page, "content-type": "application/json" }, body: "{}" })).status, path).toBe(401);
    }
    expect((await browserGet(`${daemon.url}/frames`, { ...page, authorization: `Bearer ${daemon.info.token}` })).status).toBe(200);
  });

  it("names the command it was started with in the page, as text", async () => {
    const { daemon } = await startTestDaemon(PROJECT, { webDirectory: await temporaryProject({ "index.html": "<head></head>" }), startCommand: '/a "b" & <c>/start.sh $&' });
    expect((await browserGet(`${daemon.url}/`, NAVIGATION)).body)
      .toBe('<head><meta name="designplane-start-command" content="/a &#34;b&#34; &#38; &#60;c&#62;/start.sh $&#38;" /></head>');
  });

  it("opens through a file only the user can read, and refuses the key of an earlier start", async () => {
    const test = await startTestDaemon(PROJECT);
    const { projectRoot, daemon } = test;
    expect((await stat(openFilePath(projectRoot))).mode & 0o777).toBe(0o600);
    expect((await stat(join(projectRoot, ".designplane", "daemon.json"))).mode & 0o777).toBe(0o600);
    await daemon.close();
    await expect(stat(openFilePath(projectRoot))).rejects.toMatchObject({ code: "ENOENT" });

    const again = await startTestDaemon({}, { projectRoot });
    expect(again.daemon.info.token).not.toBe(daemon.info.token);
    expect((await fetch(`${again.daemon.url}/frames`, { headers: { authorization: `Bearer ${daemon.info.token}` } })).status).toBe(401);
  });

  it("keeps the canvas's view settings with the project, for the next daemon too", async () => {
    const test = await startTestDaemon(PROJECT);
    const file = join(test.projectRoot, ".designplane", "view.json");
    expect(await test.call("GET", "/view")).toEqual({ status: 200, body: { view: {} } });
    // Two tabs: a change of one value leaves the others as they are.
    await Promise.all([test.call("POST", "/view", { appearance: "dark" }), test.call("POST", "/view", { panelWidth: 520 }), test.call("POST", "/view", { pageViews: { landing: "live" } }), test.call("POST", "/view", { placeTheme: "both" })]);
    const kept = { appearance: "dark", panelWidth: 520, pageViews: { landing: "live" }, placeTheme: "both" };
    expect((await test.call("GET", "/view")).body.view).toEqual(kept);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await readdir(join(test.projectRoot, ".designplane"))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    await test.daemon.close();

    const again = await startTestDaemon({}, { projectRoot: test.projectRoot });
    expect((await again.call("GET", "/view")).body.view).toEqual(kept);
    expect((await again.call("POST", "/view", { panelWidth: 400 })).body.view).toEqual({ ...kept, panelWidth: 400 });
    for (const authorization of [undefined, `Bearer ${test.daemon.info.token}`]) {
      const headers = { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) };
      expect((await fetch(`${again.daemon.url}/view`, { headers })).status).toBe(401);
      expect((await fetch(`${again.daemon.url}/view`, { method: "POST", headers, body: '{"panelWidth":600}' })).status).toBe(401);
    }
    expect((await again.call("GET", "/view")).body.view).toEqual({ ...kept, panelWidth: 400 });
  });

  it("answers with the view settings only after the saves that came before", async () => {
    const projectRoot = await temporaryDirectory("view-order");
    const state = new ProjectState({ projectRoot } as ProjectStateOptions);
    void state.setView({ panelWidth: 400 });
    void state.setView({ appearance: "dark" });
    expect(await state.view()).toEqual({ panelWidth: 400, appearance: "dark" });
  });

  it("refuses view settings with an unknown name, a wrong type or a body that is too large", async () => {
    const test = await startTestDaemon(PROJECT);
    await test.call("POST", "/view", { panelWidth: 400 });
    for (const body of [{ zoom: 2 }, { panelWidth: 400, zoom: 2 }, { panelWidth: "400" }, { panelWidth: 5000 }, { panelWidth: null }, { appearance: "sepia" }, { appearance: 1 }, { pageViews: "live" }, { pageViews: ["live"] }, { pageViews: { landing: "<b>" } }, { pageViews: { ["a".repeat(300)]: "live" } }, [], null]) {
      expect((await test.call("POST", "/view", body)).status, JSON.stringify(body)).toBe(400);
    }
    const large = Object.fromEntries(Array.from({ length: 5000 }, (_, index) => [`screen-${index}`, "live"]));
    expect((await test.call("POST", "/view", { pageViews: large })).status).toBe(413);
    expect((await test.call("GET", "/view")).body.view).toEqual({ panelWidth: 400 });
  });

  it("starts from the defaults when the view file is damaged, unreadable or a link, and never follows the link", async () => {
    const test = await startTestDaemon(PROJECT);
    const file = join(test.projectRoot, ".designplane", "view.json");
    for (const text of ["", "{", "[]", "null", '{"panelWidth":"wide"}', '{"zoom":2}']) {
      await writeFile(file, text);
      expect(await test.call("GET", "/view"), text).toEqual({ status: 200, body: { view: {} } });
    }
    await chmod(file, 0o000);
    expect(await test.call("GET", "/view")).toEqual({ status: 200, body: { view: {} } });
    await rm(file);

    const elsewhere = join(await temporaryDirectory("elsewhere"), "other.json");
    await writeFile(elsewhere, '{"panelWidth":600}');
    await symlink(elsewhere, file);
    expect((await test.call("GET", "/view")).body.view).toEqual({});
    expect((await test.call("POST", "/view", { panelWidth: 400 })).body.view).toEqual({ panelWidth: 400 });
    expect(await readFile(elsewhere, "utf8")).toBe('{"panelWidth":600}');
    expect((await lstat(file)).isFile()).toBe(true);
  });

  it("never serves the data directory or files of the project", async () => {
    const test = await startTestDaemon(PROJECT);
    for (const path of ["/.designplane/daemon.json", "/.designplane/", "/%2e%2e/.designplane/daemon.json", "/package.json", "/src/design/landing/hero.frame.svelte"]) {
      const response = await fetch(`${test.daemon.url}${path}`, { headers: { authorization: `Bearer ${test.daemon.info.token}` } });
      const body = await response.text();
      expect(body, path).not.toContain(test.daemon.info.token);
      expect(body, path).not.toContain("sample-shop");
      expect(body, path).not.toContain("<h1>Hero</h1>");
    }
  });

  it("takes screenshots through the provider and says why when it cannot", async () => {
    const test = await startTestDaemon(PROJECT);
    const none = await test.call("POST", "/screenshot", { id: "landing/hero" });
    expect(none.body).toMatchObject({ shots: [] });
    expect(none.body.unavailableReason).toMatch(/dev server/i);
    expect(test.screenshots.calls).toEqual([]);

    await test.call("POST", "/origins", { origins: [], devServerOrigin: "http://localhost:5173" });
    const taken = await test.call("POST", "/screenshot", { id: "landing/hero", widths: [390, 1440], variants: { hero: "bold" } });
    expect(taken.body).toMatchObject({ unavailableReason: null, shots: [{ width: 390 }, { width: 1440 }] });
    expect(test.screenshots.calls).toEqual([
      { origin: "http://localhost:5173", urlPath: "/__designplane/frame/landing/hero", variants: { hero: "bold" }, widths: [390, 1440], fullPage: true },
    ]);
    expect((await test.call("POST", "/screenshot", { id: "landing/missing" })).status).toBe(404);

    await test.call("POST", "/screenshot", { id: "screen:landing", widths: [1440] });
    await test.call("POST", "/screenshot", { id: "/__designplane/screen/landing", widths: [390] });
    expect(test.screenshots.calls.slice(1)).toEqual([
      { origin: "http://localhost:5173", urlPath: "/__designplane/screen/landing", variants: {}, widths: [1440], fullPage: true },
      { origin: "http://localhost:5173", urlPath: "/__designplane/screen/landing", variants: {}, widths: [390], fullPage: true },
    ]);
    expect((await test.call("POST", "/screenshot", { id: "screen:missing" })).status).toBe(404);
  });

  it("mounts the iteration routes and promotes and checks frames", async () => {
    const test = await startTestDaemon({ ...PROJECT, "src/App.svelte": "<script>\n  import Hero from \"./design/landing/hero.frame.svelte\";\n</script>\n<Hero />\n" });
    expect((await test.call("GET", "/iteration/threads")).body).toMatchObject({ threads: [] });

    const failing = await test.call("GET", "/check");
    expect(failing.body).toMatchObject({ ok: false, problems: [{ code: "frame_imported_by_app", filePath: "src/App.svelte" }] });

    const promoted = await test.call("POST", "/promote", { id: "pricing/table", to: "src/lib/" });
    expect(promoted).toMatchObject({ status: 200, body: { from: "src/design/pricing/table.frame.tsx", to: "src/lib/table.tsx" } });
    expect((await test.call("GET", "/frames")).body.frames).toHaveLength(1);
  });

  it("shuts down when asked", async () => {
    const test = await startTestDaemon(PROJECT);
    expect((await test.call("POST", "/shutdown")).status).toBe(202);
    await test.daemon.closed;
    expect(await readDaemonInfo(test.projectRoot)).toBeNull();
  });
});
