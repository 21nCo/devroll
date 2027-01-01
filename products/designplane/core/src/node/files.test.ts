import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteFrame, promoteFrame, sha256Hex, writeFrame } from "./files.js";

/** Runs once after the next atomic write, as an editor's save that lands in the middle of an operation would. */
let afterNextWrite: (() => Promise<void>) | null = null;

vi.mock("./paths.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./paths.js")>();
  return {
    ...original,
    writeFileAtomic: async (...args: Parameters<typeof original.writeFileAtomic>) => {
      await original.writeFileAtomic(...args);
      const then = afterNextWrite;
      afterNextWrite = null;
      await then?.();
    },
  };
});

let root: string;

async function put(relativePath: string, content = ""): Promise<void> {
  const path = join(root, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

const read = (relativePath: string) => readFile(join(root, relativePath), "utf8");
const missing = (relativePath: string) => expect(read(relativePath)).rejects.toMatchObject({ code: "ENOENT" });

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "designplane-files-")));
});

afterEach(async () => {
  afterNextWrite = null;
  await rm(root, { recursive: true, force: true });
});

describe("two changes to one frame at the same moment", () => {
  it("lets one of two writes with the same expectedSha256 through", async () => {
    const first = await writeFrame(root, undefined, { id: "landing/hero", source: "one" });
    const results = await Promise.allSettled(["two", "three"].map((source) => writeFrame(root, undefined, { id: "landing/hero", source, expectedSha256: first.sha256 })));
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find(({ status }) => status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
    // The write that was let through is the one on disk.
    expect(await read("src/design/landing/hero.frame.svelte")).toBe(results[0]?.status === "fulfilled" ? "two" : "three");
  });

  it("creates a frame once when two writes both expect it to be absent", async () => {
    const results = await Promise.allSettled(["one", "two"].map((source) => writeFrame(root, undefined, { id: "landing/hero", source, expectedSha256: "absent" })));
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find(({ status }) => status === "rejected")).toMatchObject({ reason: { code: "exists" } });
  });

  it("does not replace a file made by someone else since the frame was found absent", async () => {
    // The file appears between the look for the frame and the write, as from another process.
    await put("src/design/landing/other.frame.svelte", "other");
    afterNextWrite = () => put("src/design/landing/hero.frame.svelte", "theirs");
    await writeFrame(root, undefined, { id: "landing/other", source: "changed" });
    await expect(writeFrame(root, undefined, { id: "landing/hero", source: "mine", expectedSha256: "absent" })).rejects.toMatchObject({ code: "exists" });
    expect(await read("src/design/landing/hero.frame.svelte")).toBe("theirs");
  });

  it("does not lose a write that runs while the frame is promoted", async () => {
    const first = await writeFrame(root, undefined, { id: "landing/hero", source: "one" });
    const [promoted, written] = await Promise.allSettled([
      promoteFrame(root, undefined, { id: "landing/hero", to: "src/routes/Hero.svelte" }),
      writeFrame(root, undefined, { id: "landing/hero", source: "two", expectedSha256: first.sha256 }),
    ]);
    expect(promoted.status).toBe("fulfilled");
    // The frame was gone when the write's turn came, so it was refused rather than removed with the frame.
    expect(written).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
    expect(await read("src/routes/Hero.svelte")).toBe("one");
    await missing("src/design/landing/hero.frame.svelte");
  });

  it("keeps a frame that was saved while it was being promoted", async () => {
    await writeFrame(root, undefined, { id: "landing/hero", source: "one" });
    afterNextWrite = () => put("src/design/landing/hero.frame.svelte", "saved meanwhile");
    await expect(promoteFrame(root, undefined, { id: "landing/hero", to: "src/routes/Hero.svelte" })).rejects.toMatchObject({ code: "conflict" });
    expect(await read("src/design/landing/hero.frame.svelte")).toBe("saved meanwhile");
    // The copy this promote made is taken back, so promoting again starts clean.
    await missing("src/routes/Hero.svelte");
    expect((await promoteFrame(root, undefined, { id: "landing/hero", to: "src/routes/Hero.svelte" })).overwritten).toBe(false);
    expect(await read("src/routes/Hero.svelte")).toBe("saved meanwhile");
  });

  it("says so when the frame changed while it replaced an existing file", async () => {
    await put("src/routes/Hero.svelte", "existing");
    await writeFrame(root, undefined, { id: "landing/hero", source: "one" });
    afterNextWrite = () => put("src/design/landing/hero.frame.svelte", "saved meanwhile");
    await expect(promoteFrame(root, undefined, { id: "landing/hero", to: "src/routes/Hero.svelte", overwrite: true }))
      .rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("src/routes/Hero.svelte") });
    expect(await read("src/design/landing/hero.frame.svelte")).toBe("saved meanwhile");
  });
});

describe("a frame id that two files provide", () => {
  const TSX = "src/design/landing/hero.frame.tsx";
  const JSX = "src/design/landing/hero.frame.jsx";

  beforeEach(async () => {
    await put(TSX, "export default () => 'tsx';");
    await put(JSX, "export default () => 'jsx';");
  });

  const untouched = async () => {
    expect(await read(TSX)).toBe("export default () => 'tsx';");
    expect(await read(JSX)).toBe("export default () => 'jsx';");
  };

  it("is not written, with or without a sha256 of one of the files", async () => {
    const refusal = { code: "conflict", message: expect.stringMatching(/hero\.frame\.tsx.*hero\.frame\.jsx/) };
    await expect(writeFrame(root, undefined, { id: "landing/hero", source: "export default () => null;" })).rejects.toMatchObject(refusal);
    await expect(writeFrame(root, undefined, { id: "landing/hero", source: "export default () => null;", expectedSha256: sha256Hex("export default () => 'tsx';") })).rejects.toMatchObject(refusal);
    await untouched();
  });

  it("is not deleted or promoted", async () => {
    await expect(deleteFrame(root, undefined, "landing/hero")).rejects.toMatchObject({ code: "conflict" });
    await expect(promoteFrame(root, undefined, { id: "landing/hero", to: "src/routes/Hero.tsx" })).rejects.toMatchObject({ code: "conflict" });
    await untouched();
    await missing("src/routes/Hero.tsx");
  });

  it("can be changed again once one of the files is gone", async () => {
    await rm(join(root, JSX));
    expect((await writeFrame(root, undefined, { id: "landing/hero", source: "export default () => null;" })).created).toBe(false);
    expect((await deleteFrame(root, undefined, "landing/hero")).id).toBe("landing/hero");
  });
});
