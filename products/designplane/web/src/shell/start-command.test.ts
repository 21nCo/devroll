import { render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import CanvasEmpty from "../canvas/CanvasEmpty.svelte";
import { AppearanceState } from "../state/appearance.svelte";
import { ProjectsState } from "../state/projects.svelte";
import type { Workspace } from "../state/workspace.svelte";
import HowToOpen from "./HowToOpen.svelte";
import TopBar from "./TopBar.svelte";

function named(command: string): void {
  const meta = document.createElement("meta");
  meta.name = "designplane-start-command";
  meta.content = command;
  document.head.append(meta);
}
const ws = (socket: string) => ({ socket, project: { info: null, error: null }, pages: [], threads: { working: [], threads: [] }, viewer: "x", focusId: null, fullVisit: null, comparedFrame: null, panelOpen: false }) as unknown as Workspace;
const bar = () => ({ appearance: new AppearanceState(() => undefined), projects: new ProjectsState({} as never) });

afterEach(() => { document.querySelector("meta[name=designplane-start-command]")?.remove(); });

describe("the command that opens Designplane", () => {
  it("is the one it was started with, wherever the page names it", () => {
    named("/previews/start.sh");
    render(HowToOpen);
    render(CanvasEmpty, { ws: ws("open"), kind: "error" });
    render(CanvasEmpty, { ws: ws("open"), kind: "waiting" });
    render(TopBar, { ws: ws("refused"), ...bar() });
    expect(screen.getAllByText("/previews/start.sh")).toHaveLength(4);
    expect(document.body.textContent).not.toMatch(/designplane dev|project folder/);
  });

  it("is designplane dev when none was named", () => {
    render(HowToOpen);
    render(CanvasEmpty, { ws: ws("open"), kind: "error" });
    render(TopBar, { ws: ws("refused"), ...bar() });
    expect(screen.getAllByText("npx designplane dev --open")).toHaveLength(2);
    expect(screen.getByText("npx designplane dev")).toBeTruthy();
    expect(screen.getByText("This window is old")).toBeTruthy();
  });

  it("is not named in the bar while the window may still connect again", () => {
    named("/previews/start.sh");
    render(TopBar, { ws: ws("reconnecting"), ...bar() });
    expect(screen.queryByText("/previews/start.sh")).toBeNull();
  });
});
