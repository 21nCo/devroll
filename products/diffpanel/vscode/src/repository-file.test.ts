import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ReviewFile } from "diffpanel";
import { repositoryFilePath, resolveWorkingFile, workingFileCandidates } from "./repository-file.js";

const lookup = vi.hoisted(() => ({ after: undefined as ((path: string) => void) | undefined }));

vi.mock("../../storage/src/assets/contained.js", async (original) => {
  const real = await original<typeof import("../../storage/src/assets/contained.js")>();
  return {
    ...real,
    canonicalPath: async (path: string) => {
      const location = await real.canonicalPath(path);
      lookup.after?.(path);
      return location;
    },
  };
});

describe("repository file paths", () => {
  it("resolves current and renamed paths inside the review repository", () => {
    expect(workingFileCandidates("/tmp/repository", reviewFile())).toEqual([
      "/tmp/repository/src/current.ts",
      "/tmp/repository/src/previous.ts",
    ]);
  });

  it("rejects paths that escape the review repository", () => {
    expect(() => repositoryFilePath("/tmp/repository", "../secret.ts")).toThrow("escapes its repository");
  });

  it("finds the previous path of a renamed file, and nothing when neither path exists", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "diffpanel-repository-file-")));
    try {
      expect(await resolveWorkingFile(root, reviewFile())).toBeNull();
      expect(await resolveWorkingFile(join(root, "missing"), reviewFile())).toBeNull();
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src/previous.ts"), "fake previous\n");
      expect(await resolveWorkingFile(root, reviewFile())).toBe(join(root, "src", "previous.ts"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a location outside the repository that leads into it only while it is checked", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "diffpanel-repository-file-")));
    const repository = join(root, "repository");
    try {
      for (const folder of [join(root, "outside"), join(repository, "inside")]) {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "current.ts"), "fake current\n");
      }
      symlinkSync(join(root, "outside"), join(repository, "src"), "junction");
      lookup.after = (path) => {
        if (path !== join(repository, "src", "current.ts")) return;
        renameSync(join(root, "outside"), join(root, "moved"));
        symlinkSync(join(repository, "inside"), join(root, "outside"), "junction");
      };
      await expect(resolveWorkingFile(repository, reviewFile())).rejects.toThrow("linked out of the reviewed repository");
    } finally {
      lookup.after = undefined;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function reviewFile(): ReviewFile {
  return {
    id: "file-1",
    filePath: "src/current.ts",
    oldPath: "src/previous.ts",
    status: "renamed",
    beforeBlob: "before",
    afterBlob: "after",
    additions: 1,
    deletions: 1,
    language: "typescript",
    size: 10,
    items: [],
  };
}
