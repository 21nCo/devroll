import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { reviewHarnessExecutable, reviewSearchPath } from "../../src/core/executable.js";

const refused = /inside the repository under review/;
let directory: string;
let repository: string;
let inside: string;
let installed: string;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(tmpdir(), "reviewfn-executable-")));
  repository = path.join(directory, "repository");
  inside = path.join(repository, "tools", "agent");
  installed = path.join(directory, "bin", "agent");
  for (const file of [inside, installed]) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "", { mode: 0o755 });
  }
  await mkdir(path.join(repository, ".git"));
  await mkdir(path.join(repository, "packages"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});
const startIn = (folder: string) => { vi.spyOn(process, "cwd").mockReturnValue(folder); };

describe("the harness program of a review started outside the repository", () => {
  it.each(["", "packages"])("refuses a program inside the repository given as root %j", async (folder) => {
    startIn(directory);
    await expect(reviewHarnessExecutable(inside, { repositoryRoot: path.join(repository, folder) })).rejects.toThrow(refused);
  });

  it("accepts an installed program below the plain folder the review was started in", async () => {
    startIn(directory);
    expect(await reviewHarnessExecutable(installed, { repositoryRoot: repository })).toBe(installed);
  });

  it("accepts an installed program when the review was started in the file system root", async () => {
    startIn(path.parse(directory).root);
    expect(await reviewHarnessExecutable(installed, { repositoryRoot: repository })).toBe(installed);
  });
});

it("refuses a program inside the checkout that holds the working directory", async () => {
  startIn(path.join(repository, "packages"));
  await expect(reviewHarnessExecutable(inside, {})).rejects.toThrow(refused);
  expect(await reviewHarnessExecutable(installed, {})).toBe(installed);
});

it("refuses a program inside a review workspace without Git metadata", async () => {
  startIn(directory);
  await expect(reviewHarnessExecutable(installed, { workspace: path.dirname(installed) })).rejects.toThrow(refused);
});

it("leaves relative folders and those of the repository out of PATH", async () => {
  startIn(directory);
  const links = path.join(directory, "links");
  await symlink(path.dirname(inside), links, "junction");
  const host = [path.dirname(installed), path.join(directory, "missing")];
  const searchPath = [path.dirname(inside), "", ".", "tools", links, ...host].join(path.delimiter);
  expect(await reviewSearchPath(searchPath, { repositoryRoot: path.join(repository, "packages") })).toBe(host.join(path.delimiter));
  expect(await reviewSearchPath(path.dirname(inside), { workspace: repository })).toBeUndefined();
  expect(await reviewSearchPath(undefined, { repositoryRoot: repository })).toBeUndefined();
});

it.skipIf(process.platform === "win32")("checks the program a bare name finds", async () => {
  startIn(directory);
  const links = path.join(directory, "links");
  await mkdir(links);
  await symlink(inside, path.join(links, "agent"));
  const find = async (...directories: string[]) => await reviewHarnessExecutable("agent", { repositoryRoot: repository }, directories.join(path.delimiter));
  expect(await find(path.dirname(installed), links)).toBe("agent");
  expect(await find(path.join(directory, "missing"))).toBe("agent");
  await expect(find(links, path.dirname(installed))).rejects.toThrow(refused);
});
