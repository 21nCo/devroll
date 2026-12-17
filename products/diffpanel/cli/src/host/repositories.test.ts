import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findRepositories, parseGithubRemote, reportRepositories } from "./repositories.js";
import { SettingsError, SettingsStore, emptySettings, resolveEditor } from "./settings.js";

describe("repository folders and settings", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "diffpanel-repositories-test-"));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  async function repository(parent: string, folder: string, remote?: string) {
    const path = join(root, parent, folder);
    await mkdir(path, { recursive: true });
    execFileSync("git", ["init", "-q", path]);
    if (remote) execFileSync("git", ["-C", path, "remote", "add", "origin", remote]);
    return path;
  }

  it.each([
    ["https://github.com/octo/widget", "octo/widget"],
    ["https://github.com/octo/widget.git", "octo/widget"],
    ["git@github.com:octo/widget", "octo/widget"],
    ["git@github.com:octo/widget.git", "octo/widget"],
    ["ssh://git@github.com/octo/widget", "octo/widget"],
    ["ssh://git@github.com/octo/widget.git", "octo/widget"],
    ["https://github.com/octo/widget.js.git", "octo/widget.js"],
  ])("matches %s", (remote, expected) => {
    expect(parseGithubRemote(remote)).toBe(expected);
  });

  it.each([
    "https://gitlab.com/octo/widget.git",
    "https://github.com.evil.example/octo/widget",
    "http://github.com/octo/widget",
    "https://github.com/octo/widget/extra",
    "https://github.com/octo",
    "git://github.com/octo/widget",
    "git@github.com:octo/widget/extra.git",
    "https://github.com/../widget",
    "",
  ])("does not match %s", (remote) => {
    expect(parseGithubRemote(remote)).toBeNull();
  });

  it("finds each remote form next to a captured repository and in added roots", async () => {
    const captured = await repository("work", "captured", "https://github.com/octo/captured.git");
    const sibling = await repository("work", "sibling", "git@github.com:octo/sibling");
    const ssh = await repository("extra", "ssh", "ssh://git@github.com/octo/ssh.git");
    await repository("work", "other", "https://gitlab.com/octo/other.git");
    await repository("work", "bare");
    await mkdir(join(root, "work", "plain"));
    const found = await findRepositories({ capturedRoots: [captured], roots: [join(root, "extra")] });
    expect(Object.fromEntries(found)).toEqual({
      "octo/captured": captured, "octo/sibling": sibling, "octo/ssh": ssh,
    });
  });

  it("scans one level only", async () => {
    await repository(join("extra", "nested"), "deep", "https://github.com/octo/deep");
    expect((await findRepositories({ capturedRoots: [], roots: [join(root, "extra")] })).size).toBe(0);
  });

  it("lets a folder the owner set win over a found one", async () => {
    const found = await repository("work", "widget", "https://github.com/octo/widget");
    const chosen = join(root, "chosen");
    const settings = { ...emptySettings(), folders: { "octo/widget": chosen, "octo/missing": join(root, "gone") } };
    const report = await reportRepositories(settings, { capturedRoots: [found], roots: [] });
    expect(report.repositories).toEqual([
      { repository: "octo/missing", folder: join(root, "gone"), source: "set" },
      { repository: "octo/widget", folder: chosen, source: "set" },
    ]);
    const plain = await reportRepositories(emptySettings(), { capturedRoots: [found], roots: [] });
    expect(plain.repositories).toEqual([{ repository: "octo/widget", folder: found, source: "found" }]);
  });

  it("keeps settings across a restart and writes them privately", async () => {
    const first = new SettingsStore(root);
    await first.patch({ editor: "zed", roots: [join(root, "extra"), join(root, "extra")] });
    await first.setFolder("octo/widget", join(root, "chosen"));
    const restarted = await new SettingsStore(root).read();
    expect(restarted).toMatchObject({
      editor: "zed", roots: [join(root, "extra")], folders: { "octo/widget": join(root, "chosen") },
    });
    expect((await stat(first.path)).mode & 0o777).toBe(0o600);
    await first.setFolder("octo/widget", null);
    expect((await new SettingsStore(root).read()).folders).toEqual({});
  });

  it("serializes concurrent updates", async () => {
    const store = new SettingsStore(root);
    await Promise.all(["a", "b", "c", "d"].map((name) => store.setFolder(`octo/${name}`, join(root, name))));
    expect(Object.keys((await store.read()).folders)).toEqual(["octo/a", "octo/b", "octo/c", "octo/d"]);
  });

  it("rejects invalid input and ignores a damaged file", async () => {
    const store = new SettingsStore(root);
    expect(() => store.setFolder("not a repository", join(root, "x"))).toThrow(SettingsError);
    expect(() => store.setFolder("../escape", join(root, "x"))).toThrow(SettingsError);
    expect(() => store.setFolder("octo/widget", "relative/path")).toThrow(SettingsError);
    expect(() => store.patch({ editor: "emacs" as never })).toThrow(SettingsError);
    await writeFile(store.path, "{not json");
    expect(await store.read()).toEqual(emptySettings());
    await writeFile(store.path, JSON.stringify({ editor: "nano", roots: ["rel", 4], folders: { "octo/ok": "/ok", bad: "/x" } }));
    expect(await store.read()).toMatchObject({ editor: null, roots: [], folders: { "octo/ok": "/ok" } });
    await store.patch({ editor: "cursor" });
    expect(JSON.parse(await readFile(store.path, "utf8")).editor).toBe("cursor");
  });

  it("falls back to the first detected editor when the saved one disappears", () => {
    const detected = (...ids: string[]) => ({ editors: ids.map((id) => ({ id })) }) as never;
    const saved = { ...emptySettings(), editor: "zed" as const };
    expect(resolveEditor(saved, detected("vscode", "zed"))).toBe("zed");
    expect(resolveEditor(saved, detected("vscode", "idea"))).toBe("vscode");
    expect(resolveEditor(saved, detected())).toBeNull();
    expect(resolveEditor(emptySettings(), detected("cursor"))).toBe("cursor");
  });
});
