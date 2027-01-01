import { afterEach, describe, expect, it } from "vitest";
import { composeRoutes, defineRoutes, sendJson, type RouteModule } from "./index.js";
import { send, startTestDaemon, stopTestDaemons } from "./test-support.js";

afterEach(stopTestDaemons);

const echo = (label: string): RouteModule["handlers"][string] => ({ response, headers }, params) =>
  sendJson(response, 200, { label, params }, headers);

const things = defineRoutes({
  prefix: "/things",
  endpoints: {
    list: { method: "GET", path: "/" },
    create: { method: "POST", path: "/" },
    get: { method: "GET", path: "/:thingId" },
    remove: { method: "DELETE", path: "/:thingId" },
    part: { method: "GET", path: "/:thingId/parts/:partId" },
    latest: { method: "GET", path: "/latest" },
  },
  handlers: { list: echo("list"), create: echo("create"), get: echo("get"), remove: echo("remove"), part: echo("part"), latest: echo("latest") },
});

const app = defineRoutes({
  endpoints: { health: { method: "GET", path: "/health" }, files: { method: "GET", path: "/*path" } },
  handlers: { health: echo("health"), files: echo("files") },
});

describe("composeRoutes", () => {
  const routes = composeRoutes([app, things]);
  const found = (method: string, path: string) => {
    const match = routes.match(method, path);
    return match.kind === "found" ? { name: match.name.name, params: match.params } : match;
  };

  it("finds an endpoint under its prefix and reads its path parameters", () => {
    expect(found("GET", "/things")).toEqual({ name: "/things:list", params: {} });
    expect(found("POST", "/things")).toEqual({ name: "/things:create", params: {} });
    expect(found("GET", "/things/a1")).toEqual({ name: "/things:get", params: { thingId: "a1" } });
    expect(found("GET", "/things/a1/parts/b%20c")).toEqual({ name: "/things:part", params: { thingId: "a1", partId: "b c" } });
    expect(found("GET", "/health")).toEqual({ name: ":health", params: {} });
  });

  it("prefers a fixed segment to a parameter, and a parameter to the rest of the path", () => {
    expect(found("GET", "/things/latest")).toEqual({ name: "/things:latest", params: {} });
    expect(found("GET", "/assets/app.js")).toEqual({ name: ":files", params: { path: "assets/app.js" } });
    expect(found("GET", "/")).toEqual({ name: ":files", params: { path: "" } });
  });

  it("prefers a path that ends to the rest of the path below it", () => {
    const beside = composeRoutes([defineRoutes({
      endpoints: { list: { method: "GET", path: "/frames" }, create: { method: "POST", path: "/frames" }, file: { method: "GET", path: "/frames/*path" } },
      handlers: { list: () => undefined, create: () => undefined, file: () => undefined },
    })]);
    expect(beside.match("GET", "/frames")).toMatchObject({ kind: "found", name: { name: ":list" } });
    expect(beside.match("POST", "/frames")).toMatchObject({ kind: "found", name: { name: ":create" } });
    expect(beside.match("GET", "/frames/a/b")).toMatchObject({ kind: "found", params: { path: "a/b" } });
  });

  it("answers a known path asked with another method with the methods it has", () => {
    expect(routes.match("PUT", "/things/a1")).toEqual({ kind: "method_not_allowed", allow: ["GET", "DELETE"] });
    // The more specific path decides: the catch-all GET route does not answer for it.
    expect(routes.match("POST", "/things/a1/parts/b")).toEqual({ kind: "method_not_allowed", allow: ["GET"] });
    expect(routes.match("POST", "/anything/else")).toEqual({ kind: "method_not_allowed", allow: ["GET"] });
  });

  it("finds nothing for a malformed or ambiguous path", () => {
    const only = composeRoutes([things]);
    expect(only.match("GET", "/other")).toEqual({ kind: "not_found" });
    expect(only.match("GET", "/things/")).toEqual({ kind: "not_found" });
    expect(only.match("GET", "/things/%E0%A4%A")).toEqual({ kind: "not_found" });
    expect(only.match("GET", "/things/a%2Fb")).toEqual({ kind: "not_found" });
    expect(only.match("GET", "things")).toEqual({ kind: "not_found" });
    expect(routes.match("GET", "/assets//app.js")).toEqual({ kind: "not_found" });
  });

  it("refuses two endpoints that answer the same method and path", () => {
    const clash = defineRoutes({
      prefix: "/things",
      endpoints: { other: { method: "GET", path: "/:id" } },
      handlers: { other: echo("other") },
    });
    expect(() => composeRoutes([things, clash])).toThrow(/\/things:get and \/things:other both answer GET \/things\/:/);
  });

  it("refuses a malformed module", () => {
    const module = (prefix: string | undefined, path: string, handlers: RouteModule["handlers"] = { one: echo("one") }): RouteModule =>
      ({ ...(prefix === undefined ? {} : { prefix }), endpoints: { one: { method: "GET", path } }, handlers });
    expect(() => composeRoutes([module("things", "/")])).toThrow(/prefix/);
    expect(() => composeRoutes([module("/things/", "/")])).toThrow(/prefix/);
    expect(() => composeRoutes([module(undefined, "one")])).toThrow(/starts with/);
    expect(() => composeRoutes([module(undefined, "/*rest/more")])).toThrow(/last segment/);
    expect(() => composeRoutes([module(undefined, "/:id/:id")])).toThrow(/twice/);
    expect(() => composeRoutes([module(undefined, "/a//b")])).toThrow(/empty path segment/);
    expect(() => composeRoutes([module(undefined, "/one", {})])).toThrow(/no handler/);
  });

  it("serves the composed table from a daemon", async () => {
    const daemon = await startTestDaemon({ routes });
    const got = await send(daemon, "/things/a1");
    expect(got.status).toBe(200);
    expect(got.json()).toEqual({ label: "get", params: { thingId: "a1" } });

    const refused = await send(daemon, "/things/a1", { method: "PUT" });
    expect(refused.status).toBe(405);
    expect(refused.headers.allow).toBe("GET, DELETE");
    expect(refused.json()).toEqual({ schemaVersion: 1, error: { code: "invalid_request", message: "Method not allowed" } });

    expect((await send(daemon, "/things/a1", { token: false })).status).toBe(401);
    // The catch-all route answers a path nothing else names.
    expect((await send(daemon, "/missing")).json()).toEqual({ label: "files", params: { path: "missing" } });
  });
});
