import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest, type OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { AssetStore } from "@diffpanel/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TINY_PNGS } from "../testing/tiny-pngs.js";
import { renderer } from "../export/fixture.js";
import { startReviewDaemon } from "./index.js";

// Only its own user may open the local page: without the key a caller gets the bare page and nothing else, also with
// every header a browser would send.
const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };
const NAVIGATION = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const REVIEW = "/api/reviews/rollout";
const WRITTEN = { schema: "diffpanel.review/1", reviewId: "rollout", revision: 1, title: "Rollout", ask: "Choose.",
  requestedBy: { agent: "Test operator" }, createdAt: "2026-06-01T08:00:00Z", groups: [{ id: "all", title: "All" }],
  items: [{ id: "one", group: "all", title: "One", summary: "First.", basis: [], comment: { requiredFor: [] }, recommended: "yes", recommendationReason: "Healthy.",
    actions: [{ id: "yes", kind: "accept", label: "Yes", outcome: "Done." }, { id: "no", kind: "later", label: "No", outcome: "Waits." }] }] };

let home: string;
let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
let opened: string[];

async function start() {
  opened = [];
  daemon = await startReviewDaemon({ home, linkPort: 0, assets: join(home, "web"), openPage: (file) => void opened.push(file), renderer });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-private-page-"));
  await mkdir(join(home, "web", "assets"), { recursive: true });
  await writeFile(join(home, "web", "index.html"), "<title>Bare page</title>");
  await start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await daemon.close();
  await rm(home, { recursive: true, force: true });
});

interface Answer { status: number; body: string; headers: Record<string, unknown> }

/** `http.request`, because `fetch` neither sends a chosen Host nor sends a path as written. */
function send(port: number, path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: OutgoingHttpHeaders; body?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method, headers, agent: false, signal: AbortSignal.timeout(5_000) }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (part) => { text += part; }).on("error", reject)
        .on("end", () => resolve({ status: response.statusCode!, body: text, headers: response.headers }));
    });
    request.on("error", reject).end(body);
  });
}

const page = (path: string, options: Parameters<typeof send>[2] = {}) => send(daemon.info.port, path, options);
const link = (path: string, options: Parameters<typeof send>[2] = {}) => send(daemon.info.linkPort!, path, options);
const bearer = (key = daemon.info.token) => ({ authorization: `Bearer ${key}` });
const own = () => ({ ...SAME_ORIGIN, origin: daemon.url });
const publish = async () => {
  const answer = await page("/api/reviews", { method: "POST", headers: { ...bearer(), "content-type": "application/json" }, body: JSON.stringify(WRITTEN) });
  expect(answer.status, answer.body).toBe(200);
  return answer;
};
const openAddress = async () => /"(http:[^"]+)"/.exec(await readFile(join(home, "open.html"), "utf8"))![1]!;

describe("the reviews' own address", () => {
  it("gives a caller without the key the bare page alone", async () => {
    await publish();
    for (const path of ["/", "/r/rollout", "/schema", "/archive"]) {
      const answer = await page(path, { headers: NAVIGATION });
      expect(answer.status).toBe(200);
      expect(answer.body).toBe("<title>Bare page</title>");
    }
    const old = daemon.info.token;
    await daemon.close();
    await start();
    expect(daemon.info.token).not.toBe(old);
    for (const credential of [{}, bearer("0".repeat(64)), bearer(old), bearer("short")]) {
      for (const headers of [{}, SAME_ORIGIN, own(), NAVIGATION]) {
        for (const path of ["/api/reviews", REVIEW, `${REVIEW}/events?cursor=0`, `${REVIEW}/export?format=json`, "/api/settings", "/api/host", "/api/page"]) {
          expect((await page(path, { headers: { ...headers, ...credential } })).status, `${path} ${JSON.stringify({ ...headers, ...credential })}`).toBe(401);
        }
        expect((await page("/api/reviews", { method: "POST", headers: { ...headers, ...credential, "content-type": "application/json" }, body: JSON.stringify(WRITTEN) })).status).toBe(401);
      }
    }
    expect((await page(REVIEW, { headers: { ...SAME_ORIGIN, ...bearer() } })).status).toBe(200);
  });

  it("opens through a file only its user can read, and trades its code once", async () => {
    const file = join(home, "open.html");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, "daemon.json"))).mode & 0o777).toBe(0o600);
    expect(await readFile(file, "utf8")).not.toContain(daemon.info.token);
    const [address, code] = (await openAddress()).split("#open=");
    expect(address).toBe(`${daemon.url}/`);
    const trade = () => page("/open", { method: "POST", headers: { ...own(), ...bearer(code) } });
    expect(JSON.parse((await trade()).body)).toEqual({ key: daemon.info.token });
    expect((await trade()).status).toBe(401);
  });

  it("requires the owner's key for each export request on the app address", async () => {
    await publish();
    for (const query of [
      "format=form&pair=sheet", "format=form&download=1&pair=sheet&attempt=click",
      "format=html&pair=sheet&attempt=click", "format=json&pair=sheet",
    ]) {
      const path = `${REVIEW}/export?revision=1&${query}`;
      expect((await page(path, { headers: own() })).status, query).toBe(401);
      expect((await page(path, { headers: { ...own(), ...bearer() } })).status, query).toBe(200);
      expect((await link(path, { headers: bearer() })).status, query).toBe(410);
    }
  });
});

describe("the request to open the page", () => {
  const ask = (path = "/r/rollout", headers: OutgoingHttpHeaders = own()) => page("/open-here", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ path }) });

  it("opens the private file at the asked page and gives the caller nothing", async () => {
    const answer = await ask("/r/rollout/r/one");
    expect(answer).toMatchObject({ status: 204, body: "" });
    expect(opened).toEqual([join(home, "open.html")]);
    expect(await openAddress()).toMatch(new RegExp(`^${daemon.url}/r/rollout/r/one#open=[0-9a-f]{64}$`));
    expect(JSON.stringify(answer.headers)).not.toContain((await openAddress()).split("#open=")[1]);
  });

  it.each(["https://foreign.example/r/x", "//foreign.example/r/x", "/api/reviews", "/r/</script><script>", ""])("never leads anywhere but to a page of its own: %s", async (path) => {
    expect((await ask(path)).status).toBe(204);
    const file = await readFile(join(home, "open.html"), "utf8");
    expect(file.match(/<\/?script/g)).toHaveLength(2);
    expect((await openAddress()).startsWith(`${daemon.url}/`)).toBe(true);
    expect(file).not.toContain("foreign.example");
  });

  it("refuses a web site, another port of this computer and a foreign Host", async () => {
    for (const headers of [
      { origin: "https://foreign.example", "sec-fetch-site": "cross-site" }, { origin: `http://127.0.0.1:${daemon.info.linkPort}`, "sec-fetch-site": "same-site" },
      { origin: "https://foreign.example", "sec-fetch-site": "same-origin" }, { origin: "null", "sec-fetch-site": "cross-site" },
      { origin: daemon.url, "sec-fetch-site": "cross-site" }, SAME_ORIGIN, NAVIGATION, {},
    ]) expect((await ask("/", headers)).status, JSON.stringify(headers)).toBe(401);
    expect((await ask("/", { ...own(), host: `localhost:${daemon.info.port}` })).status).toBe(403);
    expect((await page("/open-here", { headers: own() })).status).toBe(401);
    expect((await link("/open-here", { method: "POST", headers: { ...SAME_ORIGIN, origin: `http://127.0.0.1:${daemon.info.linkPort}` } })).status).toBe(404);
    expect(opened).toEqual([]);
  });

  it("opens three times in ten minutes, whoever asks", async () => {
    const clock = vi.spyOn(Date, "now");
    const began = 1_800_000_000_000;
    clock.mockReturnValue(began);
    const answers = await Promise.all([ask(), ask(), ask("/"), ask(), ask("/schema", { ...own(), "user-agent": "another" })]);
    expect(answers.map(({ status }) => status).sort()).toEqual([204, 204, 204, 429, 429]);
    clock.mockReturnValue(began + 599_000);
    expect((await ask()).status).toBe(429);
    expect(opened).toHaveLength(3);
    // The owner's command holds the key and opens the file itself.
    expect((await ask("/schema", bearer())).status).toBe(204);
    expect(opened).toHaveLength(3);
    expect(await openAddress()).toContain("/schema#open=");
    clock.mockReturnValue(began + 601_000);
    expect((await ask()).status).toBe(204);
  });
});

it("opens a posted link from a terminal, and never gives the browser's program more than the file's path", async () => {
  const bin = join(home, "bin");
  await mkdir(bin);
  for (const name of ["open", "xdg-open"]) await writeFile(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$@" > '${bin}/new' && mv '${bin}/new' '${bin}/args'\n`, { mode: 0o755 });
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [resolve("dist/index.js"), "open", ...args], {
    env: { ...process.env, DIFFPANEL_HOME: home, PATH: `${bin}:${process.env.PATH}` }, timeout: 20_000,
  });
  const file = join(home, "open.html");
  expect((await run(`http://127.0.0.1:${daemon.info.linkPort}/r/rollout`, "--print")).stdout).toBe(`${file}\n`);
  expect(await openAddress()).toContain(`${daemon.url}/r/rollout#open=`);
  expect((await run("/r/rollout", "--address")).stdout).toBe(`${await openAddress()}\n`);
  await expect(stat(join(bin, "args"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await run()).stdout).toBe("");
  await vi.waitFor(async () => expect(await readFile(join(bin, "args"), "utf8")).toBe(`${file}\n`), { timeout: 5_000 });
  expect(await openAddress()).toContain(`${daemon.url}/#open=`);
  expect(opened).toEqual([]);
}, 40_000);

it("tells a browser to drop a service worker on the app address", async () => {
  await writeFile(join(home, "web", "assets", "app.js"), "export {};");
  for (const path of ["/r/rollout", "/assets/app.js"]) {
    const normal = await page(path, { headers: SAME_ORIGIN });
    expect(normal.status, path).toBe(200);
    expect(normal.headers).not.toHaveProperty("clear-site-data");
  }
  const headers = { ...SAME_ORIGIN, "service-worker": "script" };
  for (const [path, status] of [["/r/rollout", 404], ["/assets/app.js", 404], ["/sw.js", 404], ["/r/", 404], ["/api/sw.js", 410]] as const) {
    const answer = await page(path, { headers });
    expect(answer.status, path).toBe(status);
    expect(answer.headers).toMatchObject({
      "clear-site-data": '"storage"',
      "content-type": "application/json; charset=utf-8",
    });
    const lasting = await link(path, { headers });
    expect(answer.body, path).toBe(lasting.body);
    expect(answer.status, path).toBe(lasting.status);
    expect(answer.headers["clear-site-data"]).toBe(lasting.headers["clear-site-data"]);
  }
  const foreign = await page("/sw.js", { headers: { ...headers, host: "foreign.example" } });
  expect(foreign.status).toBe(403);
  expect(foreign.headers).not.toHaveProperty("clear-site-data");
});

describe("the lasting address", () => {
  it("sends a link on and keeps nothing itself", async () => {
    expect(daemon.info.linkPort).not.toBe(daemon.info.port);
    const receipt = JSON.parse((await publish()).body) as { url: string };
    expect(receipt.url).toBe(`http://127.0.0.1:${daemon.info.linkPort}/r/rollout`);
    for (const path of ["/", "/r/rollout", "/r/rollout/r/one/a/top?from=item", "/schema", "/archive"]) {
      const answer = await link(path, { headers: NAVIGATION });
      expect(answer).toMatchObject({ status: 302, body: "" });
      expect(answer.headers).toMatchObject({ location: `${daemon.url}${path}`, "cache-control": "no-store" });
      expect(JSON.stringify(answer.headers)).not.toContain(daemon.info.token);
    }
  });

  it("answers every other path with 404 or 410, and tells a browser to drop a script left there", async () => {
    await writeFile(join(home, "web", "assets", "app.js"), "export {};");
    for (const path of ["/sw.js", "/assets/app.js", "/r/", "/r/a/b", "//foreign.example/r/x", "/proof/x", "/open", "/daemon.json", "/shutdown"]) {
      for (const headers of [NAVIGATION, SAME_ORIGIN, bearer()]) expect((await link(path, { headers })).status, path).toBe(404);
    }
    for (const path of ["/", "/r/rollout", "/schema", "/sw.js"]) {
      const answer = await link(path, { headers: { ...SAME_ORIGIN, "service-worker": "script" } });
      expect(answer.status, path).toBe(404);
      expect(answer.headers["clear-site-data"]).toBe('"storage"');
    }
    expect((await link("/", { headers: NAVIGATION })).headers).not.toHaveProperty("clear-site-data");
    for (const [path, method] of [["/api/reviews", "GET"], [REVIEW, "GET"], [`${REVIEW}/events`, "GET"], [`${REVIEW}/submit`, "POST"]] as const) {
      const answer = await link(path, { method, headers: { ...SAME_ORIGIN, ...bearer() } });
      expect(answer.status).toBe(410);
      expect(JSON.parse(answer.body)).toMatchObject({ error: { code: "moved", message: "Diffpanel was updated. Reload this page." } });
    }
    expect((await link("/shutdown", { method: "POST", headers: bearer() })).status).toBe(404);
  });

  it("refuses a name that is not its own", async () => {
    for (const host of ["foreign.example", `localhost:${daemon.info.linkPort}`, `127.0.0.1:${daemon.info.port}`]) {
      expect((await link("/", { headers: { ...NAVIGATION, host } })).status).toBe(403);
    }
  });

  it("does not start while another program has the port, and leaves nothing behind", async () => {
    const second = join(home, "second");
    await expect(startReviewDaemon({ home: second, linkPort: daemon.info.linkPort! })).rejects.toThrow(`port ${daemon.info.linkPort} is already in use`);
    expect((await readdir(second)).filter((name) => /^(daemon|open)/.test(name))).toEqual([]);
  });
});

describe("the pass for pictures", () => {
  let ref: string;
  let pass: string;
  beforeEach(async () => {
    const store = await AssetStore.open(home);
    ref = (await store.addBytes(TINY_PNGS[0]!)).asset.ref;
    store.close();
    await publish();
    pass = (JSON.parse((await page("/api/page", { headers: { ...SAME_ORIGIN, ...bearer() } })).body) as { pictures: string }).pictures;
  });
  const picture = (query: string, headers: OutgoingHttpHeaders = SAME_ORIGIN) => page(`/api/assets/${encodeURIComponent(ref)}${query}`, { headers });

  it("reads a picture for the page itself, and nothing else", async () => {
    expect(pass).toMatch(/^[0-9a-f]{64}$/);
    expect(pass).not.toBe(daemon.info.token);
    expect((await picture(`?pass=${pass}`)).status).toBe(200);
    for (const query of ["", "?pass=", `?pass=${"0".repeat(64)}`, `?pass=${daemon.info.token}`]) expect((await picture(query)).status).toBe(401);
    // Another site, and the address opened by hand or out of a copied link.
    for (const headers of [{}, NAVIGATION, { "sec-fetch-site": "cross-site" }]) expect((await picture(`?pass=${pass}`, headers)).status).toBe(401);
    for (const path of ["/api/reviews", REVIEW, `${REVIEW}/events`, `${REVIEW}/export`, "/api/settings", "/api/page", "/api/assets/../reviews", "/api/assets/diff.json"]) {
      expect((await page(`${path}?pass=${pass}`, { headers: SAME_ORIGIN })).status, path).toBe(401);
      expect((await page(path, { headers: { ...SAME_ORIGIN, ...bearer(pass) } })).status, path).toBe(401);
    }
    expect((await page(`${REVIEW}/submit?pass=${pass}`, { method: "POST", headers: own() })).status).toBe(401);
    // The proof the page asks for is open to everyone here, so it must not give the pass away.
    for (const value of ["pictures", "pass", ref]) expect((await page(`/proof/${value}`, { headers: SAME_ORIGIN })).body).not.toContain(pass);
  });

  it("stands in no log and no export", async () => {
    let written = "";
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((text) => { written += String(text); return true; });
    await picture(`?pass=${pass}`);
    await page(`/api/assets/unknown?pass=${pass}`, { headers: SAME_ORIGIN });
    await page(`/api/assets/diff?before=${ref}&after=${ref}&pass=${pass}`, { headers: SAME_ORIGIN });
    const exported = await page(`${REVIEW}/export`, { method: "POST", headers: { ...own(), ...bearer(), "content-type": "application/json" }, body: "{}" });
    expect(exported.status).toBe(200);
    expect(exported.body).not.toContain(pass);
    expect(await readdir(join(home, "exports"))).not.toEqual([]);
    expect(written).not.toContain(pass);
    const { stdout } = await promisify(execFile)("grep", ["-rlF", "-e", pass, "-e", daemon.info.token, home]).catch((error: { stdout: string }) => error);
    // The key itself is in the one private file that programs of this account read.
    expect(stdout.trim()).toBe(join(home, "daemon.json"));
  });
});

it("keeps the look of the page over a restart", async () => {
  const headers = () => ({ ...own(), ...bearer(), "content-type": "application/json" });
  const keep = (name: string, value: string) => page("/api/page", { method: "PUT", headers: headers(), body: JSON.stringify({ name, value }) });
  expect((await keep("diffpanel:screenshot-compare-mode", "slider")).status).toBe(204);
  expect((await keep("diffpanel:roadmap-open:rollout", "false")).status).toBe(204);
  expect((await keep("diffpanel:roadmap-open:other", "false")).status).toBe(204);
  expect((await keep("diffpanel:roadmap-open:other", "true")).status).toBe(204);
  for (const [name, value] of [["devroll:page-key", "x"], ["diffpanel:screenshot-compare-mode", "x".repeat(101)]] as const) expect((await keep(name, value)).status).toBe(400);
  await page("/api/settings", { method: "PUT", headers: headers(), body: JSON.stringify({ appearance: "dark" }) });
  await daemon.close();
  await start();
  expect(JSON.parse((await page("/api/page", { headers: { ...SAME_ORIGIN, ...bearer() } })).body)).toEqual({
    links: `http://127.0.0.1:${daemon.info.linkPort}`, pictures: expect.any(String),
    kept: { "diffpanel:appearance": "dark", "diffpanel:screenshot-compare-mode": "slider", "diffpanel:roadmap-open:rollout": "false", "diffpanel:roadmap-open:other": "true" },
  });
});
