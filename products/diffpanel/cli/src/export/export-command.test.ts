import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExportError, rendererFrom, writeExport } from "./export.js";
import { runExport } from "./export-command.js";
import { clock, decisionId, mondayBundle, otherReport, renderer, reportId } from "./fixture.js";

const FIRST = "2026-12-20T09:21:00.000Z";
const SECOND = "2026-12-20T10:30:00.000Z";

let home: string;
let reviewId: string;
let decision: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-export-command-"));
  const request = await mondayBundle();
  reviewId = request.reviewId;
  decision = decisionId(request);
  const store = await ReviewStore.open(home);
  try {
    await store.publish(request);
  } finally {
    await store.close();
  }
});

afterEach(() => rm(home, { recursive: true, force: true }));

const run = (options: Parameters<typeof runExport>[0], now = clock(FIRST)) => runExport(options, { home, renderer, now });
const paths = (output: string) => output.trimEnd().split("\n");
const read = (path: string) => readFile(path, "utf8");

describe("diffpanel export", () => {
  it("writes the HTML page and the JSON source to the exports folder, and prints both paths", async () => {
    const [html, json, ...rest] = paths(await run({ reviewId }));
    expect(rest).toEqual([]);
    expect(html).toBe(join(home, "exports", `${reviewId}-r1.html`));
    expect(json).toBe(join(home, "exports", `${reviewId}-r1.json`));
    expect(await readdir(join(home, "exports"))).toEqual([`${reviewId}-r1.html`, `${reviewId}-r1.json`]);

    const page = await read(html!);
    expect(page.startsWith("<!doctype html>")).toBe(true);
    expect(page).toContain('data-entry="build-health"');
    expect(page).toContain(`data-entry="${otherReport}"`);
    const source = JSON.parse(await read(json!));
    expect(source).toMatchObject({ schema: "diffpanel.export/1", exportedAt: FIRST, scope: { kind: "review" }, request: { reviewId, revision: 1 } });
    // The page names the file that holds its source.
    expect(page).toContain(`${reviewId}-r1.json`);
  });

  it("names the files after the revision that was exported", async () => {
    const store = await ReviewStore.open(home);
    try {
      await store.publish(await mondayBundle(2));
    } finally {
      await store.close();
    }
    const [html] = paths(await run({ reviewId }));
    expect(html).toBe(join(home, "exports", `${reviewId}-r2.html`));
  });

  it("limits the scope to one report with --report", async () => {
    const [html, json] = paths(await run({ reviewId, report: reportId }));
    expect(html).toBe(join(home, "exports", `${reviewId}-r1-${reportId}.html`));
    expect(json).toBe(join(home, "exports", `${reviewId}-r1-${reportId}.json`));
    const page = await read(html!);
    expect(page).toContain('data-entry="build-health"');
    // The other reports are named as linked items, not included.
    expect(page).not.toContain(`data-entry="${otherReport}"`);
    const source = JSON.parse(await read(json!));
    expect(source).toMatchObject({ scope: { kind: "report", itemId: reportId }, item: { id: reportId } });
    expect(source.request).toBeUndefined();
  });

  it("writes to --out instead, making the folder when it is missing", async () => {
    const out = join(home, "somewhere", "else");
    const [html, json] = paths(await run({ reviewId, out }));
    expect(html).toBe(join(out, `${reviewId}-r1.html`));
    expect(await read(json!)).toContain('"diffpanel.export/1"');
    await expect(readdir(join(home, "exports"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails with a clear error for an unknown review, and writes nothing", async () => {
    await expect(run({ reviewId: "no-such-review" })).rejects.toThrow('There is no review "no-such-review".');
    await expect(readdir(join(home, "exports"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not make a review library to look in", async () => {
    const empty = await mkdtemp(join(tmpdir(), "diffpanel-export-empty-"));
    try {
      await expect(runExport({ reviewId }, { home: empty, renderer })).rejects.toThrow(/holds no review library/);
      expect(await readdir(empty)).toEqual([]);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it("fails with a clear error for --report that names no item", async () => {
    await expect(run({ reviewId, report: "no-such-report" })).rejects.toThrow(`Review "${reviewId}" has no item "no-such-report".`);
    await expect(readdir(join(home, "exports"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails with a clear error for --report that names a decision item", async () => {
    await expect(run({ reviewId, report: decision })).rejects.toThrow(`Item "${decision}" is a decision, not a report`);
    await expect(readdir(join(home, "exports"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("replaces the files of an earlier export of the same revision", async () => {
    const [html, json] = paths(await run({ reviewId }, clock(FIRST)));
    const first = await read(json!);
    await run({ reviewId }, clock(SECOND));
    expect(await read(json!)).not.toBe(first);
    expect(JSON.parse(await read(json!)).exportedAt).toBe(SECOND);
    expect(await read(html!)).toContain("20 Dec 2026, 10:30 UTC");
    // Nothing is left beside them: no temporary file of the write.
    expect(await readdir(join(home, "exports"))).toEqual([`${reviewId}-r1.html`, `${reviewId}-r1.json`]);
  });
});

describe("writing an export", () => {
  const built = (text: string) => ({ html: `<p>${text}</p>`, json: `{"text":"${text}"}\n`, files: { html: "a.html", json: "a.json" } });

  it("replaces an earlier export whole, through a temporary file renamed into place", async () => {
    const directory = join(home, "out");
    const renames: [string, string][] = [];
    const fs = {
      writeFile,
      rename: ((from, to) => {
        renames.push([String(from), String(to)]);
        return rename(from, to);
      }) as typeof rename,
    };
    await writeExport(built("old"), directory, fs);
    await writeExport(built("new"), directory, fs);
    expect(await readFile(join(directory, "a.html"), "utf8")).toBe("<p>new</p>");
    // Each file was written beside its target under another name, and only then renamed to it.
    expect(renames).toHaveLength(4);
    for (const [from, to] of renames) {
      expect(from).not.toBe(to);
      expect(from.startsWith(`${directory}/.`) && from.endsWith(".tmp")).toBe(true);
    }
    expect(await readdir(directory)).toEqual(["a.html", "a.json"]);
  });

  it("leaves an earlier export as it was, and no temporary file, when a write fails", async () => {
    const directory = join(home, "out");
    await writeExport(built("old"), directory);
    const fs = {
      writeFile,
      rename: (async () => {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }) as typeof rename,
    };
    await expect(writeExport(built("new"), directory, fs)).rejects.toThrow("disk full");
    expect(await readFile(join(directory, "a.html"), "utf8")).toBe("<p>old</p>");
    expect(await readFile(join(directory, "a.json"), "utf8")).toBe('{"text":"old"}\n');
    expect(await readdir(directory)).toEqual(["a.html", "a.json"]);
  });

  it("leaves no temporary file when the second file cannot be written", async () => {
    const directory = join(home, "out");
    await mkdir(directory, { recursive: true });
    let writes = 0;
    const fs = {
      writeFile: (async (...args: Parameters<typeof writeFile>) => {
        if (++writes === 2) throw new Error("no space");
        await writeFile(...args);
      }) as typeof writeFile,
      rename,
    };
    await expect(writeExport(built("new"), directory, fs)).rejects.toThrow("no space");
    expect(await readdir(directory)).toEqual([]);
  });
});

describe("loading the renderer", () => {
  it("says the renderer is not built when render.js is missing", async () => {
    const load = rendererFrom(join(home, "no-web"));
    await expect(load()).rejects.toMatchObject({ code: "renderer-missing" });
    await expect(load()).rejects.toBeInstanceOf(ExportError);
  });

  it("reports another missing module as what it is, not as a build to run", async () => {
    await mkdir(join(home, "web", "export"), { recursive: true });
    await writeFile(join(home, "web", "export", "render.js"), 'import "./gone.js";\nexport const renderExport = () => ({});\n');
    const failure = await rendererFrom(join(home, "web"))().catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(ExportError);
    expect((failure as Error).message).toContain("gone.js");
  });
});
