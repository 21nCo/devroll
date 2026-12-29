import { execFileSync } from "node:child_process";
import { constants, statSync } from "node:fs";
import { access, chmod, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { sha256 } from "diffpanel/node";
import type { CapturedReview } from "@diffpanel/git";
import { AssetStore } from "./assets/asset-store.js";
import { MissingAssetError } from "./missing-assets.js";
import { ReviewStore } from "./reviews/review-store.js";
import { DiffpanelStore } from "./store.js";
import { TINY_PNGS } from "./testing/tiny-pngs.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open), stat: vi.fn(actual.stat), writeFile: vi.fn(actual.writeFile) };
});

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.mocked(writeFile).mockReset();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

// Runs are stamped with a millisecond `created_at`, and retention orders ties by the random run id,
// so tests that rely on which run is latest create each run at a strictly later, controlled time.
function useRunClock(): () => void {
  vi.useFakeTimers({ toFake: ["Date"] });
  let next = Date.parse("2026-01-01T00:00:00.000Z");
  return () => {
    next += 1_000;
    vi.setSystemTime(next);
  };
}

function expectCreatedInOrder(store: DiffpanelStore, runIds: string[]): void {
  const createdAt = new Map(store.listRuns(undefined, true).map((run) => [run.runId, Date.parse(run.createdAt)]));
  for (let index = 1; index < runIds.length; index += 1) {
    expect(createdAt.get(runIds[index]!)).toBeGreaterThan(createdAt.get(runIds[index - 1]!)!);
  }
}

function capturedReview(): CapturedReview {
  return {
    repositoryId: "repo-1",
    repositoryRoot: "/tmp/example",
    repositoryName: "example",
    scope: { type: "worktree", baseRef: "HEAD", baseSha: "abc" },
    skipped: [],
    files: [{
      id: "file-1",
      filePath: "src/example.ts",
      oldPath: null,
      status: "modified",
      beforeContent: Buffer.from("before\n"),
      afterContent: Buffer.from("after\n"),
      additions: 1,
      deletions: 1,
      language: "typescript",
      size: 6,
      items: [{
        id: "item-1",
        kind: "hunk",
        filePath: "src/example.ts",
        oldPath: null,
        status: "modified",
        ordinal: 0,
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        patch: "@@ -1 +1 @@\n-before\n+after",
        contentHash: "hash",
      }],
    }],
  };
}

function generatedReview(runId: string) {
  return {
    schemaVersion: 1 as const,
    runId,
    generator: "test",
    diagramAssessment: { kind: "other" as const, reasoning: "One local value edit.", overviewOmissionReason: "No ownership or flow changes to draw." },
    chapters: [{ id: "chapter-1", order: 1, title: "Review the behavior", summary: "One coherent behavior changed.", itemRefs: ["item-1"], keyChanges: [] }],
    prologue: {
      motivation: null,
      outcome: null,
      diagram: null,
      keyChanges: [{ summary: "Behavior now follows the replacement", description: "The original value is replaced in one location." }],
      focusAreas: [{ type: "testing-gap" as const, severity: "info" as const, title: "Focused test coverage", description: "The behavior changed without accompanying tests; confirm existing coverage is sufficient.", locations: ["src/example.ts"] }],
      complexity: { level: "low" as const, reasoning: "One small file changed." },
    },
  };
}

describe.skipIf(process.platform === "win32")("run storage permissions", () => {
  const mode = async (path: string) => (await stat(path)).mode & 0o777;
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "diffpanel-permissions-"));
    temporaryDirectories.push(home);
  });

  it.each([
    { Store: DiffpanelStore, name: "DiffpanelStore", entry: "diffpanel.sqlite3" },
    { Store: ReviewStore, name: "ReviewStore", entry: "reviews.sqlite" },
    { Store: AssetStore, name: "AssetStore", entry: "assets" },
  ])("checks and opens the same home in $name when the path has linked/../library", async ({ Store, entry }) => {
    const root = await realpath(home);
    const library = join(root, "library");
    const physicalLibrary = join(root, "physical", "library");
    const runs = join(library, "runs");
    const target = join(root, "physical", "target");
    await mkdir(runs, { recursive: true });
    await mkdir(physicalLibrary, { recursive: true });
    await mkdir(target);
    await symlink(target, join(root, "linked"));
    const alias = `${root}/linked/../library`;
    expect(await realpath(alias)).toBe(physicalLibrary);
    const before = (await readdir(root, { recursive: true })).sort();
    const actual = (await vi.importActual<typeof import("node:fs")>("node:fs")).statSync;
    vi.mocked(statSync).mockImplementation((path, options) => {
      const entry = actual(path, options);
      if (path === runs && entry) entry.uid = (process.geteuid?.() ?? 0) + 1;
      return entry;
    });
    try {
      await expect(Store.open(alias).then((store) => store.close())).rejects.toThrow("belongs to another account");
      expect((await readdir(root, { recursive: true })).sort()).toEqual(before);
    } finally {
      vi.mocked(statSync).mockReset();
    }
    const store = await Store.open(alias);
    try {
      expect(await readdir(library)).toContain(entry);
      expect(await readdir(physicalLibrary)).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("folds a missing folder before .. when opening a home", async () => {
    const root = await realpath(home);
    const library = join(root, "library");
    const store = await DiffpanelStore.open(`${root}/missing/../library`);
    try {
      expect(store.home).toBe(library);
      expect(await readdir(library)).toEqual(expect.arrayContaining(["blobs", "runs", "diffpanel.sqlite3"]));
      expect(await readdir(root)).toEqual(["library"]);
    } finally {
      store.close();
    }
  });

  it.each([
    ["", false], ["blobs", false], ["runs", false],
    ["", true], ["blobs", true], ["runs", true],
    ["assets", false], ["assets", true],
  ] as const)("refuses another account's home/%s (linked: %s) without changing the store", async (name, linked) => {
    const library = linked && !name ? join(home, "library") : home;
    const path = name ? join(library, name) : library;
    const directory = linked ? join(home, "linked-storage") : path;
    if (directory !== home) await mkdir(directory);
    if (linked) await symlink(directory, path);
    const runs = join(library, "runs");
    const orphan = join(runs, "unindexed-run");
    await mkdir(orphan, { recursive: true });
    await writeFile(join(orphan, "keep.txt"), "Keep this run.");
    await writeFile(join(directory, "keep.txt"), "Keep this folder.");
    const acl = () => process.platform === "darwin"
      ? execFileSync("/bin/ls", ["-lde", directory], { encoding: "utf8" }).split("\n").slice(1)
      : [];
    await chmod(directory, 0o770);
    if (process.platform === "darwin") execFileSync("/bin/chmod", ["+a", "everyone allow read", directory]);
    const previousAcl = acl();
    const before = (await readdir(home, { recursive: true })).sort();
    const otherUid = (await stat(directory)).uid + 1;
    const realUid = vi.spyOn(process as Required<NodeJS.Process>, "getuid").mockReturnValue(otherUid);
    const actual = (await vi.importActual<typeof import("node:fs")>("node:fs")).statSync;
    vi.mocked(statSync).mockImplementation((candidate, options) => {
      const entry = actual(candidate, options);
      if (candidate === path && entry) entry.uid = otherUid;
      return entry;
    });
    try {
      const message = `${path} belongs to another account. Set DIFFPANEL_HOME to a folder you own.`;
      await expect(DiffpanelStore.open(library).then((store) => store.close())).rejects.toThrow(message);
      await expect(ReviewStore.open(library).then((store) => store.close())).rejects.toThrow(message);
      await expect(AssetStore.open(library).then((store) => store.close())).rejects.toThrow(message);
      expect(await mode(directory)).toBe(0o770);
      expect(acl()).toEqual(previousAcl);
      expect((await readdir(home, { recursive: true })).sort()).toEqual(before);
      expect(await readFile(join(directory, "keep.txt"), "utf8")).toBe("Keep this folder.");
      expect(await readFile(join(orphan, "keep.txt"), "utf8")).toBe("Keep this run.");
    } finally {
      realUid.mockRestore();
      vi.mocked(statSync).mockReset();
    }
  });

  it("refuses another account's blob subfolder before looking up an existing or missing blob", async () => {
    const store = await DiffpanelStore.open(home);
    const review = capturedReview();
    try {
      await store.createPreparedRun(review);
      const hash = sha256(review.files[0]!.beforeContent!);
      const blob = join(store.blobsPath, hash.slice(0, 2), hash.slice(2));
      const directory = dirname(blob);
      const actual = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).stat;
      vi.mocked(stat).mockImplementation(async (path, options) => {
        const entry = await actual(path, options);
        if (path === directory && typeof entry.uid === "number") entry.uid = (process.geteuid?.() ?? 0) + 1;
        return entry;
      });
      const expectRefusal = async () => {
        vi.mocked(stat).mockClear();
        const error: unknown = await store.createPreparedRun(review).then(() => null, (error: unknown) => error);
        expect.soft(error).toMatchObject({
          message: `${directory} belongs to another account. Set DIFFPANEL_HOME to a folder you own.`,
        });
        expect.soft(vi.mocked(stat).mock.calls.map(([path]) => path)).not.toContain(blob);
      };
      try {
        await expectRefusal();
        await unlink(blob);
        await expectRefusal();
        await expect(access(blob)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        vi.mocked(stat).mockReset();
      }
    } finally {
      store.close();
    }
  });

  it("writes run payloads for the owner only", async () => {
    const store = await DiffpanelStore.open(home);
    try {
      const receipt = await store.createPreparedRun(capturedReview());
      await store.publish(receipt.runId, generatedReview(receipt.runId));
      for (const path of [receipt.receiptPath, receipt.generationInputPath, receipt.manifestPath, join(store.runsPath, receipt.runId, "review.json")]) {
        expect(await mode(path)).toBe(0o600);
      }
    } finally {
      store.close();
    }
  });

  it("creates private run folders", async () => {
    const store = await DiffpanelStore.open(home);
    try {
      const receipt = await store.createPreparedRun(capturedReview());
      for (const path of [store.runsPath, store.blobsPath, join(store.runsPath, receipt.runId)]) {
        expect(await mode(path)).toBe(0o700);
      }
    } finally {
      store.close();
    }
  });

  it("closes older storage folders and leaves existing file permissions alone", async () => {
    const first = await DiffpanelStore.open(home);
    let manifestPath: string;
    try {
      ({ manifestPath } = await first.createPreparedRun(capturedReview()));
    } finally {
      first.close();
    }
    const notes = join(first.runsPath, "notes.txt");
    await writeFile(notes, "user notes");
    await chmod(notes, 0o640);
    await chmod(manifestPath, 0o644);
    await chmod(first.runsPath, 0o755);
    const reopened = await DiffpanelStore.open(home);
    try {
      expect(await mode(notes)).toBe(0o640);
      expect(await mode(manifestPath)).toBe(0o644);
      expect(await mode(reopened.runsPath)).toBe(0o700);
    } finally {
      reopened.close();
    }
  });

  it("writes an atomic temporary file with owner-only permissions", async () => {
    const actual = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).writeFile;
    const modes: number[] = [];
    vi.mocked(writeFile).mockImplementation(async (path, ...rest) => {
      await actual(path, ...rest);
      if (String(path).endsWith(".tmp")) modes.push(await mode(String(path)));
    });
    const store = await DiffpanelStore.open(home);
    try {
      await store.createPreparedRun(capturedReview());
      expect(modes).toHaveLength(5);
      expect(new Set(modes)).toEqual(new Set([0o600]));
    } finally {
      store.close();
    }
  });

  it("closes each storage directory only once when preparing a review with many files", async () => {
    const capture = capturedReview();
    capture.files = Array.from({ length: 32 }, (_, index) => ({
      ...capture.files[0]!,
      id: `file-${index}`,
      filePath: `src/example-${index}.ts`,
      beforeContent: Buffer.from(`before ${index}\n`),
      afterContent: Buffer.from(`after ${index}\n`),
      items: [],
    }));
    vi.mocked(open).mockClear();
    const store = await DiffpanelStore.open(home);
    try {
      const receipt = await store.createPreparedRun(capture);
      const directories = vi.mocked(open).mock.calls
        .filter(([, flags]) => typeof flags === "number" && (flags & constants.O_DIRECTORY) !== 0)
        .map(([path]) => path);
      expect(directories).toContain(join(store.runsPath, receipt.runId));
      expect(directories.some((path) => String(path).startsWith(store.blobsPath + "/"))).toBe(true);
      expect(directories).toHaveLength(new Set(directories).size);
    } finally {
      store.close();
    }
  });

  it("opens, writes and reads through a linked runs directory without changing its target", async () => {
    const target = await mkdtemp(join(tmpdir(), "diffpanel-permissions-target-"));
    temporaryDirectories.push(target);
    await chmod(target, 0o755);
    const runs = join(home, "runs");
    await symlink(target, runs);
    const store = await DiffpanelStore.open(home);
    try {
      const receipt = await store.createPreparedRun(capturedReview());
      expect((await store.getRun(receipt.runId)).manifest.runId).toBe(receipt.runId);
      expect(await mode(join(target, receipt.runId, "manifest.json"))).toBe(0o600);
      expect(await readlink(runs)).toBe(target);
      expect(await mode(target)).toBe(0o755);
    } finally {
      store.close();
    }
  });

  it.skipIf(process.platform !== "darwin")("removes inherited ACLs from storage before writing run files", async () => {
    const access = "everyone allow list,search,read,file_inherit,directory_inherit";
    execFileSync("/bin/chmod", ["+a", access, home]);
    await mkdir(join(home, "runs"));
    let store = await DiffpanelStore.open(home);
    try {
      const receipt = await store.createPreparedRun(capturedReview());
      const runDirectory = join(store.runsPath, receipt.runId);
      execFileSync("/bin/chmod", ["+a", access, runDirectory]);
      store.close();
      store = await DiffpanelStore.open(home);
      await store.publish(receipt.runId, generatedReview(receipt.runId));
      for (const path of [store.runsPath, store.blobsPath, receipt.manifestPath, join(runDirectory, "review.json")]) {
        expect(execFileSync("/bin/ls", ["-lde", path], { encoding: "utf8" })).not.toContain("group:everyone");
      }
    } finally {
      store.close();
    }
  });
});

describe("DiffpanelStore", () => {
  it("opens the legacy database filename when it is the only existing store", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-legacy-store-"));
    temporaryDirectories.push(home);
    const legacyDatabase = join(home, "conductor.sqlite3");
    await writeFile(legacyDatabase, "");

    const store = await DiffpanelStore.open(home);
    expect(store.databasePath).toBe(join(await realpath(home), "conductor.sqlite3"));
    store.close();
  });

  it("reads repository roots without creating or migrating a library", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-roots-store-"));
    temporaryDirectories.push(home);
    expect(DiffpanelStore.readRepositoryRoots(join(home, "missing"))).toEqual([]);
    expect(DiffpanelStore.readRepositoryRoots(home)).toEqual([]);
    await expect(access(join(home, "diffpanel.sqlite3"))).rejects.toMatchObject({ code: "ENOENT" });
    (await DiffpanelStore.open(home)).close();
    expect(DiffpanelStore.readRepositoryRoots(home)).toEqual([]);
  });

  it("persists prepared and published runs", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-store-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    const receipt = await store.createPreparedRun(capturedReview());
    expect(store.listRuns()).toHaveLength(1);
    expect((await store.getRun(receipt.runId)).review).toBeNull();
    expect((await store.getRun(receipt.runId)).manifest.requirements).toEqual({ diagramAssessment: true });
    expect(await readFile(receipt.generationInputPath, "utf8")).toContain("## Required visual assessment");

    await store.publish(receipt.runId, generatedReview(receipt.runId));
    const stored = await store.getRun(receipt.runId);
    expect(stored.summary.status).toBe("ready");
    expect(stored.summary.archivedAt).toBeNull();
    expect(stored.summary.reviewTitle).toBe("Working tree");
    expect(stored.review?.chapters[0]?.itemRefs).toEqual(["item-1"]);

    const archived = await store.setArchived(receipt.runId, true);
    expect(archived.archivedAt).not.toBeNull();
    expect(store.listRuns()).toEqual([]);
    expect(store.listRuns(undefined, true)).toHaveLength(1);
    expect((await store.setArchived(receipt.runId, false)).archivedAt).toBeNull();
    expect(store.listRuns()).toHaveLength(1);
    store.close();
  });

  it("stores custom review titles from prep, publish, and rename", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-title-store-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    const receipt = await store.createPreparedRun(capturedReview(), { title: "  Account runtime  " });
    expect(receipt.title).toBe("Account runtime");
    expect(receipt.reviewTitle).toBe("Account runtime");
    expect(store.listRuns()[0]?.reviewTitle).toBe("Account runtime");

    await store.publish(receipt.runId, {
      ...generatedReview(receipt.runId),
      title: "AuthFn account runtime",
    });
    expect((await store.getRun(receipt.runId)).summary.reviewTitle).toBe("AuthFn account runtime");

    expect((await store.setReviewTitle(receipt.runId, "PR 569 account runtime")).reviewTitle).toBe("PR 569 account runtime");
    expect((await store.setReviewTitle(receipt.runId, null)).reviewTitle).toBe("Working tree");
    store.close();
  });

  it("does not report a setter update committed when another operation rolls back", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-setter-rollback-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    try {
      const receipt = await store.createPreparedRun(capturedReview());
      let entered!: () => void;
      let release!: () => void;
      const transactionEntered = new Promise<void>((resolvePromise) => { entered = resolvePromise; });
      const holdTransaction = new Promise<void>((resolvePromise) => { release = resolvePromise; });
      const maintenance = store as unknown as {
        withMaintenanceLock<T>(operation: () => Promise<T>): Promise<T>;
      };
      const failedOperation = maintenance.withMaintenanceLock(async () => {
        entered();
        await holdTransaction;
        throw new Error("simulated maintenance failure");
      });
      const failedAssertion = expect(failedOperation).rejects.toThrow(/simulated maintenance failure/);
      await transactionEntered;
      const setter = store.setArchived(receipt.runId, true);
      release();
      await failedAssertion;
      expect((await setter).archivedAt).not.toBeNull();
      expect(store.listRuns()).toEqual([]);
    } finally { store.close(); }
  });

  it("queues a second connection's setter behind in-process maintenance", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-setter-queue-"));
    temporaryDirectories.push(home);
    const first = await DiffpanelStore.open(home);
    const second = await DiffpanelStore.open(home, { recover: false });
    try {
      const receipt = await first.createPreparedRun(capturedReview());
      let entered!: () => void;
      let release!: () => void;
      const transactionEntered = new Promise<void>((resolvePromise) => { entered = resolvePromise; });
      const holdTransaction = new Promise<void>((resolvePromise) => { release = resolvePromise; });
      const maintenance = first as unknown as {
        withMaintenanceLock<T>(operation: () => Promise<T>): Promise<T>;
      };
      const pending = maintenance.withMaintenanceLock(async () => {
        entered();
        await holdTransaction;
      });
      await transactionEntered;
      (second as unknown as { database: Database.Database }).database.pragma("busy_timeout = 100");
      const setter = second.setReviewTitle(receipt.runId, "Queued title");
      release();
      await pending;
      expect((await setter).reviewTitle).toBe("Queued title");
      expect(first.listRuns()[0]?.reviewTitle).toBe("Queued title");
    } finally { first.close(); second.close(); }
  });

  it("queues a new store open behind in-process maintenance", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-open-queue-"));
    temporaryDirectories.push(home);
    const first = await DiffpanelStore.open(home);
    let second: DiffpanelStore | undefined;
    let release!: () => void;
    let entered!: () => void;
    const transactionEntered = new Promise<void>((resolvePromise) => { entered = resolvePromise; });
    const holdTransaction = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    const maintenance = first as unknown as {
      withMaintenanceLock<T>(operation: () => Promise<T>): Promise<T>;
    };
    const pending = maintenance.withMaintenanceLock(async () => {
      entered();
      await holdTransaction;
    });
    await transactionEntered;
    let openState: "pending" | "opened" | "failed" = "pending";
    const opening = DiffpanelStore.open(home, { recover: false }).then(
      (store) => { openState = "opened"; return { ok: true as const, store }; },
      (error: unknown) => { openState = "failed"; return { ok: false as const, error }; },
    );
    const releaseTimer = setTimeout(release, 1_000);
    try {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      expect(openState).toBe("pending");
      release();
      await pending;
      const result = await opening;
      if (!result.ok) throw result.error;
      second = result.store;
      const receipt = await second.createPreparedRun(capturedReview());
      expect(first.listRuns()[0]?.runId).toBe(receipt.runId);
    } finally {
      clearTimeout(releaseTimer);
      release();
      await pending;
      if (!second) {
        const result = await opening;
        if (result.ok) result.store.close();
      }
      second?.close();
      first.close();
    }
  });

  it("persists empty-file move evidence and its zero-byte content hashes", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-empty-move-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    try {
      const captured = capturedReview();
      const file = captured.files[0]!;
      file.oldPath = "old/example.ts";
      file.status = "renamed";
      file.beforeContent = file.afterContent = Buffer.alloc(0);
      file.additions = file.deletions = file.size = 0;
      file.items = [{ ...file.items[0]!, kind: "file", status: "renamed", oldPath: file.oldPath,
        oldStart: null, oldLines: null, newStart: null, newLines: null, patch: "rename from old/example.ts\nrename to src/example.ts" }];
      const receipt = await store.createPreparedRun(captured);
      const stored = await store.getRun(receipt.runId);
      expect(stored.manifest.files[0]!.beforeBlob).not.toBeNull();
      expect(stored.manifest.files[0]!.beforeBlob).toBe(stored.manifest.files[0]!.afterBlob);
      await store.publish(receipt.runId, generatedReview(receipt.runId));
      expect((await store.getRun(receipt.runId)).review?.chapters[0]!.itemRefs).toEqual(["item-1"]);
    } finally { store.close(); }
  });

  it("paginates runs with stable cursors", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-pages-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    try {
      for (let index = 0; index < 3; index += 1) await store.createPreparedRun(capturedReview(), { title: `Run ${index}` });
      const first = store.listRunsPage({ limit: 2 });
      const second = store.listRunsPage({ limit: 2, cursor: first.nextCursor! });
      expect(first.runs).toHaveLength(2);
      expect(first.nextCursor).not.toBeNull();
      expect(second.runs).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
      expect(new Set([...first.runs, ...second.runs].map((run) => run.runId)).size).toBe(3);
      expect(() => store.listRunsPage({ limit: 201 })).toThrow(/between 1 and 200/);
      expect(() => store.listRunsPage({ cursor: "not-a-cursor" })).toThrow(/Invalid run-list cursor/);
    } finally { store.close(); }
  });

  it("keeps the legacy list-all API exhaustive beyond one page", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-list-all-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    try {
      for (let index = 0; index < 205; index += 1) {
        await store.createPreparedRun({ ...capturedReview(), repositoryId: `repo-${index}` });
      }
      expect(store.listRuns(undefined, true)).toHaveLength(205);
    } finally { store.close(); }
  });

  it("authorizes blob reads through a referencing run", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-blob-auth-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    try {
      const first = await store.createPreparedRun(capturedReview());
      const second = await store.createPreparedRun({ ...capturedReview(), repositoryId: "repo-2" });
      const run = await store.getRun(first.runId);
      const hash = run.manifest.files[0]!.afterBlob!;
      expect((await store.getRunBlob(first.runId, hash)).toString("utf8")).toBe("after\n");
      await expect(store.getRunBlob("missing-run", hash)).rejects.toThrow(/not referenced/);
      expect((await store.getFileContent(second.runId, "file-1", "before"))?.toString("utf8")).toBe("before\n");
    } finally { store.close(); }
  });

  it("backfills version-4 blob references during migration without full recovery", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-v4-blob-migration-"));
    temporaryDirectories.push(home);
    const initial = await DiffpanelStore.open(home);
    const receipt = await initial.createPreparedRun(capturedReview());
    const stored = await initial.getRun(receipt.runId);
    const hash = stored.manifest.files[0]!.afterBlob!;
    const databasePath = initial.databasePath;
    initial.close();

    const legacy = new Database(databasePath);
    legacy.exec("DROP TABLE run_blobs; UPDATE schema_version SET version = 4;");
    legacy.close();

    const [first, second] = await Promise.all([
      DiffpanelStore.open(home, { recover: false }),
      DiffpanelStore.open(home, { recover: false }),
    ]);
    try {
      expect(first.lastRecoveryReport).toBeNull();
      expect(second.lastRecoveryReport).toBeNull();
      expect((await first.getRunBlob(receipt.runId, hash)).toString("utf8")).toBe("after\n");
      expect((await second.getRunBlob(receipt.runId, hash)).toString("utf8")).toBe("after\n");
    } finally {
      first.close();
      second.close();
    }
  });

  it("keeps shared blobs referenced by retained runs during retention", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-retention-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    try {
      const advanceClock = useRunClock();
      const receipts: Array<{ runId: string }> = [];
      for (let index = 0; index < 3; index += 1) {
        advanceClock();
        const receipt = await store.createPreparedRun(capturedReview(), { title: `Run ${index}` });
        await store.setArchived(receipt.runId, true);
        receipts.push(receipt);
      }
      expectCreatedInOrder(store, receipts.map((receipt) => receipt.runId));
      const retainedHash = (await store.getRun(receipts[2]!.runId)).manifest.files[0]!.afterBlob!;
      const result = await store.applyRetention({ keepLatest: 1, olderThan: new Date(Date.now() + 60_000) });
      expect(result.deletedRunIds).toHaveLength(2);
      expect(store.listRuns(undefined, true).map((run) => run.runId)).toEqual([receipts[2]!.runId]);
      expect((await store.getRunBlob(store.listRuns(undefined, true)[0]!.runId, retainedHash)).toString()).toBe("after\n");
      expect(result.deletedBlobCount).toBe(0);
    } finally { store.close(); }
  });

  it("recovers a validated review written before its database update", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-recovery-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    const receipt = await store.createPreparedRun(capturedReview());
    await writeFile(join(home, "runs", receipt.runId, "review.json"), `${JSON.stringify(generatedReview(receipt.runId))}\n`);
    store.close();

    const recovered = await DiffpanelStore.open(home);
    try {
      expect(recovered.lastRecoveryReport?.recoveredRunIds).toContain(receipt.runId);
      expect((await recovered.getRun(receipt.runId)).summary.status).toBe("ready");
    } finally { recovered.close(); }
  });

  it("marks runs failed when immutable content is missing on restart", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-missing-blob-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    const receipt = await store.createPreparedRun(capturedReview());
    const hash = (await store.getRun(receipt.runId)).manifest.files[0]!.afterBlob!;
    store.close();
    await unlink(join(home, "blobs", hash.slice(0, 2), hash.slice(2)));

    const recovered = await DiffpanelStore.open(home);
    try {
      expect(recovered.lastRecoveryReport?.failedRunIds).toContain(receipt.runId);
      expect((await recovered.getRun(receipt.runId)).summary.status).toBe("failed");
    } finally { recovered.close(); }
  });

  it("marks runs failed when immutable content is corrupt on restart", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-corrupt-blob-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    const receipt = await store.createPreparedRun(capturedReview());
    const hash = (await store.getRun(receipt.runId)).manifest.files[0]!.afterBlob!;
    store.close();
    await writeFile(join(home, "blobs", hash.slice(0, 2), hash.slice(2)), "tampered\n");

    const recovered = await DiffpanelStore.open(home);
    try {
      expect(recovered.lastRecoveryReport?.failedRunIds).toContain(receipt.runId);
      expect((await recovered.getRun(receipt.runId)).summary.status).toBe("failed");
    } finally { recovered.close(); }
  });

  it("serializes maintenance across store instances", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-concurrent-store-"));
    temporaryDirectories.push(home);
    const first = await DiffpanelStore.open(home);
    const second = await DiffpanelStore.open(home);
    try {
      const receipts = await Promise.all(Array.from({ length: 12 }, (_, index) =>
        (index % 2 === 0 ? first : second).createPreparedRun({ ...capturedReview(), repositoryId: `repo-${index}` })));
      await Promise.all([first.garbageCollectBlobs(), second.recover()]);
      expect(first.listRuns(undefined, true)).toHaveLength(12);
      await Promise.all(receipts.map(async ({ runId }) => {
        expect((await first.getFileContent(runId, "file-1", "after"))?.toString()).toBe("after\n");
      }));
    } finally { first.close(); second.close(); }
  });

  it("preflights retained manifests before deleting expired runs", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-retention-preflight-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    try {
      const advanceClock = useRunClock();
      advanceClock();
      const older = await store.createPreparedRun(capturedReview(), { title: "Older" });
      await store.setArchived(older.runId, true);
      advanceClock();
      const retained = await store.createPreparedRun(capturedReview(), { title: "Retained" });
      await store.setArchived(retained.runId, true);
      expectCreatedInOrder(store, [older.runId, retained.runId]);
      await writeFile(retained.manifestPath, "not json\n");
      await expect(store.applyRetention({ keepLatest: 1, olderThan: new Date(Date.now() + 60_000) })).rejects.toThrow(/retained run/);
      expect(store.listRuns(undefined, true).map((run) => run.runId)).toEqual(expect.arrayContaining([older.runId, retained.runId]));
      await access(older.manifestPath);
    } finally { store.close(); }
  });

  it("does not restore rows after filesystem deletion when an unrelated retained manifest is corrupt", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-retention-global-preflight-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    try {
      const advanceClock = useRunClock();
      const scoped = { ...capturedReview(), repositoryId: "repo-scoped", repositoryRoot: "/tmp/scoped" };
      advanceClock();
      const older = await store.createPreparedRun(scoped, { title: "Scoped older" });
      await store.setArchived(older.runId, true);
      advanceClock();
      const newest = await store.createPreparedRun(scoped, { title: "Scoped newest" });
      await store.setArchived(newest.runId, true);
      expectCreatedInOrder(store, [older.runId, newest.runId]);
      advanceClock();
      const unrelated = await store.createPreparedRun({
        ...capturedReview(),
        repositoryId: "repo-unrelated",
        repositoryRoot: "/tmp/unrelated",
      });
      await writeFile(unrelated.manifestPath, "not json\n");

      await expect(store.applyRetention({
        repositoryRoot: scoped.repositoryRoot,
        keepLatest: 1,
        olderThan: new Date(Date.now() + 60_000),
      })).rejects.toThrow(/retained run|collect blobs/);

      expect(store.listRuns(undefined, true).map((run) => run.runId)).toContain(older.runId);
      await access(older.manifestPath);
    } finally { store.close(); }
  });

  it("defers ready-run verification until explicitly requested", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-corrupt-review-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    const receipt = await store.createPreparedRun(capturedReview());
    await store.publish(receipt.runId, generatedReview(receipt.runId));
    const incomplete = await store.createPreparedRun(capturedReview());
    await writeFile(join(home, "runs", incomplete.runId, "review.json"), `${JSON.stringify(generatedReview(incomplete.runId))}\n`);
    store.close();
    await writeFile(join(home, "runs", receipt.runId, "review.json"), "{}\n");

    const recovered = await DiffpanelStore.open(home);
    try {
      expect(recovered.lastRecoveryReport?.failedRunIds).not.toContain(receipt.runId);
      expect(recovered.lastRecoveryReport?.recoveredRunIds).toContain(incomplete.runId);
      expect(recovered.listRuns().find((run) => run.runId === receipt.runId)?.status).toBe("ready");
      expect((await recovered.getRun(incomplete.runId)).summary.status).toBe("ready");
      await expect(recovered.getRun(receipt.runId)).rejects.toThrow();
      const report = await recovered.recoverRun(receipt.runId);
      expect(report.failedRunIds).toContain(receipt.runId);
      expect((await recovered.getRun(receipt.runId)).summary.status).toBe("failed");
    } finally { recovered.close(); }
  });

  it("refuses to publish a failed run whose immutable blob is corrupt", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-publish-integrity-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    try {
      const receipt = await store.createPreparedRun(capturedReview());
      const hash = (await store.getRun(receipt.runId)).manifest.files[0]!.afterBlob!;
      await writeFile(join(home, "blobs", hash.slice(0, 2), hash.slice(2)), "tampered\n");
      expect((await store.recoverRun(receipt.runId)).failedRunIds).toContain(receipt.runId);
      await expect(store.publish(receipt.runId, generatedReview(receipt.runId))).rejects.toThrow(/integrity/);
      expect(store.listRuns(undefined, true).find((run) => run.runId === receipt.runId)?.status).toBe("failed");
    } finally { store.close(); }
  });

  it("rejects an empty targeted recovery without recovering other runs", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-empty-recovery-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home, { recover: false });
    try {
      const receipt = await store.createPreparedRun(capturedReview());
      await expect(store.recoverRun("")).rejects.toThrow(/Unknown Diffpanel run/);
      expect(store.listRuns(undefined, true).find((run) => run.runId === receipt.runId)?.status).toBe("prepared");
    } finally { store.close(); }
  });

  it("leaves ready blobs and unrelated garbage for targeted or explicit verification", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-ready-integrity-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    const receipt = await store.createPreparedRun(capturedReview());
    await store.publish(receipt.runId, generatedReview(receipt.runId));
    const hash = (await store.getRun(receipt.runId)).manifest.files[0]!.afterBlob!;
    const blob = join(home, "blobs", hash.slice(0, 2), hash.slice(2));
    const orphanHash = "a".repeat(64);
    const orphan = join(home, "blobs", orphanHash.slice(0, 2), orphanHash.slice(2));
    await mkdir(join(home, "blobs", orphanHash.slice(0, 2)), { recursive: true });
    await writeFile(orphan, "orphan\n");
    store.close();
    await writeFile(blob, "tampered\n");

    const reopened = await DiffpanelStore.open(home);
    try {
      expect(reopened.listRuns()[0]?.status).toBe("ready");
      expect(reopened.lastRecoveryReport?.failedRunIds).toEqual([]);
      await access(orphan);
      await expect(reopened.getRunBlob(receipt.runId, hash)).rejects.toThrow(/integrity/);
      expect((await reopened.recoverRun(receipt.runId)).failedRunIds).toEqual([]);
      expect(reopened.listRuns()[0]?.status).toBe("ready");
      const report = await reopened.recover();
      expect(report.failedRunIds).toContain(receipt.runId);
      expect(report.deletedBlobCount).toBe(0);
      await access(orphan);
      expect((await reopened.getRun(receipt.runId)).summary.status).toBe("failed");
    } finally { reopened.close(); }
  });

  it("collects unrelated blobs only during explicit maintenance", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-explicit-gc-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    store.close();
    const orphanHash = "b".repeat(64);
    const orphan = join(home, "blobs", orphanHash.slice(0, 2), orphanHash.slice(2));
    await mkdir(join(home, "blobs", orphanHash.slice(0, 2)), { recursive: true });
    await writeFile(orphan, "orphan\n");

    const reopened = await DiffpanelStore.open(home);
    try {
      await access(orphan);
      expect(reopened.lastRecoveryReport?.deletedBlobCount).toBe(0);
      expect(await reopened.garbageCollectBlobs()).toBe(1);
      await expect(access(orphan)).rejects.toThrow();
    } finally { reopened.close(); }
  });

  it("removes orphan run directories and interrupted temporary writes on restart", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-orphan-recovery-"));
    temporaryDirectories.push(home);
    const initial = await DiffpanelStore.open(home);
    initial.close();
    await mkdir(join(home, "runs", "orphan-run"), { recursive: true });
    await writeFile(join(home, "runs", "orphan-run", "manifest.json.tmp"), "partial");
    const recovered = await DiffpanelStore.open(home);
    try {
      expect(recovered.lastRecoveryReport?.removedOrphanRunIds).toContain("orphan-run");
      await expect(access(join(home, "runs", "orphan-run"))).rejects.toThrow();
    } finally { recovered.close(); }
  });

  it("allows read-only clients to open without running filesystem recovery", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-read-only-open-"));
    temporaryDirectories.push(home);
    const initial = await DiffpanelStore.open(home);
    initial.close();
    const orphan = join(home, "runs", "active-external-writer");
    await mkdir(orphan, { recursive: true });

    const reader = await DiffpanelStore.open(home, { recover: false });
    try {
      expect(reader.lastRecoveryReport).toBeNull();
      await access(orphan);
    } finally { reader.close(); }

    const maintainer = await DiffpanelStore.open(home);
    try {
      expect(maintainer.lastRecoveryReport?.removedOrphanRunIds).toContain("active-external-writer");
      await expect(access(orphan)).rejects.toThrow();
    } finally { maintainer.close(); }
  });

  it("refuses chapter visuals with missing refs and publishes once they are stored", async () => {
    const home = await mkdtemp(join(tmpdir(), "diffpanel-chapter-assets-"));
    temporaryDirectories.push(home);
    const store = await DiffpanelStore.open(home);
    try {
      const receipt = await store.createPreparedRun(capturedReview());
      const missingBefore = `sha256:${"c".repeat(64)}`;
      const missingAfter = `sha256:${"d".repeat(64)}`;
      const withVisuals = (before: string | null, after: string | null) => ({
        ...generatedReview(receipt.runId),
        chapters: [{
          ...generatedReview(receipt.runId).chapters[0]!,
          visuals: [{
            type: "screenshots" as const,
            id: "chapter-ui",
            title: "Chapter screenshots",
            for: { items: ["item-1"] },
            shots: [{ id: "main", label: "Main", viewport: { width: 800, height: 600 }, before, after }],
          }],
        }],
      });

      const err = await store.publish(receipt.runId, withVisuals(missingBefore, missingAfter)).catch((error: unknown) => error);
      expect(err).toBeInstanceOf(MissingAssetError);
      expect(err).toMatchObject({
        code: "asset_missing",
        paths: ["$.chapters[0].visuals[0].shots[0].before", "$.chapters[0].visuals[0].shots[0].after"],
      });
      expect(store.listRuns(undefined, true).find((run) => run.runId === receipt.runId)?.status).toBe("prepared");

      const assets = await AssetStore.open(home);
      let beforeRef: string;
      let afterRef: string;
      try {
        beforeRef = (await assets.addBytes(TINY_PNGS[0]!)).asset.ref;
        afterRef = (await assets.addBytes(TINY_PNGS[1]!)).asset.ref;
      } finally {
        assets.close();
      }

      const published = await store.publish(receipt.runId, withVisuals(beforeRef, afterRef));
      expect(published.chapters[0]?.visuals?.[0]?.shots[0]).toMatchObject({ before: beforeRef, after: afterRef });
    } finally { store.close(); }
  });
});
