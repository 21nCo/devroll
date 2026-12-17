import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { editorLink } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostScanner, scanEditors } from "./editors.js";

describe("editor detection", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "diffpanel-host-test-"));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  async function command(directory: string, name: string, mode = 0o755) {
    await mkdir(directory, { recursive: true });
    const path = join(directory, name);
    await writeFile(path, "#!/bin/sh\n");
    await chmod(path, mode);
    return path;
  }

  it("returns an empty list when nothing is installed", async () => {
    const info = await scanEditors({ path: join(root, "bin"), platform: "darwin", applicationsDirectories: [join(root, "apps")] });
    expect(info).toMatchObject({ kind: "diffpanel.host/1", currentEditor: null, editors: [] });
  });

  it("finds commands on PATH in the fixed list order", async () => {
    const one = join(root, "one");
    const two = join(root, "two");
    await command(two, "idea");
    await command(one, "zed");
    await command(two, "code");
    const info = await scanEditors({ path: [one, two].join(delimiter), platform: "linux" });
    expect(info.editors.map((editor) => editor.id)).toEqual(["vscode", "zed", "idea"]);
    expect(info.currentEditor).toBe("vscode");
    expect(info.editors[1]!.found).toEqual({ via: "path", path: join(one, "zed") });
  });

  it("ignores non-executable files", async () => {
    await command(join(root, "bin"), "cursor", 0o644);
    const info = await scanEditors({ path: join(root, "bin"), platform: "linux" });
    expect(info.editors).toEqual([]);
  });

  it("finds app bundles on macOS only, preferring PATH", async () => {
    const apps = join(root, "apps");
    const bin = join(root, "bin");
    for (const app of ["Cursor.app", "Windsurf.app", "IntelliJ IDEA CE.app"]) {
      await command(join(apps, app, "Contents", "MacOS"), "launcher");
    }
    await mkdir(join(apps, "Zed.app"), { recursive: true });
    await command(bin, "windsurf");
    const mac = await scanEditors({ path: bin, platform: "darwin", applicationsDirectories: [apps] });
    expect(mac.editors.map((editor) => [editor.id, editor.found.via])).toEqual([
      ["cursor", "app"], ["windsurf", "path"], ["idea", "app"],
    ]);
    const linux = await scanEditors({ path: bin, platform: "linux", applicationsDirectories: [apps] });
    expect(linux.editors.map((editor) => editor.id)).toEqual(["windsurf"]);
  });

  it("does not report another editor's bundled launcher", async () => {
    const real = await command(join(root, "apps", "Cursor.app", "Contents", "Resources", "app", "bin"), "code");
    await mkdir(join(root, "bin"), { recursive: true });
    await symlink(real, join(root, "bin", "code"));
    await command(join(root, "bin"), "cursor");
    const info = await scanEditors({ path: join(root, "bin"), platform: "linux" });
    expect(info.editors.map((editor) => editor.id)).toEqual(["cursor"]);
    expect(info.currentEditor).toBe("cursor");
  });

  it("rescan updates scannedAt", async () => {
    let tick = 0;
    const scanner = new HostScanner({ path: "", platform: "linux", now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)) });
    const first = await scanner.get();
    const second = await scanner.rescan();
    expect(second.scannedAt).not.toBe(first.scannedAt);
    expect(await scanner.get()).toBe(second);
  });
});

describe("editor links", () => {
  const path = "/Users/test user/café/a#b.ts";
  const encoded = "/Users/test%20user/caf%C3%A9/a%23b.ts";
  it("builds each form with encoded paths", () => {
    expect(editorLink("vscode", path, 7)).toBe(`vscode://file${encoded}:7`);
    expect(editorLink("cursor", path, 7)).toBe(`cursor://file${encoded}:7`);
    expect(editorLink("windsurf", path, 7)).toBe(`windsurf://file${encoded}:7`);
    expect(editorLink("zed", path, 7)).toBe(`zed://file${encoded}:7`);
    expect(editorLink("sublime", path, 7)).toBe(`subl://open?url=${encodeURIComponent(`file://${encoded}`)}&line=7`);
    expect(editorLink("idea", path, 7)).toBe(`idea://open?file=${encodeURIComponent(path)}&line=7`);
  });
  it("rejects relative paths and bad lines", () => {
    expect(() => editorLink("zed", "a.ts", 1)).toThrow();
    expect(() => editorLink("zed", "/a.ts", 0)).toThrow();
  });
});
