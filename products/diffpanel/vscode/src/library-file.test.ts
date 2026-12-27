import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { provesOpenFile, readLibraryFile } from "./library-file.js";

/** `open` runs once, just before a file is opened. The counts are of files opened and of reads from them. */
const during = vi.hoisted(() => ({
  open: undefined as (() => void) | undefined,
  descriptorPath: undefined as Buffer | undefined,
  opens: 0,
  reads: 0,
}));

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const change = during.open;
      during.open = undefined;
      change?.();
      during.opens += 1;
      return actual.openSync(...args);
    },
    readSync: ((...args: Parameters<typeof actual.readSync>) => {
      during.reads += 1;
      return actual.readSync(...args);
    }) as typeof actual.readSync,
    readlinkSync: ((filename: fs.PathLike, options?: { encoding: "buffer" }) => {
      if (options) return during.descriptorPath ?? actual.readlinkSync(filename, options);
      return during.descriptorPath?.toString("utf8") ?? actual.readlinkSync(filename);
    }) as typeof actual.readlinkSync,
  };
});

const image = Buffer.from("fake image in the library");
const hex = createHash("sha256").update(image).digest("hex");
let root: string;
let path: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "diffpanel-library-file-")));
  path = join(root, "sha256", hex.slice(0, 2), `${hex}.png`);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, image);
  Object.assign(during, { open: undefined, descriptorPath: undefined, opens: 0, reads: 0 });
});

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});

const provesPath = provesOpenFile();

it.runIf(provesPath)("reads the image that has the hash in its name", () => {
  expect(readLibraryFile(path).equals(image)).toBe(true);
});

it.runIf(provesPath)("refuses other bytes under an image's name", () => {
  fs.writeFileSync(path, "fake image from elsewhere");
  expect(() => readLibraryFile(path)).toThrow("no longer the image file");
});

it.runIf(provesPath)("reads nothing from a file in another folder that a link led to while it was opened", () => {
  const folder = dirname(path);
  const outside = join(root, "outside");
  fs.mkdirSync(outside);
  // The same bytes, so only where the file is can refuse it.
  fs.writeFileSync(join(outside, `${hex}.png`), image);
  let swapped = false;
  during.open = () => {
    fs.renameSync(folder, `${folder}-aside`);
    fs.symlinkSync(outside, folder);
    swapped = true;
  };
  expect(() => readLibraryFile(path)).toThrow();
  expect(swapped).toBe(true);
  expect(during.reads).toBe(0);
});

it.runIf(provesPath)("neither waits for nor reads a pipe that took the image's place while it was opened", () => {
  during.open = () => {
    fs.rmSync(path);
    execFileSync("mkfifo", [path]);
  };
  // Nothing ever writes to the pipe, so an open that waits for a writer would not come back.
  expect(() => readLibraryFile(path)).toThrow("no longer the image file");
  expect(during.opens).toBe(1);
  expect(during.reads).toBe(0);
});

it("opens nothing on a system that cannot say which file is open", () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  expect(() => readLibraryFile(path)).toThrow("cannot tell whether");
  expect(during.opens).toBe(0);
});

it.runIf(process.platform === "linux")("rejects a non-UTF-8 descriptor pathname before any read", () => {
  const filename = `${hex}.png`;
  const expected = join(root, "library-\uFFFD", filename);
  fs.mkdirSync(dirname(expected));
  fs.writeFileSync(expected, image);
  // Supply raw filesystem metadata at the descriptor check without redirecting the open.
  during.descriptorPath = Buffer.concat([
    Buffer.from(join(root, "library-")),
    Buffer.from([0xff]),
    Buffer.from(`/${filename}`),
  ]);

  expect(() => readLibraryFile(expected)).toThrow("no longer the image file");
  expect(during.opens).toBe(1);
  expect(during.reads).toBe(0);
});
