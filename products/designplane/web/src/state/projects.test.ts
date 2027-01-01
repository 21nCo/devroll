import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../lib/api";
import type { ProjectsApi } from "../lib/projects";
import { knownProject } from "../lib/projects.fixtures";
import { ProjectsState } from "./projects.svelte";

const shop = knownProject({ current: true });
const blog = knownProject({ root: "/home/someone/blog", displayPath: "~/blog", name: "blog", running: false, canvasUrl: null });

function fakeApi(overrides: Partial<ProjectsApi> = {}): ProjectsApi {
  return {
    list: vi.fn(async () => [shop, blog]),
    start: vi.fn(async () => ({ ...blog, running: true, canvasUrl: "http://127.0.0.1:4200/" })),
    stop: vi.fn(async () => blog),
    address: vi.fn(async () => "http://127.0.0.1:4200/#open=test-code"),
    forget: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("ProjectsState", () => {
  it("reads the list and tells the current project from the others", async () => {
    const state = new ProjectsState(fakeApi());
    expect(state.status).toBe("loading");
    await state.refresh();
    expect(state).toMatchObject({ status: "ready", error: null, current: shop, others: [blog] });
  });

  it("is an error when the first read fails, and keeps the last list when a later one does", async () => {
    const list = vi.fn<ProjectsApi["list"]>().mockRejectedValueOnce(new ApiError(0, "unreachable", "The daemon did not answer.")).mockResolvedValueOnce([shop]).mockRejectedValueOnce(new Error("gone"));
    const state = new ProjectsState(fakeApi({ list }));
    await state.refresh();
    expect(state).toMatchObject({ status: "error", error: "The daemon did not answer.", list: [] });
    await state.refresh();
    expect(state).toMatchObject({ status: "ready", error: null, list: [shop] });
    await state.refresh();
    expect(state).toMatchObject({ status: "ready", error: "gone", list: [shop] });
  });

  it("marks a project as starting until its canvas answers, once per project", async () => {
    let finish: (project: typeof blog) => void = () => undefined;
    const start = vi.fn<ProjectsApi["start"]>(() => new Promise((resolve) => { finish = resolve; }));
    const state = new ProjectsState(fakeApi({ start }));
    await state.refresh();
    const first = state.start(blog.root);
    expect(state.starting.has(blog.root)).toBe(true);
    await expect(state.start(blog.root)).resolves.toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
    finish({ ...blog, running: true, canvasUrl: "http://127.0.0.1:4200/" });
    await expect(first).resolves.toMatchObject({ running: true });
    expect(state.starting.size).toBe(0);
    expect(state.others).toMatchObject([{ name: "blog", running: true, canvasUrl: "http://127.0.0.1:4200/" }]);
  });

  it("keeps the reason a start failed until the next try", async () => {
    const start = vi.fn<ProjectsApi["start"]>().mockRejectedValueOnce(new ApiError(504, "start_timeout", "The project did not start within 30 seconds.")).mockResolvedValueOnce({ ...blog, running: true });
    const state = new ProjectsState(fakeApi({ start }));
    await state.refresh();
    await expect(state.start(blog.root)).resolves.toBeNull();
    expect(state.failures.get(blog.root)).toBe("The project did not start within 30 seconds.");
    expect(state.starting.size).toBe(0);
    await state.start(blog.root);
    expect(state.failures.size).toBe(0);
  });

  it("marks a project as stopping until it has stopped, once per project, and says why when it cannot", async () => {
    const docs = knownProject({ root: "/home/someone/docs", name: "docs", stoppable: true });
    const halted = { ...docs, running: false, canvasUrl: null, stoppable: false };
    let finish: (project: typeof docs) => void = () => undefined;
    const stop = vi.fn<ProjectsApi["stop"]>()
      .mockRejectedValueOnce(new ApiError(409, "not_stoppable", "docs was not started from this list."))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const state = new ProjectsState(fakeApi({ list: vi.fn(async () => [shop, docs]), stop }));
    await state.refresh();
    await expect(state.stop(docs.root)).resolves.toBeNull();
    expect(state.failures.get(docs.root)).toBe("docs was not started from this list.");
    expect(state.others).toEqual([docs]);

    const first = state.stop(docs.root);
    expect(state.stopping.has(docs.root)).toBe(true);
    expect(state.failures.size).toBe(0);
    await expect(state.stop(docs.root)).resolves.toBeNull();
    expect(stop).toHaveBeenCalledTimes(2);
    finish(halted);
    await expect(first).resolves.toEqual(halted);
    expect(state.stopping.size).toBe(0);
    expect(state.others).toEqual([halted]);
  });

  it("forgets a project, and says why when it cannot", async () => {
    const forget = vi.fn<ProjectsApi["forget"]>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ApiError(409, "conflict", "This project is open here."));
    const state = new ProjectsState(fakeApi({ forget }));
    await state.refresh();
    await state.forget(blog.root);
    expect(state.list).toEqual([shop]);
    await state.forget(shop.root);
    expect(state.list).toEqual([shop]);
    expect(state.failures.get(shop.root)).toBe("This project is open here.");
  });
});
