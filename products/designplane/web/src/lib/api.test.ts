import { layoutWriteOf } from "@designplane/core";
import { describe, expect, it, vi } from "vitest";
import { frame, layoutFile } from "../canvas/fixtures";
import { ApiError, createApi, pngBlob } from "./api";

const project = { schemaVersion: 1, name: "shop", root: "/projects/shop", framesDirectory: "src/design", devServerOrigin: "http://localhost:5173", frameworks: ["svelte"], version: "0.0.1" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function apiWith(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => respond(String(input), init ?? {}));
  return { api: createApi({ key: "test-page-key", fetch: fetch as unknown as typeof globalThis.fetch }), fetch };
}

describe("createApi", () => {
  it("reads the project from the page's own origin with its key", async () => {
    const { api, fetch } = apiWith(() => json(project));
    await expect(api.info()).resolves.toEqual(project);
    expect(fetch).toHaveBeenCalledWith("/info", { method: "GET", credentials: "omit", headers: { Authorization: "Bearer test-page-key" } });
  });

  it("accepts an answer wrapped in its key or bare", async () => {
    const frames = [frame("landing/hero")];
    await expect(apiWith(() => json({ frames })).api.frames()).resolves.toEqual(frames);
    await expect(apiWith(() => json(frames)).api.frames()).resolves.toEqual(frames);
    await expect(apiWith(() => json({ layout: layoutFile() })).api.layout()).resolves.toEqual(layoutFile());
    await expect(apiWith(() => json({ ok: true, problems: [] })).api.check()).resolves.toEqual({ ok: true, problems: [] });
    await expect(apiWith(() => json({ selection: null })).api.selection()).resolves.toBeNull();
  });

  it("refuses an answer that does not match the contract", async () => {
    const broken = apiWith(() => json({ frames: [{ id: "Not A Frame" }] })).api.frames();
    await expect(broken).rejects.toMatchObject({ name: "ApiError", code: "invalid_response", status: 200 });
    await expect(apiWith(() => json({ ...project, schemaVersion: 2 })).api.info()).rejects.toBeInstanceOf(ApiError);
    await expect(apiWith(() => new Response("<html>", { status: 200 })).api.layout()).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("reports the daemon's own error message", async () => {
    const { api } = apiWith(() => json({ schemaVersion: 1, error: { code: "layout_invalid", message: "The layout has no widths." } }, 400));
    await expect(api.layout()).rejects.toMatchObject({ status: 400, code: "layout_invalid", message: "The layout has no widths." });
  });

  it("reports a failure with no readable body by its status", async () => {
    const { api } = apiWith(() => new Response("nope", { status: 503 }));
    await expect(api.check()).rejects.toMatchObject({ status: 503, code: "http_error" });
  });

  it("says so when the daemon cannot be reached", async () => {
    const { api } = apiWith(() => { throw new TypeError("Failed to fetch"); });
    await expect(api.info()).rejects.toMatchObject({ status: 0, code: "unreachable" });
  });

  it("posts the layout as JSON and returns what the daemon saved", async () => {
    const saved = layoutFile({ widths: [390] });
    const { api, fetch } = apiWith(() => json({ layout: saved }));
    await expect(api.setLayout(saved)).resolves.toEqual(saved);
    expect(fetch).toHaveBeenCalledWith("/layout", {
      method: "POST", credentials: "omit", headers: { Authorization: "Bearer test-page-key", "Content-Type": "application/json" }, body: JSON.stringify(layoutWriteOf(saved)),
    });
  });

  it("does not send a layout the contract would refuse", async () => {
    const { api, fetch } = apiWith(() => json({}));
    await expect(api.setLayout(layoutFile({ widths: [] }))).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("asks for a screenshot and reads the shots", async () => {
    const result = { shots: [{ width: 390, pngBase64: "iVBORw0KGgo=" }], unavailableReason: null };
    const { api, fetch } = apiWith(() => json(result));
    await expect(api.screenshot({ id: "landing/hero", widths: [390] })).resolves.toEqual(result);
    expect(fetch.mock.calls[0]?.[0]).toBe("/screenshot");
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ id: "landing/hero", widths: [390] });
  });

  it("prefixes a base URL when one is given", async () => {
    const fetch = vi.fn(async () => json(project));
    await createApi({ key: "test-page-key", baseUrl: "http://127.0.0.1:4310/", fetch: fetch as unknown as typeof globalThis.fetch }).info();
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4310/info", expect.anything());
  });
});

describe("pngBlob", () => {
  it("decodes base64 into a PNG blob", () => {
    const blob = pngBlob(btoa("\u0089PNG"));
    expect(blob.type).toBe("image/png");
    expect(blob.size).toBe(4);
  });
});
