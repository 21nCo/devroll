import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostInfo } from "diffpanel";
import type { ReviewClient, StoredReview } from "../lib/api";
import { createHostClient } from "../settings/api";
import Shell from "../shell/Shell.svelte";
import OpenIn from "./OpenIn.svelte";
import type { FileEvidence } from "./model";

const checkout = "/work/Synthetic repo";
const repository = "example/demo";
const source: FileEvidence = {
  type: "code", repo: repository, path: "src/a #.ts", startLine: 11, endLine: 12, focusLines: [12],
  commit: "test-commit", excerpt: "one\ntwo",
};
const host: HostInfo = {
  kind: "diffpanel.host/1", currentEditor: "cursor", scannedAt: "2026-12-10T10:00:00Z",
  editors: [
    { id: "cursor", name: "Cursor", command: "cursor", found: { via: "path", path: "/usr/local/bin/cursor" } },
    { id: "vscode", name: "VS Code", command: "code", found: { via: "app", path: "/Applications/Visual Studio Code.app" } },
  ],
};
const repositories = [{ repository: "Example/Demo", folder: checkout, source: "found" as const }];
const cursorLink = "cursor://file/work/Synthetic%20repo/src/a%20%23.ts:12";
const codeLink = "vscode://file/work/Synthetic%20repo/src/a%20%23.ts:12";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

describe("Open in", () => {
  it("uses the saved CLI editor and offers only detected editors and the copy action", async () => {
    render(OpenIn, { evidence: source, host, repositories, onsettings: vi.fn() });
    const primary = screen.getByRole<HTMLAnchorElement>("link", { name: "Open in Cursor" });
    expect(primary.getAttribute("href")).toBe(cursorLink);
    const follow = vi.fn((event: Event) => {
      event.preventDefault();
      expect((event.currentTarget as HTMLAnchorElement).href).toBe(cursorLink);
    });
    primary.addEventListener("click", follow, { once: true });
    await fireEvent.click(primary);
    expect(follow).toHaveBeenCalledOnce();

    const trigger = screen.getByRole("button", { name: "More ways to open src/a #.ts:12" });
    const menu = document.getElementById(trigger.getAttribute("popovertarget")!)!;
    expect(menu.getAttribute("popover")).toBe("auto");
    expect(within(menu).getAllByRole("link", { hidden: true }).map((link) => link.getAttribute("href"))).toEqual([cursorLink, codeLink]);
    expect(within(menu).getByText("Copy path and line")).toBeTruthy();
  });

  it("uses the extension bridge for this window and routes other detected editors through it", async () => {
    const openHere = vi.fn();
    const openExternal = vi.fn();
    render(OpenIn, {
      evidence: source, host, repositories, onsettings: vi.fn(),
      bridge: { kind: "extension", currentEditor: "cursor", openHere, openExternal },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Open here" }));
    expect(openHere).toHaveBeenCalledWith({ path: `${checkout}/${source.path}`, line: 12 });
    const [alternative, ...others] = screen.getAllByRole("link", { hidden: true });
    expect(others).toEqual([]);
    expect(alternative?.textContent?.trim()).toBe("VS Code");
    await fireEvent.click(alternative!);
    expect(openExternal).toHaveBeenCalledWith(codeLink);
  });

  it("offers the copy action and links to Settings when no editors were found", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const onsettings = vi.fn();
    render(OpenIn, { evidence: source, host: { ...host, editors: [], currentEditor: null }, repositories, onsettings });
    expect(screen.getByText("No editors found.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /more ways/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Copy path and line" }));
    expect(writeText).toHaveBeenCalledWith("src/a #.ts:12");
    expect((await screen.findByRole("status")).textContent).toBe("Copied path and line.");
    await fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(onsettings).toHaveBeenCalledOnce();
  });

  it("keeps a review path from resolving outside the host checkout", () => {
    render(OpenIn, { evidence: { ...source, path: "../outside.ts" }, host, repositories, onsettings: vi.fn() });
    expect(screen.queryByRole("link", { name: /Open in/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy path and line" })).toBeTruthy();
  });
});

describe("Settings from a review", () => {
  it("opens diff evidence, updates the default, rescans and sets or changes a repository folder", async () => {
    // jsdom provides the dialog element but does not implement the modal API.
    const prototype = HTMLDialogElement.prototype;
    const methods = {
      showModal: { configurable: true, value(this: HTMLDialogElement) { this.setAttribute("open", ""); } },
      close: { configurable: true, value(this: HTMLDialogElement) {
        this.removeAttribute("open");
        this.dispatchEvent(new Event("close"));
      } },
    };
    const native = Object.getOwnPropertyDescriptors(prototype);
    Object.defineProperties(prototype, methods);
    try {
      history.replaceState(null, "", "/r/test-review");
      const review: StoredReview = {
        request: {
          schema: "diffpanel.review/1", reviewId: "test-review", revision: 1, title: "Test review", ask: "Decide",
          requestedBy: { agent: "Test agent" }, createdAt: host.scannedAt, groups: [{ id: "g", title: "Group" }],
          items: [{
            id: "item", group: "g", title: "Test item", summary: "Change the file.",
            evidence: [{ type: "diff", path: "src/main.ts", patch: "@@ -2 +7 @@\n-old\n+new" }],
            basis: [{ kind: "git", repo: repository, ref: "HEAD", commit: "test-commit" }],
            actions: [
              { id: "yes", kind: "accept", label: "Accept", outcome: "Keep" },
              { id: "no", kind: "reject", label: "Reject", outcome: "Drop" },
            ],
            recommended: "yes", recommendationReason: "Keep the change.", comment: { requiredFor: [] },
          }],
        },
        decisions: {
          schema: "diffpanel.decisions/1", reviewId: "test-review", revision: 1, state: "open",
          snapshot: "0".repeat(64), open: ["item"],
          decisions: [], stale: [], summary: "", submittedAt: null,
        },
        progress: [], replies: [], cursor: 0,
      };
      const client: ReviewClient = { listReviews: async () => [], getReview: async () => review, watch: () => () => {} };
      const missing = { repository: "example/missing", folder: null, source: null };
      let current = host;
      let folders: { repositories: { repository: string; folder: string | null; source: string | null }[] } = {
        repositories: [...repositories, missing],
      };
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        if (url === "/api/host") return Response.json(current);
        if (url === "/api/host/rescan") {
          current = { ...current, scannedAt: "2026-12-10T10:15:00Z" };
          return Response.json(current);
        }
        if (url === "/api/settings") {
          current = { ...current, currentEditor: JSON.parse(String(init?.body)).editor };
          return Response.json({ currentEditor: current.currentEditor });
        }
        if (url === "/api/repositories") return Response.json(folders);
        if (url === "/api/repositories/folder") {
          const { repository, folder } = JSON.parse(String(init?.body));
          folders = { repositories: folders.repositories.map((entry) => entry.repository === repository ? { ...entry, folder, source: "set" } : entry) };
          return Response.json(folders);
        }
        return new Response(null, { status: 404 });
      });

      render(Shell, { client, hostClient: createHostClient(fetcher) });
      const initial = await screen.findByRole("link", { name: "Open in Cursor" });
      expect(initial.getAttribute("href")).toBe("cursor://file/work/Synthetic%20repo/src/main.ts:7");
      await fireEvent.click(screen.getByRole("button", { name: "Settings" }));
      const settings = within(screen.getByRole("dialog", { name: "Settings" }));
      expect(settings.getByText(/cursor on PATH/)).toBeTruthy();
      expect(settings.getByText(/App · .*Visual Studio Code/)).toBeTruthy();
      await fireEvent.click(settings.getByRole("radio", { name: "VS Code" }));
      await waitFor(() => expect(settings.getByRole<HTMLInputElement>("radio", { name: "VS Code" }).checked).toBe(true));
      expect(fetcher).toHaveBeenCalledWith("/api/settings", expect.objectContaining({ method: "PUT", body: '{"editor":"vscode"}' }));
      const before = settings.getByText(/Detected on this machine by Diffpanel CLI/).textContent;
      await fireEvent.click(settings.getByRole("button", { name: "Rescan" }));
      await waitFor(() => expect(settings.getByText(/Detected on this machine by Diffpanel CLI/).textContent).not.toBe(before));
      expect(fetcher).toHaveBeenCalledWith("/api/host/rescan", expect.objectContaining({ method: "POST" }));

      const row = within(settings.getByText("example/missing").closest("li")!);
      expect(row.getByText("Not found")).toBeTruthy();
      await fireEvent.click(row.getByRole("button", { name: "Set" }));
      await fireEvent.input(row.getByRole("textbox", { name: "Folder for example/missing" }), { target: { value: "/work/missing" } });
      await fireEvent.submit(row.getByRole("button", { name: "Save folder" }).closest("form")!);
      expect(await row.findByText("/work/missing")).toBeTruthy();
      expect(row.getByRole("button", { name: "Change" })).toBeTruthy();

      await fireEvent.click(settings.getByRole("button", { name: "Close Settings" }));
      expect((await screen.findByRole("link", { name: "Open in VS Code" })).getAttribute("href"))
        .toBe("vscode://file/work/Synthetic%20repo/src/main.ts:7");
    } finally {
      for (const key of Object.keys(methods)) {
        if (native[key]) Object.defineProperty(prototype, key, native[key]);
        else Reflect.deleteProperty(prototype, key);
      }
    }
  });
});
