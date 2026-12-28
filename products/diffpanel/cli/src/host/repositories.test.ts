import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    ["github.com:Octo/Widget.git", "Octo/Widget"],
    ["test-user@GITHUB.COM:Octo/Widget.git/", "Octo/Widget"],
    ["ssh://github.com/Octo/Widget.git", "Octo/Widget"],
    ["ssh://test-user@GITHUB.COM:22/Octo/Widget.git/", "Octo/Widget"],
    ["https://GITHUB.COM:443/Octo/Widget.git/", "Octo/Widget"],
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
    "ssh://github.com:2222/octo/widget",
    "https://github.com/octo/widget?ref=main",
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
    const scp = await repository("extra", "scp", "github.com:Octo/Scp.git");
    await repository("work", "other", "https://gitlab.com/octo/other.git");
    await repository("work", "bare");
    await mkdir(join(root, "work", "plain"));
    const found = await findRepositories({ capturedRoots: [captured], roots: [join(root, "extra")] });
    expect(Object.fromEntries([...found].map(([key, match]) => [key, match.folder]))).toEqual({
      "octo/captured": captured, "octo/sibling": sibling, "octo/ssh": ssh, "octo/scp": scp,
    });
    expect(found.get("octo/scp")?.repository).toBe("Octo/Scp");
  });

  it("finds dot-named and symlinked checkouts, and uses the first origin URL", async () => {
    const dotted = await repository("extra", ".github", "https://github.com/octo/.github");
    const real = await repository("elsewhere", "real", "https://github.com/octo/linked");
    await symlink(real, join(root, "extra", "linked"));
    const multi = await repository("extra", "multi", "https://github.com/octo/first");
    execFileSync("git", ["-C", multi, "config", "--add", "remote.origin.url", "https://github.com/octo/second"]);
    const found = await findRepositories({ capturedRoots: [], roots: [join(root, "extra")] });
    expect(Object.fromEntries([...found].map(([key, match]) => [key, match.folder]))).toEqual({
      "octo/.github": dotted, "octo/linked": join(root, "extra", "linked"), "octo/first": multi,
    });
  });

  it("ignores repository variables inherited from the environment", async () => {
    const a = await repository("work", "a", "https://github.com/octo/a");
    await repository("work", "b", "https://github.com/octo/b");
    vi.stubEnv("GIT_DIR", join(a, ".git"));
    try {
      const found = await findRepositories({ capturedRoots: [a], roots: [] });
      expect([...found.keys()]).toEqual(["octo/a", "octo/b"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not accept an origin with text after the URL", async () => {
    const folder = await repository("extra", "odd", "https://github.com/octo/odd");
    execFileSync("git", ["-C", folder, "config", "remote.origin.url", "https://github.com/octo/odd\nextra"]);
    expect((await findRepositories({ capturedRoots: [], roots: [join(root, "extra")] })).size).toBe(0);
  });

  it("does not remember a repository when clearing a folder that was never set", async () => {
    const store = new SettingsStore(root);
    await store.setFolder("octo/never", null);
    expect((await store.read()).known).toEqual([]);
  });

  it("finds more repositories than it runs git for at once", async () => {
    for (let index = 0; index < 20; index++) await repository("many", `r${index}`, `https://github.com/octo/r${index}`);
    expect((await findRepositories({ capturedRoots: [], roots: [join(root, "many")] })).size).toBe(20);
  }, 20_000);

  it("scans one level only", async () => {
    await repository(join("extra", "nested"), "deep", "https://github.com/octo/deep");
    expect((await findRepositories({ capturedRoots: [], roots: [join(root, "extra")] })).size).toBe(0);
  });

  it("lets a folder the owner set win over a found one", async () => {
    const found = await repository("work", "widget", "https://github.com/octo/widget");
    const chosen = join(root, "chosen");
    const settings = { ...emptySettings(), folders: { "octo/widget": chosen, "octo/missing": join(root, "gone") } };
    const report = await reportRepositories(settings, { capturedRoots: [found] });
    expect(report.repositories).toEqual([
      { repository: "octo/missing", folder: join(root, "gone"), source: "set" },
      { repository: "octo/widget", folder: chosen, source: "set" },
    ]);
    const plain = await reportRepositories(emptySettings(), { capturedRoots: [found] });
    expect(plain.repositories).toEqual([{ repository: "octo/widget", folder: found, source: "found" }]);
  });

  it("matches names without regard to case, so a set folder still wins", async () => {
    const found = await repository("work", "widget", "git@github.com:Octo/Widget.git");
    const store = new SettingsStore(root);
    const chosen = join(root, "chosen");
    await store.setFolder("octo/widget", chosen);
    const report = await reportRepositories(await store.read(), { capturedRoots: [found] });
    expect(report.repositories).toEqual([{ repository: "Octo/Widget", folder: chosen, source: "set" }]);
    await store.setFolder("OCTO/WIDGET", null);
    expect((await reportRepositories(await store.read(), { capturedRoots: [found] })).repositories)
      .toEqual([{ repository: "Octo/Widget", folder: found, source: "found" }]);
  });

  it("shows a known repository with no folder as not found", async () => {
    const store = new SettingsStore(root);
    await store.setFolder("octo/widget", join(root, "chosen"));
    await store.setFolder("octo/widget", null);
    expect((await reportRepositories(await store.read(), { capturedRoots: [] })).repositories)
      .toEqual([{ repository: "octo/widget", folder: null, source: null }]);
    await store.remember(["Octo/Widget", "octo/other"]);
    expect((await store.read()).known).toEqual(["octo/widget", "octo/other"]);
  });

  it("keeps settings across a restart and writes them privately", async () => {
    const first = new SettingsStore(root);
    await first.patch({ editor: "zed", roots: [join(root, "extra"), join(root, "extra")] });
    await first.setFolder("octo/widget", join(root, "chosen"));
    const restarted = await new SettingsStore(root).read();
    expect(restarted).toMatchObject({
      editor: "zed", roots: [join(root, "extra")], folders: { "octo/widget": join(root, "chosen") }, known: ["octo/widget"],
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
    expect(() => store.setFolder("octo/widget", `${root}/link/../repo`)).toThrow(SettingsError);
    expect(() => store.setFolder("octo/widget", "/work\\link\\..\\repo")).toThrow(SettingsError);
    expect(() => store.patch({ editor: "emacs" as never })).toThrow(SettingsError);
    await writeFile(store.path, "{not json,}");
    expect(await store.read()).toEqual(emptySettings());
    await store.remember(["octo/widget"]);
    const kept = (await readdir(root)).filter((name) => name.startsWith("settings.json.damaged-"));
    expect(kept).toHaveLength(1);
    expect(await readFile(join(root, kept[0]!), "utf8")).toBe("{not json,}");
    await writeFile(store.path, JSON.stringify({ editor: "nano", roots: ["rel", 4], folders: { "octo/ok": "/ok", bad: "/x" } }));
    expect(await store.read()).toMatchObject({ editor: null, roots: [], folders: { "octo/ok": "/ok" } });
    await store.patch({ editor: "cursor" });
    expect(JSON.parse(await readFile(store.path, "utf8")).editor).toBe("cursor");
  });

  it("keeps the auto-archive age: 30 days by default, Never only when saved as null, anything else refused or dropped", async () => {
    const store = new SettingsStore(root);
    expect((await store.read()).autoArchiveDays).toBe(30);
    await store.patch({ autoArchiveDays: null });
    expect((await store.read()).autoArchiveDays).toBeNull();
    await store.patch({ autoArchiveDays: 90 });
    await store.patch({ editor: null });
    expect((await store.read()).autoArchiveDays).toBe(90);
    for (const bad of [7, 0, "30", undefined]) {
      if (bad !== undefined) expect(() => store.patch({ autoArchiveDays: bad as never })).toThrow(SettingsError);
    }
    await writeFile(store.path, JSON.stringify({ autoArchiveDays: 7 }));
    expect((await store.read()).autoArchiveDays).toBe(30);
    await writeFile(store.path, JSON.stringify({ autoArchiveDays: null }));
    expect((await store.read()).autoArchiveDays).toBeNull();
  });

  it("keeps the appearance: System by default, an unknown value refused on save and read as System", async () => {
    const store = new SettingsStore(root);
    expect((await store.read()).appearance).toBe("system");
    await store.patch({ appearance: "dark" });
    await store.patch({ editor: null });
    expect((await store.read()).appearance).toBe("dark");
    for (const bad of ["sepia", "", null, true]) {
      expect(() => store.patch({ appearance: bad as never })).toThrow(SettingsError);
    }
    expect((await store.read()).appearance).toBe("dark");
    await writeFile(store.path, JSON.stringify({ appearance: "sepia" }));
    expect((await store.read()).appearance).toBe("system");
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
