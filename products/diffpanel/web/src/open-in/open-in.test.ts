import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostInfo } from "diffpanel";
import type { ReviewClient, StoredReview } from "../lib/api";
import { createHostClient } from "../settings/api";
import Shell from "../shell/Shell.svelte";
import OpenIn from "./OpenIn.svelte";
import { diffView, MAX_DIFF_LINES } from "../evidence/model";

const checkout = "/work/Synthetic repo";
const repository = "example/demo";
const path = "src/a #.ts";
const line = 12;
const file = { path, line, repository };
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
    render(OpenIn, { ...file, path: `./${path}`, repository: "https://github.com/example/demo.git", host, repositories, onsettings: vi.fn() });
    const primary = screen.getByRole<HTMLAnchorElement>("link", { name: "Open in Cursor" });
    expect(primary.getAttribute("href")).toBe(cursorLink);
    const follow = vi.fn((event: Event) => {
      event.preventDefault();
      expect((event.currentTarget as HTMLAnchorElement).href).toBe(cursorLink);
    });
    primary.addEventListener("click", follow, { once: true });
    await fireEvent.click(primary);
    expect(follow).toHaveBeenCalledOnce();

    const trigger = screen.getByRole("button", { name: "More ways to open ./src/a #.ts:12" });
    const menu = document.getElementById(trigger.getAttribute("popovertarget")!)!;
    expect(menu.getAttribute("popover")).toBe("auto");
    expect(within(menu).getAllByRole("link", { hidden: true }).map((link) => link.getAttribute("href"))).toEqual([cursorLink, codeLink]);
    expect(within(menu).getByText("Copy path and line")).toBeTruthy();
  });

  it("uses the extension bridge for this window and routes other detected editors through it", async () => {
    const openHere = vi.fn();
    const openExternal = vi.fn();
    render(OpenIn, {
      ...file, host, repositories, onsettings: vi.fn(),
      bridge: { kind: "extension", currentEditor: "cursor", openHere, openExternal },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Open here" }));
    expect(openHere).toHaveBeenCalledWith({ path: `${checkout}/${path}`, line: 12 });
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
    render(OpenIn, { ...file, host: { ...host, editors: [], currentEditor: null }, repositories, onsettings });
    expect(screen.getByText("No editors found.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /more ways/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Copy path and line" }));
    expect(writeText).toHaveBeenCalledWith("src/a #.ts:12");
    expect((await screen.findByRole("status")).textContent).toBe("Copied path and line.");
    await fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(onsettings).toHaveBeenCalledOnce();
  });

  it("uses the hunk for the evidence file in a patch for several files", () => {
    const patch = "--- a/src/other.ts\n+++ b/src/other.ts\n@@ -2 +100 @@\n-a\n+b\n"
      + "--- a/src/main.ts\n+++ b/src/main.ts\n@@ -2 +7 @@\n-c\n+d";
    expect(diffView(patch, MAX_DIFF_LINES, "src/main.ts").openLine).toBe(7);
    expect(diffView(patch, MAX_DIFF_LINES, "src/missing.ts").openLine).toBe(1);

    const quoted = String.raw`--- "a/src/caf\303\251.ts"` + "\n"
      + String.raw`+++ "b/src/caf\303\251.ts"` + "\n@@ -2 +10 @@\n-old\n+new";
    expect(diffView(`${patch}\n${quoted}`, MAX_DIFF_LINES, "./src/café.ts").openLine).toBe(10);
    const mnemonic = "--- i/src/main.ts\n+++ w/src/main.ts\n@@ -2 +7 @@\n-c\n+d";
    expect(diffView(mnemonic, MAX_DIFF_LINES, "src/main.ts").openLine).toBe(7);
  });

  it("keeps a review path from resolving outside the host checkout", () => {
    render(OpenIn, { ...file, path: "../outside.ts", host, repositories, onsettings: vi.fn() });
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
      const missing = { repository, folder: null, source: null };
      let current = host;
      let earlierScan: HostInfo | undefined;
      const scanFixture: { result?: HostInfo } = {};
      let rejectSettingsRead = false;
      let completeRejectedSave: (() => void) | undefined;
      let preferred: HostInfo["currentEditor"] = null;
      let folders: { repositories: { repository: string; folder: string | null; source: string | null }[] } = {
        repositories: [missing],
      };
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        if (url === "/api/host") {
          const scanned = earlierScan ?? current;
          earlierScan = undefined;
          return Response.json(scanned);
        }
        if (url === "/api/host/rescan") {
          current = scanFixture.result ?? { ...current, scannedAt: "2026-12-10T10:15:00Z" };
          return Response.json(current);
        }
        if (url === "/api/settings") {
          if (init?.method === "PUT") {
            preferred = JSON.parse(String(init.body)).editor;
            current = { ...current, currentEditor: preferred };
          } else if (rejectSettingsRead) {
            return Response.json({ error: { message: "Try again shortly." } }, { status: 503 });
          }
          return Response.json({ kind: "diffpanel.settings/1", editor: preferred, currentEditor: current.currentEditor });
        }
        if (url === "/api/repositories") return Response.json(folders);
        if (url === "/api/repositories/folder") {
          const { repository, folder } = JSON.parse(String(init?.body));
          if (folder === "relative") {
            await new Promise<void>((resolve) => (completeRejectedSave = resolve));
            return Response.json({ error: { message: "Expected an absolute folder path" } }, { status: 400 });
          }
          folders = { repositories: folders.repositories.map((entry) => entry.repository === repository ? { ...entry, folder, source: "set" } : entry) };
          return Response.json(folders);
        }
        return new Response(null, { status: 404 });
      });

      render(Shell, { client, hostClient: createHostClient(fetcher) });
      expect(await screen.findByText("Local path unavailable.")).toBeTruthy();
      expect(screen.queryByRole("link", { name: "Open in Cursor" })).toBeNull();
      await fireEvent.click(within(screen.getByRole("complementary")).getByRole("button", { name: "Settings" }));
      const settings = within(screen.getByRole("dialog", { name: "Settings" }));
      expect(settings.getByText(/cursor on PATH/)).toBeTruthy();
      expect(settings.getByText(/App · .*Visual Studio Code/)).toBeTruthy();
      expect(settings.getByText("Automatic default · Cursor")).toBeTruthy();
      const cursor = settings.getByRole<HTMLInputElement>("radio", { name: "Cursor" });
      await waitFor(() => expect(cursor.getAttribute("aria-disabled")).toBeNull());
      expect(cursor.checked).toBe(false);
      await fireEvent.click(cursor);
      await waitFor(() => expect(cursor.checked).toBe(true));
      expect(fetcher).toHaveBeenCalledWith("/api/settings", expect.objectContaining({ method: "PUT", body: '{"editor":"cursor"}' }));

      const code = settings.getByRole<HTMLInputElement>("radio", { name: "VS Code" });
      await waitFor(() => expect(code.getAttribute("aria-disabled")).toBeNull());
      await fireEvent.click(code);
      await waitFor(() => expect(code.checked).toBe(true));
      expect(fetcher).toHaveBeenCalledWith("/api/settings", expect.objectContaining({ method: "PUT", body: '{"editor":"vscode"}' }));
      const before = settings.getByText(/Detected on this machine by Diffpanel CLI/).textContent;
      const rescan = settings.getByRole("button", { name: "Rescan" });
      rescan.focus();
      await fireEvent.click(rescan);
      await waitFor(() => expect(settings.getByText(/Detected on this machine by Diffpanel CLI/).textContent).not.toBe(before));
      expect(fetcher).toHaveBeenCalledWith("/api/host/rescan", expect.objectContaining({ method: "POST" }));
      expect(document.activeElement).toBe(rescan);

      const row = within(settings.getByText(repository).closest("li")!);
      expect(row.getByText("Not found")).toBeTruthy();
      const changeFolder = async (action: string, destination: string) => {
        const trigger = row.getByRole("button", { name: action });
        trigger.focus();
        await fireEvent.click(trigger);
        const input = await row.findByRole("textbox", { name: `Folder for ${repository}` });
        expect(document.activeElement).toBe(input);
        await fireEvent.input(input, { target: { value: destination } });
        await fireEvent.submit(row.getByRole("button", { name: "Save folder" }).closest("form")!);
        expect(await row.findByText(destination)).toBeTruthy();
        await waitFor(() => expect(document.activeElement).toBe(row.getByRole("button", { name: "Change" })));
      };
      await changeFolder("Set", "/work/initial");
      expect(screen.getByRole("link", { name: "Open in VS Code" }).getAttribute("href"))
        .toBe("vscode://file/work/initial/src/main.ts:7");

      scanFixture.result = {
        ...current,
        scannedAt: "2026-12-10T10:30:00Z",
        editors: [...current.editors, { id: "zed", name: "Zed", command: "zed", found: { via: "app", path: "/Applications/Zed.app" } }],
      };
      rejectSettingsRead = true;
      await fireEvent.click(rescan);
      expect(await settings.findByRole("radio", { name: "Zed" })).toBeTruthy();
      expect(code.checked).toBe(true);
      expect(settings.getByRole("alert").textContent).toContain("Could not read the saved editor preference.");
      expect(screen.getByRole("link", { name: "Open in VS Code" }).getAttribute("href"))
        .toBe("vscode://file/work/initial/src/main.ts:7");

      rejectSettingsRead = false;
      await fireEvent.focus(window);
      await waitFor(() => expect(settings.queryByRole("alert")).toBeNull());
      await waitFor(() => expect(row.getByRole("button", { name: "Change" }).getAttribute("aria-disabled")).toBeNull());

      const rejectFolder = async () => {
        completeRejectedSave = undefined;
        const input = row.getByRole<HTMLInputElement>("textbox", { name: `Folder for ${repository}` });
        await fireEvent.input(input, { target: { value: "relative" } });
        await fireEvent.submit(input.closest("form")!);
        await waitFor(() => expect(completeRejectedSave).toBeTypeOf("function"));
        return input;
      };
      await fireEvent.click(row.getByRole("button", { name: "Change" }));
      await rejectFolder();
      const loads = () => fetcher.mock.calls.filter(([url]) => url === "/api/repositories").length;
      const initialLoads = loads();
      await fireEvent.focus(window);
      expect(loads()).toBe(initialLoads);
      folders = { repositories: [{ repository, folder: "/work/refresh-result", source: "set" }] };
      completeRejectedSave!();
      await row.findByText("/work/refresh-result");
      expect(settings.getByRole("alert").textContent).toContain("Expected an absolute folder path");
      expect(screen.getByRole("link", { name: "Open in VS Code" }).getAttribute("href"))
        .toBe("vscode://file/work/refresh-result/src/main.ts:7");
      await fireEvent.click(row.getByRole("button", { name: "Cancel" }));
      expect(settings.queryByRole("alert")).toBeNull();

      await changeFolder("Change", "/work/other");
      expect(settings.queryByRole("alert")).toBeNull();
      await fireEvent.click(row.getByRole("button", { name: "Change" }));
      await rejectFolder();
      await fireEvent.click(settings.getByRole("button", { name: "Close Settings" }));
      completeRejectedSave!();
      await fireEvent.click(within(screen.getByRole("complementary")).getByRole("button", { name: "Settings" }));
      const reopened = within(screen.getByRole("dialog", { name: "Settings" }));
      await waitFor(() => expect(reopened.getByRole("button", { name: "Change" }).getAttribute("aria-disabled")).toBeNull());
      expect(reopened.queryByRole("alert")).toBeNull();

      earlierScan = current;
      current = { ...current, editors: [host.editors[0]!], currentEditor: "cursor" };
      await fireEvent.focus(window);
      const reopenedCode = reopened.getByRole<HTMLInputElement>("radio", { name: "VS Code" });
      await waitFor(() => expect(reopenedCode.getAttribute("aria-disabled")).toBeNull());
      expect(reopenedCode.checked).toBe(true);
      expect(screen.getByRole("link", { name: "Open in VS Code" }).getAttribute("href"))
        .toBe("vscode://file/work/other/src/main.ts:7");

      await fireEvent.focus(window);
      await waitFor(() => expect(reopened.queryByRole("radio", { name: "VS Code" })).toBeNull());
      expect(reopened.getByText("Automatic default · Cursor")).toBeTruthy();
      expect(screen.getByRole("link", { name: "Open in Cursor" }).getAttribute("href"))
        .toBe("cursor://file/work/other/src/main.ts:7");

      current = { ...current, editors: host.editors, currentEditor: "vscode" };
      await fireEvent.focus(window);
      await waitFor(() => expect(reopened.getByRole<HTMLInputElement>("radio", { name: "VS Code" }).checked).toBe(true));
      expect(reopened.getByRole("radio", { name: "Cursor" })).toBeTruthy();
      expect(screen.getByRole("link", { name: "Open in VS Code" }).getAttribute("href"))
        .toBe("vscode://file/work/other/src/main.ts:7");

      await fireEvent.click(reopened.getByRole("button", { name: "Close Settings" }));
      earlierScan = current;
      current = { ...current, currentEditor: "cursor" };
      preferred = "cursor";
      folders = { repositories: [{ repository, folder: "/work/another-tab", source: "set" }] };
      await fireEvent.focus(window);
      await waitFor(() => expect(screen.getByRole("link", { name: "Open in Cursor" }).getAttribute("href"))
        .toBe("cursor://file/work/another-tab/src/main.ts:7"));
    } finally {
      for (const key of Object.keys(methods)) {
        if (native[key]) Object.defineProperty(prototype, key, native[key]);
        else Reflect.deleteProperty(prototype, key);
      }
    }
  });
});
