import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostInfo } from "diffpanel";
import type { ReviewClient, StoredReview } from "../lib/api";
import { createHostClient, type HostClient } from "../settings/api";
import Settings from "../settings/Settings.svelte";
import { HostSession } from "../settings/session.svelte";
import Shell from "../shell/Shell.svelte";
import OpenIn from "./OpenIn.svelte";
import * as hostTools from "./model";
import DiffBlock from "../evidence/DiffBlock.svelte";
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

function hostSession(overrides: Partial<HostClient>) {
  return new HostSession({
    getHost: async () => host,
    getSettings: async () => ({ editor: "cursor" }),
    rescan: async () => host,
    setEditor: async (editor) => ({ editor }),
    getRepositories: async () => ({ repositories }),
    ...overrides,
  });
}

function pendingHostRead() {
  let finish!: (info: HostInfo) => void;
  const response = new Promise<HostInfo>((resolve) => { finish = resolve; });
  return { finish, response };
}

function patchFile(oldName: string, newName: string, start: number) {
  return `diff --git ${oldName} ${newName}\n--- ${oldName}\n+++ ${newName}\n@@ -2 +${start} @@\n-old\n+new`;
}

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

  it.each([
    ["a/", "b/"], ["i/", "w/"], ["w/", "i/"], ["c/", "i/"], ["i/", "c/"],
    ["c/", "w/"], ["w/", "c/"], ["o/", "w/"], ["w/", "o/"], ["1/", "2/"], ["2/", "1/"], ["", ""], ["./", "./"],
  ])("matches only the named file with prefixes %j and %j", (oldPrefix, newPrefix) => {
    const patch = [
      patchFile(`${oldPrefix}src/first.ts`, `${newPrefix}src/first.ts`, 100),
      patchFile(`${oldPrefix}src/second.ts`, `${newPrefix}src/second.ts`, 7),
    ].join("\n");
    expect(diffView(patch, MAX_DIFF_LINES, "src/first.ts").openLine).toBe(100);
    expect(diffView(patch, MAX_DIFF_LINES, "src/second.ts").openLine).toBe(7);
    expect(diffView(patch, MAX_DIFF_LINES, "src/missing.ts").openLine).toBe(1);
  });

  it("decodes quoted mnemonic paths and preserves unprefixed directories", () => {
    const patch = [
      patchFile("w/src/first.ts", "w/src/first.ts", 100),
      patchFile(String.raw`"i/src/caf\303\251 test.ts"`, String.raw`"w/src/caf\303\251 test.ts"`, 7),
    ].join("\n");
    expect(diffView(patch, MAX_DIFF_LINES, "w/src/first.ts").openLine).toBe(100);
    expect(diffView(patch, MAX_DIFF_LINES, "src/first.ts").openLine).toBe(1);
    expect(diffView(patch, MAX_DIFF_LINES, "./src/café test.ts").openLine).toBe(7);
  });

  it.each([
    ["i", "w"], ["w", "i"], ["c", "i"], ["i", "c"], ["c", "w"], ["w", "c"],
  ])("keeps the directory when an unprefixed patch compares different %s/ and %s/ paths", (oldDir, newDir) => {
    const destination = `${newDir}/after.ts`;
    const patch = [
      patchFile(`${oldDir}/before.ts`, destination, 7),
      patchFile("after.ts", "after.ts", 100),
    ].join("\n");
    expect(diffView(patch, MAX_DIFF_LINES, destination).openLine).toBe(7);
    expect(diffView(patch, MAX_DIFF_LINES, "after.ts").openLine).toBe(100);
  });

  it.each([
    ["o", "w"], ["w", "o"], ["1", "2"], ["2", "1"],
  ])("matches the destination of a %s/%s comparison between different filenames", (oldPrefix, newPrefix) => {
    const patch = patchFile(`${oldPrefix}/before.ts`, `${newPrefix}/after.ts`, 7);
    expect(diffView(patch, MAX_DIFF_LINES, "after.ts").openLine).toBe(7);
  });

  it("keeps literal paths in timestamped unified diff headers", () => {
    const patch = "--- i/file.ts\t2026-12-20 12:00:00\n+++ w/file.ts\t2026-12-20 12:01:00\n@@ -7 +7 @@\n-old\n+new";
    expect(diffView(patch, MAX_DIFF_LINES, "w/file.ts").openLine).toBe(7);
    expect(diffView(patch, MAX_DIFF_LINES, "file.ts").openLine).toBe(1);
  });

  it.each([
    ["a/src/second.ts", "b/src/second.ts", "@@ -7 +7 @@\n-old\n+new"],
    ["/dev/null", "b/src/second.ts", "@@ -0,0 +7 @@\n+new"],
    ["a/src/second.ts", "/dev/null", "@@ -8 +7,0 @@\n-old"],
  ])("matches standard paths in timestamped headers %s and %s", (oldName, newName, hunk) => {
    const patch = [
      patchFile("a/src/first.ts", "b/src/first.ts", 100),
      `--- ${oldName}\t2026-12-20 12:00:00.000000000 +0000`,
      `+++ ${newName}\t2026-12-20 12:01:00.000000000 +0000`,
      hunk,
    ].join("\n");
    expect(diffView(patch, MAX_DIFF_LINES, "src/second.ts").openLine).toBe(7);
  });

  it.each([
    ["a/file.ts", "b/file.ts", "b/file.ts", "@@ -7 +7 @@\n-old\n+new"],
    ["/dev/null", "b/file.ts", "b/file.ts", "@@ -0,0 +7 @@\n+new"],
    ["a/file.ts", "/dev/null", "a/file.ts", "@@ -8 +7,0 @@\n-old"],
  ])("matches literal paths in timestamped headers %s and %s", (oldName, newName, path, hunk) => {
    const patch = `--- ${oldName}\t2026-12-20 12:00:00\n+++ ${newName}\t2026-12-20 12:01:00\n${hunk}`;
    expect(diffView(patch, MAX_DIFF_LINES, path).openLine).toBe(7);
  });

  it("uses the exact file hunk before an ambiguous header with timestamps", () => {
    const patch = [
      "--- a/file.ts\t2026-12-20 12:00:00\n+++ b/file.ts\t2026-12-20 12:01:00\n@@ -2 +100 @@\n-old\n+new",
      patchFile("a/b/file.ts", "b/b/file.ts", 7),
    ].join("\n");
    expect(diffView(patch, MAX_DIFF_LINES, "b/file.ts").openLine).toBe(7);
  });

  it("keeps literal paths when unified diff headers carry revision labels", () => {
    const patch = "--- i/file.ts\t(revision 3)\n+++ w/file.ts\t(working copy)\n@@ -7 +7 @@\n-old\n+new";
    expect(diffView(patch, MAX_DIFF_LINES, "w/file.ts").openLine).toBe(7);
  });

  it("strips mnemonic prefixes when Git terminates paths with spaces with a tab", () => {
    const patch = patchFile("i/src/with spaces.ts", "w/src/with spaces.ts", 7).replace(/^(--- |\+\+\+ ).+$/gm, "$&\t");
    expect(diffView(patch, MAX_DIFF_LINES, "src/with spaces.ts").openLine).toBe(7);
  });

  it.each([
    ["c/src/second.ts", "w/src/second.ts", "/dev/null", "w/src/second.ts", "@@ -0,0 +7 @@\n+new"],
    ["w/src/second.ts", "i/src/second.ts", "w/src/second.ts", "/dev/null", "@@ -8 +7,0 @@\n-old"],
    ["w/src/second.ts", "w/src/second.ts", "w/src/second.ts", "/dev/null", "@@ -8 +7,0 @@\n-old"],
  ])("uses the surviving file in a patch with headers %s and %s", (oldName, newName, oldPath, newPath, hunk) => {
    const patch = [
      patchFile("src/first.ts", "src/first.ts", 100),
      `diff --git ${oldName} ${newName}\n--- ${oldPath}\n+++ ${newPath}\n${hunk}`,
    ].join("\n");
    const path = oldName === newName ? "w/src/second.ts" : "src/second.ts";
    expect(diffView(patch, MAX_DIFF_LINES, path).openLine).toBe(7);
  });

  it("falls back to line one for a contradictory single-file header and keeps a headerless hunk", () => {
    const patch = patchFile("a/src/other.ts", "b/src/other.ts", 100);
    expect(diffView(patch, MAX_DIFF_LINES, "src/second.ts").openLine).toBe(1);
    expect(diffView(patch.slice(patch.indexOf("\n") + 1), MAX_DIFF_LINES, "src/second.ts").openLine).toBe(1);
    expect(diffView("@@ -2 +7 @@\n-old\n+new", MAX_DIFF_LINES, "src/second.ts").openLine).toBe(7);
  });

  it.each([["i", "w"], ["w", "i"]])("opens and copies the second file's line with %s/%s headers", async (oldPrefix, newPrefix) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const session = hostSession({});
    await Promise.all([session.refreshHost(), session.refreshFolders()]);
    vi.spyOn(hostTools, "getHostTools").mockReturnValue({
      getSession: () => session, getBridge: () => undefined, openSettings: vi.fn(),
    });
    const file = "src/second.ts";
    const patch = [
      patchFile(`${oldPrefix}/src/first.ts`, `${newPrefix}/src/first.ts`, 100),
      patchFile(`${oldPrefix}/${file}`, `${newPrefix}/${file}`, 7),
    ].join("\n");
    render(DiffBlock, { diff: { type: "diff", path: file, patch, repo: repository } });
    expect(screen.getByRole("link", { name: "Open in Cursor" }).getAttribute("href"))
      .toBe("cursor://file/work/Synthetic%20repo/src/second.ts:7");
    await fireEvent.click(screen.getByText("Copy path and line"));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("src/second.ts:7");
  });

  it("uses the repository-relative rename destination in an unprefixed multi-file patch", () => {
    const patch = [
      "diff --git src/other.ts src/other.ts",
      "--- src/other.ts",
      "+++ src/other.ts",
      "@@ -2 +100 @@",
      "-old",
      "+new",
      "diff --git a/file.ts b/file.ts",
      "rename from a/file.ts",
      "rename to b/file.ts",
      "--- a/file.ts",
      "+++ b/file.ts",
      "@@ -8 +8 @@",
      "-before",
      "+after",
    ].join("\n");
    expect(diffView(patch, MAX_DIFF_LINES, "b/file.ts").openLine).toBe(8);
    expect(diffView(patch, MAX_DIFF_LINES, "file.ts").openLine).toBe(1);
  });

  it.each([
    ["a/file.ts", "a/file.ts", "/dev/null", "@@ -2 +0,0 @@\n-old"],
    ["b/file.ts", "/dev/null", "b/file.ts", "@@ -0,0 +1 @@\n+new"],
  ])("keeps the real directory of an unprefixed add or delete of %s", (path, oldPath, newPath, hunk) => {
    const patch = [
      `diff --git ${path} ${path}`,
      `--- ${oldPath}`,
      `+++ ${newPath}`,
      hunk,
      "diff --git file.ts file.ts",
      "--- file.ts",
      "+++ file.ts",
      "@@ -8 +8 @@",
      "-before",
      "+after",
    ].join("\n");
    expect(diffView(patch, MAX_DIFF_LINES, "file.ts").openLine).toBe(8);
  });

  it("keeps a review path from resolving outside the host checkout", () => {
    render(OpenIn, { ...file, path: "../outside.ts", host, repositories, onsettings: vi.fn() });
    expect(screen.queryByRole("link", { name: /Open in/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy path and line" })).toBeTruthy();
  });
});

describe("Settings from a review", () => {
  it("contains Escape when focus falls back to the page body", async () => {
    const prototype = HTMLDialogElement.prototype;
    const native = Object.getOwnPropertyDescriptor(prototype, "showModal");
    Object.defineProperty(prototype, "showModal", {
      configurable: true, value(this: HTMLDialogElement) { this.open = true; },
    });
    const view = render(Settings, { session: hostSession({}), onclose: vi.fn() });
    const onWindowKey = vi.fn();
    window.addEventListener("keydown", onWindowKey);
    try {
      expect(document.activeElement).toBe(document.body);
      const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await fireEvent(document.body, escape);
      expect(onWindowKey).not.toHaveBeenCalled();
      expect(escape.defaultPrevented).toBe(false);

      view.unmount();
      await fireEvent.keyDown(document.body, { key: "Escape" });
      expect(onWindowKey).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keydown", onWindowKey);
      if (native) Object.defineProperty(prototype, "showModal", native);
      else Reflect.deleteProperty(prototype, "showModal");
    }
  });

  it("keeps Escape from reaching the review while allowing native dialog dismissal", async () => {
    const prototype = HTMLDialogElement.prototype;
    const native = Object.getOwnPropertyDescriptor(prototype, "showModal");
    Object.defineProperty(prototype, "showModal", {
      configurable: true, value(this: HTMLDialogElement) { this.open = true; },
    });
    const onWindowKey = vi.fn();
    window.addEventListener("keydown", onWindowKey);
    try {
      render(Settings, { session: hostSession({}), onclose: vi.fn() });
      const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await fireEvent(screen.getByRole("button", { name: "Close Settings" }), escape);
      expect(onWindowKey).not.toHaveBeenCalled();
      expect(escape.defaultPrevented).toBe(false);
    } finally {
      window.removeEventListener("keydown", onWindowKey);
      if (native) Object.defineProperty(prototype, "showModal", native);
      else Reflect.deleteProperty(prototype, "showModal");
    }
  });

  it("saves a choice made during a focus refresh using the refreshed host snapshot", async () => {
    const refresh = pendingHostRead();
    const getHost = vi.fn<HostClient["getHost"]>().mockResolvedValueOnce(host).mockReturnValueOnce(refresh.response);
    const setEditor = vi.fn<HostClient["setEditor"]>(async (editor) => ({ editor }));
    const session = hostSession({ getHost, setEditor });
    await session.refreshHost();
    void session.refreshHost();
    const save = session.setEditor("vscode");
    expect(setEditor).not.toHaveBeenCalled();

    const scannedAt = "2026-12-10T10:15:00Z";
    refresh.finish({ ...host, scannedAt });
    await save;
    expect(setEditor).toHaveBeenCalledExactlyOnceWith("vscode");
    expect(session.preferredEditor).toBe("vscode");
    expect(session.host?.scannedAt).toBe(scannedAt);
  });

  it("queues Rescan when a focus refresh is already running", async () => {
    const refresh = pendingHostRead();
    const getHost = vi.fn<HostClient["getHost"]>().mockResolvedValueOnce(host).mockReturnValueOnce(refresh.response);
    const rescan = vi.fn<HostClient["rescan"]>(async () => host);
    const session = hostSession({ getHost, rescan });
    await session.refreshHost();
    void session.refreshHost();
    const scan = session.rescan();
    expect(rescan).not.toHaveBeenCalled();

    refresh.finish(host);
    await scan;
    expect(rescan).toHaveBeenCalledOnce();
  });

  it("reads the saved editor preference after the rescan returns", async () => {
    const scan = pendingHostRead();
    let editor: HostInfo["currentEditor"] = "cursor";
    const session = hostSession({
      rescan: () => scan.response,
      getSettings: async () => ({ editor }),
    });
    const result = session.rescan();
    editor = "vscode";
    scan.finish({ ...host, currentEditor: editor });
    await result;
    expect(session.host?.currentEditor).toBe("vscode");
    expect(session.preferredEditor).toBe("vscode");
  });

  it("keeps a rescan preference warning visible until a queued refresh completes", async () => {
    const refresh = pendingHostRead();
    const getSettings = vi.fn<HostClient["getSettings"]>()
      .mockRejectedValueOnce(new Error("Test preference read failed."))
      .mockResolvedValue({ editor: "cursor" });
    const session = hostSession({ getSettings, getHost: () => refresh.response });
    const rescan = session.rescan();
    void session.refreshHost();
    await rescan;
    expect(session.editorBusy).toBe(true);
    expect(session.editorError).toContain("Test preference read failed.");

    refresh.finish(host);
    await waitFor(() => expect(session.editorBusy).toBe(false));
    expect(session.editorError).toBeNull();
  });

  it("keeps a failed save visible through a queued refresh until the user retries", async () => {
    let rejectSave!: (error: Error) => void;
    const failedSave = new Promise<{ editor: "vscode" }>((_, reject) => { rejectSave = reject; });
    const session = hostSession({
      setEditor: vi.fn(async () => ({ editor: "vscode" as const })).mockReturnValueOnce(failedSave),
    });
    await session.refreshHost();
    const save = session.setEditor("vscode");
    void session.refreshHost();
    rejectSave(new Error("Could not save the test preference."));
    await save;
    await waitFor(() => expect(session.editorBusy).toBe(false));
    expect(session.preferredEditor).toBe("cursor");
    expect(session.editorError).toContain("Could not save the test preference.");

    await session.setEditor("vscode");
    expect(session.preferredEditor).toBe("vscode");
    expect(session.editorError).toBeNull();
  });

  it("opens diff evidence and keeps editor preferences and host checkout links current", async () => {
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

      folders = { repositories: [{ repository, folder: "/work/initial", source: "found" }] };
      await fireEvent.focus(window);
      await waitFor(() => expect(screen.getByRole("link", { name: "Open in VS Code" }).getAttribute("href"))
        .toBe("vscode://file/work/initial/src/main.ts:7"));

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
      await fireEvent.click(settings.getByRole("button", { name: "Close Settings" }));
      await fireEvent.click(within(screen.getByRole("complementary")).getByRole("button", { name: "Settings" }));
      const reopened = within(screen.getByRole("dialog", { name: "Settings" }));
      expect(reopened.queryByRole("alert")).toBeNull();

      earlierScan = current;
      current = { ...current, editors: [host.editors[0]!], currentEditor: "cursor" };
      await fireEvent.focus(window);
      const reopenedCode = reopened.getByRole<HTMLInputElement>("radio", { name: "VS Code" });
      await waitFor(() => expect(reopenedCode.getAttribute("aria-disabled")).toBeNull());
      expect(reopenedCode.checked).toBe(true);
      expect(screen.getByRole("link", { name: "Open in VS Code" }).getAttribute("href"))
        .toBe("vscode://file/work/initial/src/main.ts:7");

      await fireEvent.focus(window);
      await waitFor(() => expect(reopened.queryByRole("radio", { name: "VS Code" })).toBeNull());
      expect(reopened.getByText("Automatic default · Cursor")).toBeTruthy();
      expect(screen.getByRole("link", { name: "Open in Cursor" }).getAttribute("href"))
        .toBe("cursor://file/work/initial/src/main.ts:7");

      current = { ...current, editors: host.editors, currentEditor: "vscode" };
      await fireEvent.focus(window);
      await waitFor(() => expect(reopened.getByRole<HTMLInputElement>("radio", { name: "VS Code" }).checked).toBe(true));
      expect(reopened.getByRole("radio", { name: "Cursor" })).toBeTruthy();
      expect(screen.getByRole("link", { name: "Open in VS Code" }).getAttribute("href"))
        .toBe("vscode://file/work/initial/src/main.ts:7");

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

  it("uses the host scan default on a cold-start preference failure without pinning Settings", async () => {
    const nativeShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true, value(this: HTMLDialogElement) { this.open = true; },
    });
    try {
      history.replaceState(null, "", "/r/cold-start-review");
      const [cursorEditor, vscodeEditor] = host.editors;
      const codeEvidenceReview: StoredReview = {
        request: {
          schema: "diffpanel.review/1", reviewId: "cold-start-review", revision: 1, title: "Cold start", ask: "Check",
          requestedBy: { agent: "Synthetic agent" }, createdAt: host.scannedAt, groups: [{ id: "g1", title: "Core" }],
          items: [{
            id: "i1", group: "g1", title: "Inspect entry", summary: "Verify line link.",
            evidence: [{
              type: "code", repo: repository, path: "src/main.ts", commit: "synthetic-sha",
              startLine: 11, endLine: 13, excerpt: "const a = 1;\nconst b = 2;\nconst c = 3;", focusLines: [12],
            }],
            basis: [], actions: [{ id: "ok", kind: "accept", label: "Accept", outcome: "Done" }],
            recommended: "ok", recommendationReason: "Looks right.", comment: { requiredFor: [] },
          }],
        },
        decisions: {
          schema: "diffpanel.decisions/1", reviewId: "cold-start-review", revision: 1, state: "open",
          snapshot: "1".repeat(64), open: ["i1"], decisions: [], stale: [], summary: "", submittedAt: null,
        },
        progress: [], replies: [], cursor: 0,
      };
      const reviewClient: ReviewClient = {
        listReviews: async () => [], getReview: async () => codeEvidenceReview, watch: () => () => {},
      };
      let scannedHost: HostInfo = { ...host, editors: [vscodeEditor!, cursorEditor!], currentEditor: "cursor" };
      let settingsReply: () => Response = () => Response.json(
        { error: { message: "Settings store unavailable." } }, { status: 503 },
      );
      const coldFetcher = vi.fn<typeof fetch>(async (url) => {
        if (url === "/api/host") return Response.json(scannedHost);
        if (url === "/api/settings") return settingsReply();
        if (url === "/api/repositories") return Response.json({ repositories });
        return new Response(null, { status: 404 });
      });

      render(Shell, { client: reviewClient, hostClient: createHostClient(coldFetcher) });
      const initialLink = await screen.findByRole<HTMLAnchorElement>("link", { name: "Open in Cursor" });
      expect(initialLink.getAttribute("href")).toBe("cursor://file/work/Synthetic%20repo/src/main.ts:12");
      const menuTrigger = screen.getByRole("button", { name: "More ways to open src/main.ts:12" });
      const menu = document.getElementById(menuTrigger.getAttribute("popovertarget")!)!;
      expect(within(menu).getAllByRole("link", { hidden: true }).map((link) => link.getAttribute("href"))).toEqual([
        "vscode://file/work/Synthetic%20repo/src/main.ts:12",
        "cursor://file/work/Synthetic%20repo/src/main.ts:12",
      ]);

      await fireEvent.click(within(screen.getByRole("complementary")).getByRole("button", { name: "Settings" }));
      const dialog = within(screen.getByRole("dialog", { name: "Settings" }));
      expect(dialog.getByRole("alert").textContent).toContain("Could not read the saved editor preference.");
      const vscodeRadio = dialog.getByRole<HTMLInputElement>("radio", { name: "VS Code" });
      const cursorRadio = dialog.getByRole<HTMLInputElement>("radio", { name: "Cursor" });
      expect(vscodeRadio.checked).toBe(false);
      expect(cursorRadio.checked).toBe(false);

      // An explicit automatic preference clears the error and switches to the first detected editor.
      settingsReply = () => Response.json({ kind: "diffpanel.settings/1", editor: null, currentEditor: "vscode" });
      await fireEvent.focus(window);
      await waitFor(() => expect(dialog.queryByRole("alert")).toBeNull());
      expect(screen.getByRole("link", { name: "Open in VS Code" }).getAttribute("href"))
        .toBe("vscode://file/work/Synthetic%20repo/src/main.ts:12");
      expect(vscodeRadio.checked).toBe(false);
      expect(cursorRadio.checked).toBe(false);

      // Once automatic default is known, a later transient read failure keeps the first detected editor.
      settingsReply = () => Response.json({ error: { message: "Temporary outage." } }, { status: 503 });
      await fireEvent.focus(window);
      await waitFor(() => expect(dialog.getByRole("alert").textContent).toContain("Temporary outage."));
      expect(screen.getByRole("link", { name: "Open in VS Code" }).getAttribute("href"))
        .toBe("vscode://file/work/Synthetic%20repo/src/main.ts:12");

      // A known saved preference is preserved across later failed reads while that editor remains detected.
      settingsReply = () => Response.json({ kind: "diffpanel.settings/1", editor: "cursor", currentEditor: "cursor" });
      await fireEvent.focus(window);
      await waitFor(() => expect(cursorRadio.checked).toBe(true));
      expect(dialog.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("link", { name: "Open in Cursor" }).getAttribute("href"))
        .toBe("cursor://file/work/Synthetic%20repo/src/main.ts:12");

      scannedHost = { ...scannedHost, currentEditor: "vscode" };
      settingsReply = () => Response.json({ error: { message: "Still unavailable." } }, { status: 503 });
      await fireEvent.focus(window);
      await waitFor(() => expect(dialog.getByRole("alert").textContent).toContain("Still unavailable."));
      expect(cursorRadio.checked).toBe(true);
      expect(screen.getByRole("link", { name: "Open in Cursor" }).getAttribute("href"))
        .toBe("cursor://file/work/Synthetic%20repo/src/main.ts:12");
    } finally {
      if (nativeShowModal) Object.defineProperty(HTMLDialogElement.prototype, "showModal", nativeShowModal);
      else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    }
  });

  it("ignores an undetected scan default and preserves the empty fallback on cold-start preference failure", async () => {
    const [cursorEditor, vscodeEditor] = host.editors;
    const failSettings = async () => { throw new Error("Preference read failed."); };

    const missingDefault = hostSession({
      getHost: async () => ({ ...host, editors: [vscodeEditor!, cursorEditor!], currentEditor: "zed" }),
      getSettings: failSettings,
    });
    await missingDefault.refreshHost();
    expect(missingDefault.host?.currentEditor).toBe("vscode");
    expect(missingDefault.preferredEditor).toBeNull();
    expect(missingDefault.editorError).toContain("Preference read failed.");

    const noEditors = hostSession({
      getHost: async () => ({ ...host, editors: [], currentEditor: "cursor" }),
      getSettings: failSettings,
    });
    await noEditors.refreshHost();
    expect(noEditors.host?.currentEditor).toBeNull();
    expect(noEditors.preferredEditor).toBeNull();

    const coldRescan = hostSession({
      rescan: async () => ({ ...host, editors: [vscodeEditor!, cursorEditor!], currentEditor: "cursor" }),
      getSettings: failSettings,
    });
    await coldRescan.rescan();
    expect(coldRescan.host?.currentEditor).toBe("cursor");
    expect(coldRescan.preferredEditor).toBeNull();
    expect(coldRescan.editorError).toContain("Preference read failed.");

    // A failed host scan surfaces immediately even if getSettings hangs, retains a timely read, and ignores a stale one.
    const scanWithCursor: HostInfo = { ...host, editors: [vscodeEditor!, cursorEditor!], currentEditor: "cursor" };
    let resolveTimelySettings!: (value: { editor: HostInfo["currentEditor"] }) => void;
    const timelySettings = new Promise<{ editor: HostInfo["currentEditor"] }>((resolve) => { resolveTimelySettings = resolve; });
    const partialColdStart = hostSession({
      getHost: vi.fn<HostClient["getHost"]>()
        .mockRejectedValueOnce(new Error("Host scan failed."))
        .mockResolvedValueOnce(scanWithCursor),
      getSettings: vi.fn<HostClient["getSettings"]>()
        .mockReturnValueOnce(timelySettings)
        .mockRejectedValueOnce(new Error("Preference read failed.")),
    });
    await partialColdStart.refreshHost();
    expect(partialColdStart.editorBusy).toBe(false);
    expect(partialColdStart.host).toBeNull();
    expect(partialColdStart.editorError).toContain("Host scan failed.");
    resolveTimelySettings({ editor: null });
    await timelySettings;
    await Promise.resolve();
    await partialColdStart.refreshHost();
    expect(partialColdStart.host?.currentEditor).toBe("vscode");
    expect(partialColdStart.preferredEditor).toBeNull();
    expect(partialColdStart.editorError).toContain("Preference read failed.");

    let resolveLateSettings!: (value: { editor: HostInfo["currentEditor"] }) => void;
    const lateSettings = new Promise<{ editor: HostInfo["currentEditor"] }>((resolve) => { resolveLateSettings = resolve; });
    const hungSettings = hostSession({
      getHost: vi.fn<HostClient["getHost"]>()
        .mockRejectedValueOnce(new Error("Initial host scan failed."))
        .mockResolvedValueOnce(scanWithCursor),
      getSettings: vi.fn<HostClient["getSettings"]>()
        .mockReturnValueOnce(lateSettings)
        .mockResolvedValueOnce({ editor: "cursor" }),
    });
    await hungSettings.refreshHost();
    expect(hungSettings.editorBusy).toBe(false);
    expect(hungSettings.editorError).toContain("Initial host scan failed.");
    await hungSettings.refreshHost();
    await hungSettings.setEditor("vscode");
    resolveLateSettings({ editor: null });
    await lateSettings;
    await Promise.resolve();
    expect(hungSettings.preferredEditor).toBe("vscode");
    expect(hungSettings.host?.currentEditor).toBe("vscode");
  });
});

describe("Settings repository folders", () => {
  it("lists a cited repository without a checkout, saves its folder and updates the evidence links", async () => {
    const prototype = HTMLDialogElement.prototype;
    const native = Object.getOwnPropertyDescriptors(prototype);
    Object.defineProperties(prototype, {
      showModal: { configurable: true, value(this: HTMLDialogElement) { this.setAttribute("open", ""); } },
      close: { configurable: true, value(this: HTMLDialogElement) { this.removeAttribute("open"); this.dispatchEvent(new Event("close")); } },
    });
    try {
      history.replaceState(null, "", "/r/folder-review");
      const review: StoredReview = {
        request: {
          schema: "diffpanel.review/1", reviewId: "folder-review", revision: 1, title: "Folder review", ask: "Decide",
          requestedBy: { agent: "Test agent" }, createdAt: host.scannedAt, groups: [{ id: "g", title: "Group" }],
          items: [{
            id: "item", group: "g", title: "Test item", summary: "Change the file.",
            evidence: [{ type: "diff", path: "src/main.ts", patch: "@@ -2 +7 @@\n-old\n+new", repo: repository }],
            basis: [],
            actions: [
              { id: "yes", kind: "accept", label: "Accept", outcome: "Keep" },
              { id: "no", kind: "reject", label: "Reject", outcome: "Drop" },
            ],
            recommended: "yes", recommendationReason: "Keep the change.", comment: { requiredFor: [] },
          }],
        },
        decisions: {
          schema: "diffpanel.decisions/1", reviewId: "folder-review", revision: 1, state: "open",
          snapshot: "0".repeat(64), open: ["item"], decisions: [], stale: [], summary: "", submittedAt: null,
        },
        progress: [], replies: [], cursor: 0,
      };
      const client: ReviewClient = { listReviews: async () => [], getReview: async () => review, watch: () => () => {} };
      let folders: { repository: string; folder: string | null; source: "set" | "found" | null }[] = [];
      const writes: unknown[] = [];
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        if (url === "/api/host") return Response.json(host);
        if (url === "/api/settings") return Response.json({ editor: "vscode" });
        if (url === "/api/repositories") return Response.json({ repositories: folders });
        if (url === "/api/repositories/folder") {
          const body = JSON.parse(String(init?.body));
          writes.push(body);
          if (!String(body.folder).startsWith("/")) return Response.json({ error: { message: "Expected an absolute folder." } }, { status: 400 });
          folders = [{ repository: body.repository, folder: body.folder, source: "set" }];
          return Response.json({ repositories: folders });
        }
        return new Response(null, { status: 404 });
      });

      render(Shell, { client, hostClient: createHostClient(fetcher) });
      expect(await screen.findByText("Local path unavailable.")).toBeTruthy();
      await fireEvent.click(within(screen.getByRole("complementary")).getByRole("button", { name: "Settings" }));
      const settings = within(screen.getByRole("dialog", { name: "Settings" }));
      const row = settings.getByText(repository).closest("li")!;
      expect(within(row).getByText("Not found")).toBeTruthy();
      await fireEvent.click(within(row).getByRole("button", { name: `Set folder for ${repository}` }));

      const input = settings.getByRole<HTMLInputElement>("textbox", { name: `Folder for ${repository}` });
      await fireEvent.input(input, { target: { value: "relative/checkout" } });
      await fireEvent.submit(input.closest("form")!);
      expect((await settings.findByRole("alert")).textContent).toContain("Expected an absolute folder.");
      expect(settings.queryByText("relative/checkout", { selector: "span" })).toBeNull();

      await fireEvent.input(input, { target: { value: "/work/saved-checkout" } });
      await fireEvent.submit(input.closest("form")!);
      await waitFor(() => expect(within(row).getByText("/work/saved-checkout")).toBeTruthy());
      expect(writes).toEqual([
        { repository, folder: "relative/checkout" },
        { repository, folder: "/work/saved-checkout" },
      ]);
      expect(settings.queryByRole("alert")).toBeNull();
      expect(within(row).getByRole("button", { name: `Change folder for ${repository}` })).toBeTruthy();
      await waitFor(() => expect(screen.getByRole("link", { name: "Open in VS Code" }).getAttribute("href"))
        .toBe("vscode://file/work/saved-checkout/src/main.ts:7"));
    } finally {
      for (const key of ["showModal", "close"]) {
        if (native[key]) Object.defineProperty(prototype, key, native[key]);
        else Reflect.deleteProperty(prototype, key);
      }
      history.replaceState(null, "", "/");
    }
  });
});
