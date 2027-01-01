import * as files from "node:fs/promises";
import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  composeRoutes, defineRoutes, sendJson, sendPage, serveStaticDirectory,
} from "./index.js";
import { send, startTestDaemon, stopTestDaemons, temporaryDirectory, type TestDaemon } from "./test-support.js";

vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof files>() }));

const CSP = "default-src 'self'; frame-src http://127.0.0.1:5173; img-src 'self' blob:";

let web: string;
let outside: string;
let daemon: TestDaemon;
let serve: ReturnType<typeof serveStaticDirectory>;

beforeEach(async () => {
  web = await temporaryDirectory("web");
  outside = await temporaryDirectory("outside");
  await mkdir(join(web, "assets"));
  await writeFile(join(web, "index.html"), "<!doctype html><title>App</title>");
  await writeFile(join(web, "assets", "app-1a2b.js"), "console.log('app');");
  await writeFile(join(web, "assets", "logo.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  await writeFile(join(web, "notes.php"), "<?php ?>");
  await writeFile(join(web, ".secret"), "hidden");
  await writeFile(join(outside, "private.js"), "outside");
  await symlink(join(outside, "private.js"), join(web, "assets", "linked.js"));
  await symlink(outside, join(web, "linked"));

  serve = serveStaticDirectory({ directory: web, indexFallback: "index.html", csp: () => CSP, immutablePrefix: "assets/" });
  daemon = await startTestDaemon({
    allowOwnOrigin: true,
    routes: composeRoutes([defineRoutes({
      endpoints: {
        ping: { method: "GET", path: "/api/ping" },
        save: { method: "POST", path: "/api/save" },
        notice: { method: "GET", path: "/api/notice" },
        app: { method: "GET", path: "/*path" },
      },
      handlers: {
        ping: ({ response, headers }) => sendJson(response, 200, { ok: true }, headers),
        save: ({ response, headers }) => sendJson(response, 200, { saved: true }, headers),
        notice: ({ response, headers }) => sendPage(response, { body: "<p>Notice</p>", mediaType: "text/html; charset=utf-8", csp: "default-src 'none'", status: 404, headers }),
        app: serve,
      },
    })]),
  });
});

afterEach(stopTestDaemons);

describe("serveStaticDirectory", () => {
  it("serves the document for the empty path and for a client-side route, to be checked again each time", async () => {
    for (const path of ["/", "/threads/a1"]) {
      const page = await send(daemon, path);
      expect(page.status).toBe(200);
      expect(page.body.toString()).toBe("<!doctype html><title>App</title>");
      expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(page.headers["content-security-policy"]).toBe(CSP);
      expect(page.headers["cache-control"]).toBe("private, no-cache");
      expect(page.headers["x-content-type-options"]).toBe("nosniff");
      expect(page.headers["content-disposition"]).toBeUndefined();
    }
  });

  it("serves an asset with its type, and lets a hashed one be kept", async () => {
    const script = await send(daemon, "/assets/app-1a2b.js");
    expect(script.status).toBe(200);
    expect(script.body.toString()).toBe("console.log('app');");
    expect(script.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(script.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(script.headers.vary).toBe("Origin, Authorization, Sec-Fetch-Site");
    expect((await send(daemon, "/assets/logo.svg")).headers["content-type"]).toBe("image/svg+xml");
  });

  it("answers 304 to a request that already has the file", async () => {
    const first = await send(daemon, "/assets/app-1a2b.js");
    const etag = String(first.headers.etag);
    expect(etag).toMatch(/^"[\w-]{32}"$/);
    const again = await send(daemon, "/assets/app-1a2b.js", { headers: { "if-none-match": `W/${etag}, "other"` } });
    expect(again.status).toBe(304);
    expect(again.body.byteLength).toBe(0);
    expect(again.headers.etag).toBe(etag);
    expect((await send(daemon, "/assets/app-1a2b.js", { headers: { "if-none-match": '"other"' } })).status).toBe(200);
  });

  it("sends the page again when its policy changed, so a reload never keeps the old one", async () => {
    let policy = "default-src 'self'; frame-src 'none'";
    const changing = serveStaticDirectory({ directory: web, indexFallback: "index.html", csp: () => policy });
    const other = await startTestDaemon({
      routes: composeRoutes([defineRoutes({ endpoints: { app: { method: "GET", path: "/*path" } }, handlers: { app: changing } })]),
    });
    const etag = String((await send(other, "/")).headers.etag);
    expect((await send(other, "/", { headers: { "if-none-match": etag } })).status).toBe(304);

    policy = "default-src 'self'; frame-src http://localhost:5173";
    const again = await send(other, "/", { headers: { "if-none-match": etag } });
    expect(again.status).toBe(200);
    expect(again.headers["content-security-policy"]).toBe(policy);
    expect(again.headers.etag).not.toBe(etag);
  });

  it("answers 404 for a missing asset, an unknown type, a hidden file and a path that leaves the folder", async () => {
    for (const path of [
      "/assets/missing.js", "/notes.php", "/.secret", "/assets/.hidden/app.js", "/../private.js", "/%2e%2e/private.js",
      "/assets/..%2F..%2Fprivate.js", "/assets%5Capp-1a2b.js", "/assets//app-1a2b.js",
    ]) {
      expect((await send(daemon, path)).status, path).toBe(404);
    }
  });

  it("refuses a path that climbs, however the route passes it on", async () => {
    const context = { request: { headers: {} }, url: new URL("http://127.0.0.1/") };
    for (const path of ["../private.js", "assets/../../private.js", "assets/./app-1a2b.js", "/etc/hosts.txt/..", "assets\\app-1a2b.js"]) {
      await expect(serve(context as never, { path }), path).rejects.toMatchObject({ status: 404, code: "not_found" });
    }
  });

  it("never follows a link out of the folder", async () => {
    expect((await send(daemon, "/assets/linked.js")).status).toBe(404);
    expect((await send(daemon, "/linked/private.js")).status).toBe(404);
  });

  it.skipIf(process.platform === "win32")("answers 404 when an asset's folder becomes a link after the check", async () => {
    const assets = join(web, "assets");
    const replacement = join(web, "replacement");
    await mkdir(replacement);
    await writeFile(join(replacement, "app-1a2b.js"), "console.log('replacement');");
    const { open } = files;
    const openFile = vi.spyOn(files, "open").mockImplementationOnce(async (...args) => {
      await rename(assets, join(web, "previous-assets"));
      await symlink(replacement, assets);
      return open(...args);
    });
    try {
      expect((await send(daemon, "/assets/app-1a2b.js")).status).toBe(404);
      expect(openFile).toHaveBeenCalledOnce();
    } finally {
      openFile.mockRestore();
    }
  });

  it("sends the document as the option changes it, and leaves the assets alone", async () => {
    const own = await startTestDaemon({
      allowOwnOrigin: true,
      routes: composeRoutes([defineRoutes({
        endpoints: { app: { method: "GET", path: "/*path" } },
        handlers: { app: serveStaticDirectory({ directory: web, indexFallback: "index.html", csp: CSP, document: (html) => html.replace("App", "Changed") }) },
      })]),
    });
    for (const path of ["/", "/index.html", "/threads/a1"]) {
      const page = await send(own, path);
      expect(page.body.toString()).toBe("<!doctype html><title>Changed</title>");
      expect(page.headers.etag).not.toBe((await send(daemon, path)).headers.etag);
    }
    expect((await send(own, "/assets/app-1a2b.js")).body.toString()).toBe("console.log('app');");
  });

  it("answers only GET", async () => {
    const refused = await send(daemon, "/assets/app-1a2b.js", { method: "POST" });
    expect(refused.status).toBe(405);
    expect(refused.headers.allow).toBe("GET");
  });
});

describe("sendPage", () => {
  it("sends the caller's policy, status and headers, and no attachment disposition", async () => {
    const notice = await send(daemon, "/api/notice");
    expect(notice.status).toBe(404);
    expect(notice.body.toString()).toBe("<p>Notice</p>");
    expect(notice.headers["content-security-policy"]).toBe("default-src 'none'");
    expect(notice.headers["cache-control"]).toBe("no-store");
    expect(notice.headers["content-disposition"]).toBeUndefined();
  });
});
