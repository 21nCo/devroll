import { describe, expect, it, vi } from "vitest";
import { contentSummary, createProjectsApi, timeAgo } from "./projects";
import { knownProject } from "./projects.fixtures";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function apiWith(respond: (url: string, init: RequestInit) => Response) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => respond(String(input), init ?? {}));
  return { api: createProjectsApi({ key: "test-page-key", fetch: fetch as unknown as typeof globalThis.fetch }), fetch };
}

describe("createProjectsApi", () => {
  it("lists the projects from the page's own origin with its key", async () => {
    const projects = [knownProject({ current: true }), knownProject({ root: "/home/someone/blog", name: "blog", running: false, canvasUrl: null, frames: null, screens: null })];
    const { api, fetch } = apiWith(() => json({ projects }));
    await expect(api.list()).resolves.toEqual(projects);
    expect(fetch).toHaveBeenCalledWith("/projects", { method: "GET", credentials: "omit", headers: { Authorization: "Bearer test-page-key" } });
  });

  it("asks for an address that opens a project, and accepts no other site's", async () => {
    const url = "http://127.0.0.1:4300/#open=test-code";
    const { api, fetch } = apiWith(() => json({ url }));
    await expect(api.address("/home/someone/docs")).resolves.toBe(url);
    expect(fetch).toHaveBeenCalledWith("/projects/open", expect.objectContaining({ method: "POST", body: JSON.stringify({ root: "/home/someone/docs" }) }));
    await expect(apiWith(() => json({ url: "http://foreign.example/#open=test-code" })).api.address("/x")).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("starts and forgets a project by its folder", async () => {
    const started = knownProject();
    const { api, fetch } = apiWith((url) => json(url.endsWith("/start") ? { project: started } : { forgotten: true }));
    await expect(api.start(started.root)).resolves.toEqual(started);
    await expect(api.forget(started.root)).resolves.toBeUndefined();
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      ["/projects/start", "POST", JSON.stringify({ root: started.root })],
      ["/projects/forget", "POST", JSON.stringify({ root: started.root })],
    ]);
  });

  it("stops a project by its folder and reads what it is now", async () => {
    const stopped = knownProject({ running: false, canvasUrl: null });
    const { api, fetch } = apiWith(() => json({ project: stopped }));
    await expect(api.stop(stopped.root)).resolves.toEqual(stopped);
    expect(fetch).toHaveBeenCalledWith("/projects/stop", { method: "POST", credentials: "omit", headers: { Authorization: "Bearer test-page-key", "Content-Type": "application/json" }, body: JSON.stringify({ root: stopped.root }) });
    const refused = apiWith(() => json({ error: { code: "not_stoppable", message: "shop was not started from this list." } }, 409)).api;
    await expect(refused.stop("/x")).rejects.toMatchObject({ name: "ApiError", code: "not_stoppable", message: "shop was not started from this list." });
    await expect(apiWith(() => json({ project: { ...stopped, stoppable: undefined } })).api.stop("/x")).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("reports the daemon's reason when a project does not start, and refuses a list it does not know", async () => {
    const failing = apiWith(() => json({ error: { code: "start_timeout", message: "The project did not start within 30 seconds." } }, 504)).api;
    await expect(failing.start("/x")).rejects.toMatchObject({ name: "ApiError", code: "start_timeout", message: "The project did not start within 30 seconds." });
    await expect(apiWith(() => json({ projects: [{ name: "no root" }] })).api.list()).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("what a project row says", () => {
  it("tells how long ago a project was opened", () => {
    const now = Date.parse("2026-01-10T12:00:00Z");
    expect(timeAgo("2026-01-10T11:59:40Z", now)).toBe("just now");
    expect(timeAgo("2026-01-10T11:15:00Z", now)).toBe("45 minutes ago");
    expect(timeAgo("2026-01-10T09:00:00Z", now)).toBe("3 hours ago");
    expect(timeAgo("2026-01-09T10:00:00Z", now)).toBe("yesterday");
    expect(timeAgo("2025-11-01T10:00:00Z", now)).toBe("2 months ago");
    expect(timeAgo("2026-01-11T10:00:00Z", now)).toBe("just now");
    expect(timeAgo("not a time", now)).toBe("");
  });

  it("sums up the frames, or says nothing when they are not known", () => {
    expect(contentSummary({ frames: 5, screens: 2 })).toBe("2 screens, 5 frames");
    expect(contentSummary({ frames: 1, screens: 1 })).toBe("1 screen, 1 frame");
    expect(contentSummary({ frames: 0, screens: 0 })).toBe("No frames yet");
    expect(contentSummary({ frames: null, screens: null })).toBeNull();
  });
});
