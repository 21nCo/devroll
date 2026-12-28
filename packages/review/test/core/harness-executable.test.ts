import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hostLaunch, resolveTrustedExecutable, reviewHarnessExecutable, reviewSearchPath } from "../../src/core/executable.js";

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
  expect(await find(path.dirname(installed), links)).toBe(installed);
  expect(await find(path.join(directory, "missing"))).toBe("agent");
  await expect(find(links, path.dirname(installed))).rejects.toThrow(refused);
});

it.skipIf(process.platform === "win32")("checks and starts the program the system finds in a PATH folder with .. after a link", async () => {
  startIn(directory);
  // The system follows `hop` first, so this folder is `far/bin`. Shortened as text it would be `bin`, which holds `installed`.
  await mkdir(path.join(directory, "far", "deep"), { recursive: true });
  await mkdir(path.join(directory, "far", "bin"));
  await symlink(path.join(directory, "far", "deep"), path.join(directory, "hop"));
  const searchPath = `${directory}/hop/../bin`;
  await symlink(inside, path.join(directory, "far", "bin", "agent"));
  await expect(reviewHarnessExecutable("agent", { repositoryRoot: repository }, searchPath)).rejects.toThrow(refused);
  await expect(hostLaunch("agent", { PATH: searchPath }, repository)).rejects.toThrow(refused);
  await rm(path.join(directory, "far", "bin", "agent"));
  await writeFile(path.join(directory, "far", "bin", "agent"), "#!/bin/sh\necho far\n", { mode: 0o755 });
  const { command, env } = await hostLaunch("agent", { PATH: searchPath }, repository);
  expect(command).toBe(`${searchPath}/agent`);
  expect(execFileSync(command, { env, encoding: "utf8" })).toBe("far\n");
});

it("recognizes the repository when a link spells its folder in another letter case", async (context) => {
  startIn(directory);
  const cased = path.join(directory, "REPOSITORY");
  if (process.platform === "win32" || await access(cased).then(() => false, () => true)) return context.skip("The disk tells letter case apart.");
  await symlink(installed, path.join(repository, "tools", "chained"));
  const link = path.join(directory, "chained");
  await symlink(path.join(cased, "tools", "chained"), link);
  await expect(reviewHarnessExecutable(link, { repositoryRoot: repository })).rejects.toThrow(refused);
});

describe.skipIf(process.platform === "win32")("a link that leads through the repository and out of it again", () => {
  let chained: string;
  let folder: string;
  beforeEach(async () => {
    startIn(directory);
    await symlink(installed, path.join(repository, "tools", "chained"));
    await symlink(path.dirname(installed), path.join(repository, "tools", "out"));
    const links = path.join(directory, "links");
    await mkdir(links);
    chained = path.join(links, "chained");
    folder = path.join(links, "bin");
    await symlink(path.join(repository, "tools", "chained"), chained);
    await symlink(path.join(repository, "tools", "out"), folder);
  });

  it("supplies no harness program, by path or by name", async () => {
    await expect(reviewHarnessExecutable(chained, { repositoryRoot: repository })).rejects.toThrow(refused);
    await expect(reviewHarnessExecutable("chained", { repositoryRoot: repository }, path.dirname(chained))).rejects.toThrow(refused);
    await expect(hostLaunch("chained", { PATH: path.dirname(chained) }, repository)).rejects.toThrow(refused);
  });

  it("supplies no PATH folder", async () => {
    expect(await reviewSearchPath([folder, path.dirname(installed)].join(path.delimiter), { repositoryRoot: repository })).toBe(path.dirname(installed));
  });

  it("supplies no trusted tool", async () => {
    // The rule about folders that others can write to must not decide here, and it does not apply on Windows.
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const tool = path.join(path.dirname(installed), "tool.exe");
    await writeFile(tool, "");
    await symlink(tool, path.join(repository, "tools", "tool.exe"));
    await symlink(path.join(repository, "tools", "tool.exe"), path.join(path.dirname(chained), "tool.exe"));
    startIn(path.join(directory, "elsewhere"));
    await mkdir(path.join(directory, "elsewhere"));
    expect(await resolveTrustedExecutable("tool", path.dirname(installed))).toBe(tool);
    await expect(resolveTrustedExecutable("tool", path.dirname(chained))).rejects.toThrow("No trusted executable found");
  });
});
