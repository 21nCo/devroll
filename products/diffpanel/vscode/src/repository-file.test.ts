import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ReviewFile } from "diffpanel";
import { repositoryFilePath, resolveWorkingFile, workingFileCandidates } from "./repository-file.js";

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
