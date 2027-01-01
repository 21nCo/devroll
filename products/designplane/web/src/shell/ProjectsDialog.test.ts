import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../lib/api";
import type { ProjectsApi } from "../lib/projects";
import { knownProject } from "../lib/projects.fixtures";
import { ProjectsState } from "../state/projects.svelte";
import ProjectsDialog from "./ProjectsDialog.svelte";

const shop = knownProject({ current: true });
const blog = knownProject({ root: "/home/someone/blog", displayPath: "~/blog", name: "blog", running: false, canvasUrl: null, frames: null, screens: null });
const docs = knownProject({ root: "/home/someone/docs", displayPath: "~/docs", name: "docs", canvasUrl: "http://127.0.0.1:4300/" });
/** Started from this canvas, so it can be stopped from it. */
const site = knownProject({ root: "/home/someone/site", displayPath: "~/site", name: "site", canvasUrl: "http://127.0.0.1:4400/", stoppable: true });
const siteStopped = { ...site, running: false, canvasUrl: null, stoppable: false };

function open(api: Partial<ProjectsApi>) {
  const state = new ProjectsState({ list: async () => [shop, blog, docs], start: async () => blog, stop: async () => siteStopped, address: async () => "http://127.0.0.1:4300/#open=test-code", forget: async () => undefined, ...api });
  state.open = true;
  const navigate = vi.fn();
  render(ProjectsDialog, { projects: state, navigate });
  return { state, navigate };
}

const row = async (name: string) => (await screen.findByRole("heading", { name })).closest("li")!;

afterEach(() => vi.useRealTimers());

describe("the All projects dialog", () => {
  it("lists every project with its folder, status and what can be done with it", async () => {
    const { navigate } = open({});
    const current = within(await row("shop"));
    expect(current.getByText("This project")).toBeTruthy();
    expect(current.getByText("~/Designplane/shop")).toBeTruthy();
    expect(current.getByText("2 screens, 5 frames")).toBeTruthy();
    expect(current.queryByRole("button")).toBeNull();

    const stopped = within(await row("blog"));
    expect(stopped.getByText("Stopped")).toBeTruthy();
    expect(stopped.getByRole("button", { name: "Start" })).toBeTruthy();

    const running = within(await row("docs"));
    expect(running.getByText(/127\.0\.0\.1:4300/)).toBeTruthy();
    await fireEvent.click(running.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("http://127.0.0.1:4300/#open=test-code", false));
    await fireEvent.click(running.getByRole("button", { name: "Open" }), { metaKey: true });
    await waitFor(() => expect(navigate).toHaveBeenLastCalledWith("http://127.0.0.1:4300/#open=test-code", true));
  });

  it("shows a start in progress, then the canvas to open, or why it failed", async () => {
    let finish: (project: typeof blog) => void = () => undefined;
    const start = vi.fn<ProjectsApi["start"]>()
      .mockRejectedValueOnce(new ApiError(504, "start_timeout", "The project did not start within 30 seconds."))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    open({ start });
    const stopped = within(await row("blog"));
    await fireEvent.click(stopped.getByRole("button", { name: "Start" }));
    expect((await stopped.findByRole("alert")).textContent).toBe("The project did not start within 30 seconds.");

    await fireEvent.click(stopped.getByRole("button", { name: "Start" }));
    expect(await stopped.findByText("Starting the canvas")).toBeTruthy();
    expect((stopped.getByRole("button", { name: "Starting" }) as HTMLButtonElement).disabled).toBe(true);
    expect(stopped.queryByRole("alert")).toBeNull();
    finish({ ...blog, running: true, canvasUrl: "http://127.0.0.1:4200/" });
    expect(await stopped.findByRole("button", { name: "Open" })).toBeTruthy();
  });

  it("offers Stop only for a project that can be stopped from here", async () => {
    open({ list: async () => [{ ...shop, stoppable: false }, blog, docs, site] });
    expect(within(await row("site")).getByRole("button", { name: "Stop" })).toBeTruthy();
    for (const name of ["shop", "blog", "docs"]) expect(within(await row(name)).queryByRole("button", { name: "Stop" }), name).toBeNull();
  });

  it("asks before it stops a project, then shows it as stopped, or why it could not be", async () => {
    let finish: (project: typeof siteStopped) => void = () => undefined;
    const stop = vi.fn<ProjectsApi["stop"]>()
      .mockRejectedValueOnce(new ApiError(504, "stop_timeout", "The project did not stop within 5 seconds."))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    open({ list: async () => [shop, site], stop });
    const running = within(await row("site"));
    await fireEvent.click(running.getByRole("button", { name: "Stop" }));
    const question = within(running.getByRole("group", { name: "Stop site?" }));
    expect(question.getByText(/Its files stay/)).toBeTruthy();
    await fireEvent.click(question.getByRole("button", { name: "Cancel" }));
    expect(running.queryByRole("group")).toBeNull();
    expect(stop).not.toHaveBeenCalled();

    await fireEvent.click(running.getByRole("button", { name: "Stop" }));
    await fireEvent.click(within(running.getByRole("group", { name: "Stop site?" })).getByRole("button", { name: "Stop" }));
    expect(stop).toHaveBeenCalledWith(site.root);
    expect((await running.findByRole("alert")).textContent).toBe("The project did not stop within 5 seconds.");
    expect(running.getByText("Running")).toBeTruthy();

    await fireEvent.click(running.getByRole("button", { name: "Stop" }));
    await fireEvent.click(within(running.getByRole("group", { name: "Stop site?" })).getByRole("button", { name: "Stop" }));
    expect(await running.findByText("Stopping the canvas")).toBeTruthy();
    expect((running.getByRole("button", { name: "Stopping" }) as HTMLButtonElement).disabled).toBe(true);
    expect((running.getByRole("button", { name: "Open" }) as HTMLButtonElement).disabled).toBe(true);
    expect(running.queryByRole("alert")).toBeNull();
    finish(siteStopped);
    expect(await running.findByText("Stopped")).toBeTruthy();
    expect(running.getByRole("button", { name: "Start" })).toBeTruthy();
    expect(running.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(running.queryByRole("button", { name: "Open" })).toBeNull();
  });

  it("asks before it forgets a project, and says the folder stays", async () => {
    const forget = vi.fn<ProjectsApi["forget"]>(async () => undefined);
    const { state } = open({ forget });
    const stopped = within(await row("blog"));
    await fireEvent.click(stopped.getByRole("button", { name: "Forget blog" }));
    expect(stopped.getByText(/The folder and its files stay/)).toBeTruthy();
    await fireEvent.click(stopped.getByRole("button", { name: "Cancel" }));
    expect(forget).not.toHaveBeenCalled();

    await fireEvent.click(stopped.getByRole("button", { name: "Forget blog" }));
    await fireEvent.click(stopped.getByRole("button", { name: "Forget" }));
    expect(forget).toHaveBeenCalledWith(blog.root);
    await waitFor(() => expect(state.list.map(({ name }) => name)).toEqual(["shop", "docs"]));
    expect(screen.queryByRole("heading", { name: "blog" })).toBeNull();
  });

  it("has an empty state and the command for a new project, with a copy button", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    open({ list: async () => [shop] });
    expect(await screen.findByText("No other projects yet")).toBeTruthy();
    expect(screen.getByText("npx designplane new my-project")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("npx designplane new my-project");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
  });

  it("says so when the projects cannot be read, and tries again", async () => {
    const list = vi.fn<ProjectsApi["list"]>().mockRejectedValueOnce(new ApiError(0, "unreachable", "The Designplane daemon did not answer.")).mockResolvedValue([shop]);
    open({ list });
    expect((await screen.findByRole("alert")).textContent).toContain("The Designplane daemon did not answer.");
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "shop" })).toBeTruthy();
  });
});
