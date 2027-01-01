import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { sameOriginRefusal } from "./endpoint.js";
import { checkOrigins, devServerBase, httpOrigin, withLoopbackNames } from "./origins.js";

const ALLOWED = ["http://127.0.0.1:5173", "http://localhost:5173"];
const request = (headers: Record<string, string>, method = "GET") => ({ method, headers }) as unknown as IncomingMessage;

describe("sameOriginRefusal", () => {
  it("lets a page of the dev server read the config", () => {
    expect(sameOriginRefusal(request({ host: "localhost:5173", "sec-fetch-site": "same-origin" }), ALLOWED, false)).toBeNull();
    expect(sameOriginRefusal(request({ host: "LOCALHOST:5173", origin: "http://localhost:5173" }), ALLOWED, false)).toBeNull();
    expect(sameOriginRefusal(request({ ":authority": "127.0.0.1:5173" }), ALLOWED, false)).toBeNull();
  });

  it("refuses another method", () => {
    expect(sameOriginRefusal(request({ host: "localhost:5173" }, "POST"), ALLOWED, false)).toMatchObject({ status: 405 });
  });

  it("refuses a page of another site, another host name for this machine, and a mismatched Origin", () => {
    for (const headers of [
      { host: "localhost:5173", "sec-fetch-site": "cross-site" },
      { host: "localhost:5173", "sec-fetch-site": "same-site" },
      { host: "rebound.example:5173" },
      { host: "localhost:5174" },
      { host: "user@localhost:5173" },
      { host: "localhost:5173", origin: "https://evil.example" },
      { host: "localhost:5173", origin: "null" },
      {},
    ] as Record<string, string>[]) {
      expect(sameOriginRefusal(request(headers), ALLOWED, false), JSON.stringify(headers)).toMatchObject({ status: 403 });
    }
  });

  it("takes an https origin that was configured for a tunnel in front of a plain dev server", () => {
    const allowed = [...ALLOWED, "https://tunnel.example"];
    const headers = { host: "tunnel.example", "sec-fetch-site": "same-origin" };
    expect(sameOriginRefusal(request(headers), allowed, false)).toBeNull();
    expect(sameOriginRefusal(request({ ...headers, origin: "https://tunnel.example" }), allowed, false)).toBeNull();
    expect(sameOriginRefusal(request({ ...headers, origin: "http://tunnel.example" }), allowed, false)).toMatchObject({ status: 403 });
    expect(sameOriginRefusal(request(headers), ALLOWED, false)).toMatchObject({ status: 403 });
  });

  it("uses the dev server's own scheme for the origin", () => {
    expect(sameOriginRefusal(request({ host: "localhost:5173" }), ALLOWED, true)).toMatchObject({ status: 403 });
    expect(sameOriginRefusal(request({ host: "localhost:5173" }), ["https://localhost:5173"], true)).toBeNull();
  });
});

describe("origins", () => {
  it("reads the origin of an http(s) URL only", () => {
    expect(httpOrigin("http://localhost:5173/app/")).toBe("http://localhost:5173");
    expect(httpOrigin("https://design.example")).toBe("https://design.example");
    for (const url of ["", "localhost:5173", "ftp://localhost", `http://${"name"}:${"word"}@localhost:5173`]) expect(httpOrigin(url), url).toBeNull();
  });

  it("checks the origins option", () => {
    expect(checkOrigins(["https://tunnel.example"])).toEqual(["https://tunnel.example"]);
    expect(() => checkOrigins(["https://tunnel.example/"])).toThrow(TypeError);
    expect(() => checkOrigins(["tunnel.example"])).toThrow(TypeError);
  });

  it("names a loopback origin under every loopback host, and leaves any other alone", () => {
    expect(withLoopbackNames("http://localhost:5173")).toEqual(["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173"]);
    expect(withLoopbackNames("https://[::1]")).toEqual(["https://localhost", "https://127.0.0.1", "https://[::1]"]);
    expect(withLoopbackNames("https://tunnel.example")).toEqual(["https://tunnel.example"]);
  });

  it("takes Vite's base as the dev server's base path only when it is a path of that server", () => {
    expect(devServerBase("/")).toBe("/");
    expect(devServerBase("/app/")).toBe("/app/");
    expect(devServerBase("/docs/v2")).toBe("/docs/v2");
    for (const base of ["", "./", "https://cdn.example/app/", "//cdn.example/app/", "/\\cdn.example/", "/app/?x=1", "/app/#top"]) expect(devServerBase(base), base).toBe("/");
  });
});
