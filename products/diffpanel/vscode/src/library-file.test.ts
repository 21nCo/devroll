import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readLibraryFile } from "./library-file.js";

/** Run once each: just before a file is opened, and just after the next look at a path. */
const during = vi.hoisted(() => ({ open: undefined as (() => void) | undefined, look: undefined as (() => void) | undefined }));

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const change = during.open;
      during.open = undefined;
      change?.();
      return actual.openSync(...args);
    },
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      const found = actual.lstatSync(...args);
      if (!during.open) {
        const change = during.look;
        during.look = undefined;
        change?.();
      }
      return found;
    },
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
});

afterEach(() => {
  during.open = during.look = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

it("reads the image that has the hash in its name", () => {
  expect(readLibraryFile(path).equals(image)).toBe(true);
});

it("refuses other bytes under an image's name", () => {
  fs.writeFileSync(path, "fake image from elsewhere");
  expect(() => readLibraryFile(path)).toThrow("no longer the image file");
});

it("refuses a file from another folder that was in the way only while the image was opened", () => {
  const folder = dirname(path);
  const outside = join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, `${hex}.png`), "fake secret outside the library");
  let swapped = false;
  during.open = () => {
    fs.renameSync(folder, `${folder}-aside`);
    fs.symlinkSync(outside, folder, "junction");
    swapped = true;
  };
  during.look = () => {
    fs.unlinkSync(folder);
    fs.renameSync(`${folder}-aside`, folder);
  };
  expect(() => readLibraryFile(path)).toThrow("no longer the image file");
  expect(swapped).toBe(true);
});
