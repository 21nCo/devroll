import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { AssetStore } from "@diffpanel/storage";
import { ReviewStore } from "@diffpanel/storage/reviews";
import { createReviewDecisions, isDecisionItem, type ReviewRequest } from "diffpanel";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startReviewDaemon } from "../serve/index.js";
import { TINY_PNGS } from "../testing/tiny-pngs.js";
import { DownloadPairs } from "./download-pairs.js";
import { buildExport, writeBundle, writeExport } from "./export.js";
import { runExport } from "./export-command.js";
import { clock, decisionId, mondayBundle, otherReport, oversizedRenderer, renderer, reportId } from "./fixture.js";
import { librarySource } from "./screenshots.js";

// An export whose images are over 25 MB, through the command and the daemon. The two images of the library are tiny; the
// renderer here makes each 15 MB, as a review with many screenshots would.
const EXPORTED_AT = "2026-12-20T09:21:00.000Z";

let home: string;
let request: ReviewRequest;
let imageSize: number;
let reads: number;
let archives: number;
let omitOversizedMask: boolean;
let imagePath: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "diffpanel-export-bundle-"));
  imageSize = 15_000_000;
  reads = 0;
  archives = 0;
  omitOversizedMask = false;
  const library = await AssetStore.open(home);
  const refs: string[] = [];
  for (const png of TINY_PNGS.slice(0, 2)) refs.push((await library.addBytes(png)).asset.ref);
  imagePath = library.pathOf(refs[0]!);
  library.close();
  request = await mondayBundle();
  request.items.find(isDecisionItem)!.evidence = [{
    type: "screenshots", id: "shots", title: "Before and after", for: { items: ["hunk-1"] },
    shots: [{ id: "one", label: "One", viewport: { width: 1440, height: 900 }, theme: "light", before: refs[0]!, after: refs[1]! }],
  }];
  const store = await ReviewStore.open(home);
  try {
    await store.publish(request);
  } finally {
    await store.close();
  }
});

afterEach(() => rm(home, { recursive: true, force: true }));

const large = () => oversizedRenderer({
  get imageSize() { return imageSize; },
  get omitOversizedMask() { return omitOversizedMask; },
  onImageRead() { reads += 1; },
  onArchive() { archives += 1; },
});
const run = (options: { report?: string; json?: boolean } = {}) => runExport({ reviewId: request.reviewId, ...options }, { home, renderer: large, now: clock(EXPORTED_AT) });
const names = () => readdir(join(home, "exports"));

describe("diffpanel export over the image budget", () => {
  it("writes the ZIP file and the JSON source, prints both paths, and records them for the backup", async () => {
    const stem = `${request.reviewId}-r1 (1)`;
    const paths = { html: join(home, "exports", `${stem}.zip`), json: join(home, "exports", `${stem}.zip.json`) };
    expect(await run()).toBe(`${paths.html}\n${paths.json}\n`);
    expect((await names()).sort()).toEqual([`${stem}.zip`, `${stem}.zip.json`]);
    const zip = await readFile(paths.html);
    expect(zip.toString("latin1", 0, 4)).toBe("PK\u0003\u0004");
    for (const path of ["assets/image-1.webp", "assets/image-2.webp", "assets/changes-1.png", "review.html"]) expect(zip.includes(path)).toBe(true);
    const store = await ReviewStore.open(home);
    try {
      expect((await store.getReview(request.reviewId))!.lastExport!.paths).toEqual(paths);
    } finally {
      await store.close();
    }
  });

  it("prints the form and the screenshot count with --json, for either form and for no screenshots", async () => {
    const over = JSON.parse(await run({ json: true }));
    expect(over).toMatchObject({ reviewId: request.reviewId, revision: 1, directory: join(home, "exports"), form: "bundle", screenshots: 2 });
    expect(over.files.html).toBe(`${request.reviewId}-r1 (1).zip`);
    expect(over.paths.html).toBe(join(home, "exports", over.files.html));
    expect(over.files.json).toBe(`${request.reviewId}-r1 (1).zip.json`);
    expect(over.imageBytes).toBeGreaterThan(30_000_000);
    imageSize = 1_000;
    const under = JSON.parse(await run({ json: true }));
    expect(under).toMatchObject({ form: "file", screenshots: 2, files: { html: `${request.reviewId}-r1.html` } });
    expect(JSON.parse(await run({ json: true, report: reportId }))).toMatchObject({ form: "file", screenshots: 0, imageBytes: 0 });
  });

  it("saves a second pair, keeps the first byte for byte, and counts only this review's exports", async () => {
    const first = JSON.parse(await run({ json: true }));
    const oldZip = await readFile(first.paths.html);
    const oldSource = await readFile(first.paths.json);
    const stem = `${request.reviewId}-r1`;
    expect(first.files).toEqual({ html: `${stem} (1).zip`, json: `${stem} (1).zip.json` });
    const olderReport = `${request.reviewId}-r2-build-health.json`;
    await writeFile(join(first.directory, olderReport), "{}");
    await writeFile(join(first.directory, `${request.reviewId}-similar-r1.zip`), "unrelated");
    await writeFile(join(first.directory, `${request.reviewId}-r2-other~1234abcd-r1.zip`), "another review with a revision marker in its ID");

    const [html, json, summary] = (await run()).trimEnd().split("\n");
    expect([html, json]).toEqual([join(first.directory, `${stem} (2).zip`), join(first.directory, `${stem} (2).zip.json`)]);
    const bytes = (await Promise.all([first.paths.html, first.paths.json, html!, json!, join(first.directory, olderReport)].map((path) => stat(path))))
      .reduce((total, file) => total + file.size, 0);
    expect(summary).toBe(`5 export files for this review (${bytes} bytes total).`);
    expect((await readFile(first.paths.html)).equals(oldZip)).toBe(true);
    expect((await readFile(first.paths.json)).equals(oldSource)).toBe(true);

    const third = JSON.parse(await run({ json: true }));
    const numbered = `${stem} (3).zip`;
    expect(third.files).toEqual({ html: numbered, json: `${numbered}.json` });
    expect(third.paths).toEqual({ html: join(first.directory, numbered), json: join(first.directory, `${numbered}.json`) });
    const store = await ReviewStore.open(home);
    try {
      expect((await store.getReview(request.reviewId))!.lastExport!.paths).toEqual(third.paths);
    } finally {
      await store.close();
    }
  });

  it.each([true, false])("preserves both forms in the same folder (ZIP first: %s)", async (zipFirst) => {
    imageSize = zipFirst ? 15_000_000 : 1_000;
    const first = JSON.parse(await run({ json: true }));
    const oldPage = await readFile(first.paths.html);
    const oldSource = await readFile(first.paths.json);
    imageSize = zipFirst ? 1_000 : 15_000_000;
    const second = JSON.parse(await run({ json: true }));
    const stem = `${request.reviewId}-r1`;
    expect((await names()).sort()).toEqual([`${stem} (1).zip`, `${stem} (1).zip.json`, `${stem}.html`, `${stem}.json`]);
    expect(second.form).toBe(zipFirst ? "file" : "bundle");
    expect((await readFile(first.paths.html)).equals(oldPage)).toBe(true);
    expect((await readFile(first.paths.json)).equals(oldSource)).toBe(true);
  });
});

const errno = (code: string) => Object.assign(new Error(code), { code });
const built = (label = "test") => ({
  html: Buffer.from(`PK archive for ${label}`),
  json: JSON.stringify({ label }),
  files: { html: "a.zip", json: "a.json" },
});

describe("exclusive ZIP publication", () => {
  let directory: string;
  beforeEach(async () => {
    directory = join(home, "exports");
    await mkdir(directory);
  });

  async function expectPair(label: string, archive: string) {
    expect(await readFile(join(directory, archive))).toEqual(built(label).html);
    expect(await readFile(join(directory, `${archive}.json`), "utf8")).toBe(built(label).json);
  }

  it("takes the first pair with neither name present", async () => {
    await writeFile(join(directory, "a (1).zip.json"), "taken source");
    await writeFile(join(directory, "a (3).zip"), "taken archive");
    const saved = await writeBundle(built(), directory);
    expect(saved.paths).toEqual({ html: join(directory, "a (2).zip"), json: join(directory, "a (2).zip.json") });
    expect(await readFile(join(directory, "a (1).zip.json"), "utf8")).toBe("taken source");
    expect(await readFile(join(directory, "a (3).zip"), "utf8")).toBe("taken archive");
    await expectPair("test", "a (2).zip");
  });

  it("keeps legacy unnumbered files and starts new pairs at one", async () => {
    await writeFile(join(directory, "a.zip"), "legacy archive");
    await writeFile(join(directory, "a.zip.json"), "legacy source");
    await writeBundle(built(), directory);
    await expectPair("test", "a (1).zip");
    expect(await readFile(join(directory, "a.zip"), "utf8")).toBe("legacy archive");
    expect(await readFile(join(directory, "a.zip.json"), "utf8")).toBe("legacy source");
  });

  it.each([true, false])("keeps a build ZIP beside a build.zip HTML export (ZIP first: %s)", async (zipFirst) => {
    request.items.find((item) => item.id === reportId)!.id = "build";
    request.items.find((item) => item.id === otherReport)!.id = "build.zip";
    const { renderExport } = await renderer();
    const input = { request, decisions: createReviewDecisions(request, "0".repeat(64), []), exportedAt: EXPORTED_AT, revisioned: true } as const;
    const html = renderExport({ ...input, reportId: "build.zip" });
    const zip = renderExport({ ...input, reportId: "build", screenshots: {
      images: { sample: `data:image/webp;base64,${Buffer.alloc(25_000_001).toString("base64")}` }, diffs: {},
    } });
    const saveBundle = () => writeBundle({ ...zip, html: zip.bundle! }, directory);
    const savePage = () => writeExport(html, directory);
    const [first, second] = zipFirst ? [saveBundle, savePage] : [savePage, saveBundle];
    await first();
    await second();

    const stem = `${request.reviewId}-r1-build`;
    expect((await names()).sort()).toEqual([`${stem} (1).zip`, `${stem} (1).zip.json`, `${stem}.zip.html`, `${stem}.zip.json`]);
    expect((await readFile(join(directory, `${stem} (1).zip`))).equals(zip.bundle!)).toBe(true);
    expect(await readFile(join(directory, `${stem} (1).zip.json`), "utf8")).toBe(zip.json);
    expect(await readFile(join(directory, `${stem}.zip.html`), "utf8")).toBe(html.html);
    expect(await readFile(join(directory, `${stem}.zip.json`), "utf8")).toBe(html.json);
    expect(zip.json).not.toBe(html.json);
  });

  it("keeps the pair number's spaces and brackets out of names made from IDs", async () => {
    request.reviewId = "Weekly [build] (1)";
    const report = request.items.find((item) => item.type === "report")!;
    report.id = "Build report [CI] (2)";
    const { renderExport } = await renderer();
    const { files } = renderExport({
      request, decisions: createReviewDecisions(request, "0".repeat(64), []), reportId: report.id,
      exportedAt: EXPORTED_AT, revisioned: true,
    });
    expect(files.html).toMatch(/^[A-Za-z0-9._~-]+\.html$/);
    expect(files.json).toMatch(/^[A-Za-z0-9._~-]+\.json$/);
  });

  it.each(["a (1).zip", "a (1).zip.json"])("leaves a racing writer's %s intact and saves under the next number", async (name) => {
    const racing = join(directory, name);
    const saved = await writeBundle(built(), directory, {
      writeFile,
      link: async (from, to) => {
        if (to === racing) await writeFile(to, "another program", { flag: "wx" });
        await link(from, to);
      },
    });
    expect(basename(saved.paths.html)).toBe("a (2).zip");
    expect(await readFile(racing, "utf8")).toBe("another program");
    if (name === "a (1).zip") expect(await readFile(join(directory, "a (1).zip.json"), "utf8")).toBe(built().json);
    await expectPair("test", "a (2).zip");
    expect((await names()).sort()).toEqual(["a (1).zip.json", "a (2).zip", "a (2).zip.json", ...(name === "a (1).zip" ? [name] : [])].sort());
  });

  it("uses a fresh source when another program edits the JSON left by a ZIP collision", async () => {
    const orphan = join(directory, "a (1).zip.json");
    await writeBundle(built(), directory, {
      writeFile,
      link: async (from, to) => {
        if (to === join(directory, "a (1).zip")) {
          await writeFile(to, "another program", { flag: "wx" });
          await writeFile(orphan, "edited orphan");
        }
        await link(from, to);
      },
    });
    expect(await readFile(orphan, "utf8")).toBe("edited orphan");
    await expectPair("test", "a (2).zip");
  });

  it.each([false, true])("cleans the two staged names on a full disk (writing JSON: %s)", async (writingJson) => {
    await writeBundle(built("old"), directory);
    await expect(writeBundle(built(), directory, {
      link,
      writeFile: async (path, data, options) => {
        if (writingJson === (typeof data === "string")) {
          await writeFile(path, "part of the file", options);
          throw errno("ENOSPC");
        }
        await writeFile(path, data, options);
      },
    })).rejects.toMatchObject({ code: "ENOSPC" });
    expect((await names()).sort()).toEqual(["a (1).zip", "a (1).zip.json"]);
    await expectPair("old", "a (1).zip");
  });

  it.each(["writing", "linking"])("can save after a process exits while %s", async (stage) => {
    const script = `
      import { link, writeFile } from "node:fs/promises";
      import { writeBundle } from ${JSON.stringify(new URL("export.ts", import.meta.url).href)};
      await writeBundle({
        html: Buffer.from("PK archive"), json: '{"complete":true}', files: { html: "a.zip", json: "a.json" },
      }, process.argv[1], {
        writeFile: async (path, data, options) => {
          if (process.argv[2] === "writing") {
            await writeFile(path, "incomplete", options);
            process.exit(7);
          }
          await writeFile(path, data, options);
        },
        link: async (from, to) => {
          await link(from, to);
          process.exit(7);
        },
      });
    `;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script, directory, stage], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8", timeout: 30_000,
    });
    expect(child.status, child.stderr).toBe(7);
    expect((await names()).filter((name) => !name.startsWith("."))).toEqual(stage === "linking" ? ["a (1).zip.json"] : []);
    if (stage === "linking") expect(await readFile(join(directory, "a (1).zip.json"), "utf8")).toBe('{"complete":true}');
    await writeBundle(built(), directory);
    await expectPair("test", stage === "linking" ? "a (2).zip" : "a (1).zip");
  }, 45_000);

  it("keeps two simultaneous exports in separate complete pairs", async () => {
    const [one, two] = await Promise.all([writeBundle(built("one"), directory), writeBundle(built("two"), directory)]);
    expect([basename(one.paths.html), basename(two.paths.html)].sort()).toEqual(["a (1).zip", "a (2).zip"]);
    await expectPair("one", basename(one.paths.html));
    await expectPair("two", basename(two.paths.html));
  });

  it("leaves only its complete JSON when the archive link fails", async () => {
    await expect(writeBundle(built(), directory, {
      writeFile,
      link: async (from, to) => {
        if (to === join(directory, "a (1).zip")) throw errno("EIO");
        await link(from, to);
      },
    })).rejects.toMatchObject({ code: "EIO" });
    expect(await names()).toEqual(["a (1).zip.json"]);
    expect(await readFile(join(directory, "a (1).zip.json"), "utf8")).toBe(built().json);
  });

  it("asks for a different drive if hard links are unavailable", async () => {
    await expect(writeBundle(built(), directory, { writeFile, link: async () => { throw errno("ENOTSUP"); } }))
      .rejects.toThrow(`Cannot save a ZIP in ${directory}: this folder does not support hard links. Use --out`);
    expect(await names()).toEqual([]);
  });

  it("returns the published paths when a temporary name cannot be removed", async () => {
    const saved = await writeBundle(built(), directory, {
      writeFile, link, rm: () => Promise.reject(errno("EACCES")),
    });
    expect(saved.paths).toEqual({ html: join(directory, "a (1).zip"), json: join(directory, "a (1).zip.json") });
    await expectPair("test", basename(saved.paths.html));
  });

  it("writes a numbered pair when both ID parts reach their filename limit", async () => {
    const review = await mondayBundle(Number.MAX_SAFE_INTEGER);
    review.reviewId = "Review".repeat(600);
    const report = review.items.find((item) => item.type === "report")!;
    report.id = "Report".repeat(600);
    const { files } = (await renderer()).renderExport({
      request: review, decisions: createReviewDecisions(review, "0".repeat(64), []), reportId: report.id,
      exportedAt: EXPORTED_AT, revisioned: true,
    });
    const zip = files.html.replace(/\.html$/, ".zip");
    const exportData = { ...built(), files: { ...files, html: zip } };
    const first = await writeBundle(exportData, directory);
    const second = await writeBundle(exportData, directory);
    expect(basename(first.paths.json)).toBe(zip.replace(/\.zip$/, " (1).zip.json"));
    expect(basename(second.paths.json)).toBe(zip.replace(/\.zip$/, " (2).zip.json"));
    await expectPair("test", basename(second.paths.html));
  });
});

describe("the daemon", () => {
  let daemon: Awaited<ReturnType<typeof startReviewDaemon>>;
  let time: string;
  beforeEach(async () => {
    time = EXPORTED_AT;
    daemon = await startReviewDaemon({ home, port: 0, renderer: large, now: () => new Date(time) });
  });
  afterEach(() => daemon.close());
  const call = (query: string, init: RequestInit = {}) => fetch(`${daemon.url}/api/reviews/${encodeURIComponent(request.reviewId)}/export${query}`, {
    ...init, headers: { ...init.headers, authorization: `Bearer ${daemon.info.token}` }, signal: AbortSignal.timeout(20_000),
  });

  it("says the form to an open sheet, then serves the ZIP file from the images it read, as of the download", async () => {
    const form = await call("?format=form&revision=1&pair=sheet-1");
    expect(form.status).toBe(200);
    expect(await form.json()).toEqual({ form: "bundle", screenshots: 2, imageBytes: expect.any(Number) });
    expect(archives).toBe(0);
    time = "2026-12-20T09:25:00.000Z";
    const page = await call("?format=html&revision=1&pair=sheet-1");
    expect(page.headers.get("content-type")).toBe("application/zip");
    expect(page.headers.get("content-disposition")).toBe(`attachment; filename="${request.reviewId}-r1.zip"`);
    expect(Buffer.from(await page.arrayBuffer()).toString("latin1", 0, 2)).toBe("PK");
    expect(archives).toBe(1);
    const source = await call("?format=json&revision=1&pair=sheet-1");
    expect(source.headers.get("content-disposition")).toBe(`attachment; filename="${request.reviewId}-r1.json"`);
    expect(await source.json()).toMatchObject({ exportedAt: time });
    expect(reads).toBe(1);
    // Another sheet reads them again.
    await call("?format=form&revision=1&pair=sheet-2");
    expect(reads).toBe(2);
  });

  it("answers a save with the form and the count", async () => {
    const saved = await call("", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision: 1 }) });
    expect(await saved.json()).toMatchObject({ files: { html: `${request.reviewId}-r1 (1).zip`, json: `${request.reviewId}-r1 (1).zip.json` }, form: "bundle", screenshots: 2 });
  });

  it("reuses the preview images when a comparison exceeds the mask limit", async () => {
    omitOversizedMask = true;
    const pair = "revision=1&pair=large-mask";
    const preview = await call(`?format=form&${pair}`);
    expect(await preview.json()).toEqual({ form: "bundle", screenshots: 2, imageBytes: 30_000_000 });
    const page = await call(`?format=html&${pair}`);
    expect(page.headers.get("content-type")).toBe("application/zip");
    await page.arrayBuffer();
    expect(reads).toBe(1);
  });

  it("writes the repeat ZIP totals from Submit to the daemon log", async () => {
    const post = (action: string) => fetch(`${daemon.url}/api/reviews/${encodeURIComponent(request.reviewId)}/${action}`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${daemon.info.token}` },
      body: JSON.stringify({ revision: 1 }), signal: AbortSignal.timeout(20_000),
    });
    const log = join(home, "daemon.log");
    expect((await post("export")).status).toBe(200);
    await expect(stat(log)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await post("accept-rest")).status).toBe(200);
    const submitted = await post("submit");
    expect(submitted.status).toBe(200);
    expect(await submitted.json()).toMatchObject({ state: "submitted" });

    const files = await names();
    expect(files).toHaveLength(4);
    const bytes = (await Promise.all(files.map((name) => stat(join(home, "exports", name)))))
      .reduce((total, file) => total + file.size, 0);
    expect(await readFile(log, "utf8")).toBe(`diffpanel: 4 export files for this review (${bytes} bytes total).\n`);
  });

  it("reports the saved HTML form when every referenced screenshot is missing", async () => {
    await rm(imagePath);
    const side = request.items.find(isDecisionItem)!.evidence!.find((entry) => entry.type === "screenshots")!.shots[0]!.after!;
    const library = await AssetStore.open(home);
    try { await rm(library.pathOf(side)); } finally { library.close(); }

    const saved = await call("", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision: 1 }) });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      files: { html: `${request.reviewId}-r1.html` }, form: "file", screenshots: 0, imageBytes: 0,
    });
  });

  it("answers a save with the numbered files on disk when the first name is taken", async () => {
    const directory = join(home, "exports");
    const stem = `${request.reviewId}-r1`;
    const path = join(directory, `${stem} (1).zip`);
    await mkdir(directory, { recursive: true });
    await writeFile(path, "PK unrelated archive");

    const saved = await call("", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision: 1 }) });
    const files = { html: `${stem} (2).zip`, json: `${stem} (2).zip.json` };
    const paths = { html: join(directory, files.html), json: join(directory, files.json) };
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ files, paths, form: "bundle", screenshots: 2 });
    expect((await readFile(paths.html)).toString("latin1", 0, 2)).toBe("PK");
    expect(JSON.parse(await readFile(paths.json, "utf8"))).toMatchObject({ request: { reviewId: request.reviewId } });
    expect(await readFile(path, "utf8")).toBe("PK unrelated archive");
  });

  it("rechecks a missing preview image and reports the form from the same paired download", async () => {
    const pair = "revision=1&pair=restored";
    await rename(imagePath, `${imagePath}.away`);
    const preview = await call(`?format=form&${pair}`);
    expect(await preview.json()).toMatchObject({ form: "file", screenshots: 1, incomplete: true });
    await rename(`${imagePath}.away`, imagePath);
    const [page, checked] = await Promise.all([call(`?format=html&${pair}`), call(`?format=form&download=1&${pair}`)]);
    expect(page.headers.get("content-type")).toBe("application/zip");
    await page.arrayBuffer();
    expect(await checked.json()).toEqual({ form: "bundle", screenshots: 2, imageBytes: expect.any(Number) });
    expect(reads).toBe(2);
  });

  it("keeps the completed images for the sheet pair after the preview read expires", async () => {
    const pair = "revision=1&pair=expiring-preview";
    const preview = await call(`?format=form&${pair}`);
    const expected = await preview.json();
    expect(expected).toMatchObject({ form: "bundle", screenshots: 2 });

    time = "2026-12-20T09:30:00.000Z";
    const first = await call(`?format=form&download=1&${pair}&attempt=first`);
    expect(await first.json()).toEqual(expected);
    expect(reads).toBe(1);

    time = "2026-12-20T09:32:00.000Z";
    const second = await call(`?format=form&download=1&${pair}&attempt=second`);
    expect(await second.json()).toEqual(expected);
    expect(reads).toBe(1);
  });

  it.each(["form", "html"])("retries an incomplete %s read after JSON was downloaded first", async (format) => {
    const pair = "revision=1&pair=json-first";
    await rename(imagePath, `${imagePath}.away`);
    const source = await (await call(`?format=json&${pair}`)).text();
    expect(JSON.parse(source)).toMatchObject({ exportedAt: EXPORTED_AT });
    expect(reads).toBe(0);
    expect(archives).toBe(0);

    const preview = await call(`?format=form&${pair}`);
    expect(await preview.json()).toMatchObject({ form: "file", screenshots: 1, incomplete: true });
    const partial = await call(`?format=${format}&download=1&${pair}`);
    if (format === "form") {
      expect(await partial.json()).toMatchObject({ form: "file", screenshots: 1 });
      expect(archives).toBe(0);
    } else {
      expect(partial.headers.get("content-type")).toBe("text/html; charset=utf-8");
      await partial.arrayBuffer();
    }
    await rename(`${imagePath}.away`, imagePath);
    time = "2026-12-20T09:25:00.000Z";

    const [page, checked] = await Promise.all([call(`?format=html&${pair}`), call(`?format=form&download=1&${pair}`)]);
    expect(page.headers.get("content-type")).toBe("application/zip");
    const zip = unzipSync(new Uint8Array(await page.arrayBuffer()));
    expect(strFromU8(zip["review.html"]!)).toContain(`<time datetime="${EXPORTED_AT}"`);
    expect(await checked.json()).toMatchObject({ form: "bundle", screenshots: 2 });
    expect(await (await call(`?format=json&${pair}`)).text()).toBe(source);
    expect(reads).toBe(3);
  });

  it.each(["form", "html"])("uses one result per download click when %s finishes first", async (first) => {
    const pair = "revision=1&pair=recovery-between-requests";
    const attempt = (format: string, id = "first") => call(
      `?format=${format}&${pair}&attempt=${id}${format === "form" ? "&download=1" : ""}`,
    );
    const assertPartial = async (format: string) => {
      const response = await attempt(format);
      if (format === "form") {
        expect(await response.json()).toEqual({ form: "file", screenshots: 1, imageBytes: 15_000_000 });
      } else {
        expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expect(await response.text()).toContain(`datetime="${EXPORTED_AT}"`);
      }
      expect(reads).toBe(2);
    };

    const source = await (await call(`?format=json&${pair}`)).text();
    expect(JSON.parse(source)).toMatchObject({ exportedAt: EXPORTED_AT, decisions: { decisions: [] } });
    await rename(imagePath, `${imagePath}.away`);
    const preview = await call(`?format=form&${pair}`);
    expect(await preview.json()).toMatchObject({ form: "file", screenshots: 1, incomplete: true });
    expect(reads).toBe(1);

    await assertPartial(first);
    await rename(`${imagePath}.away`, imagePath);
    await assertPartial(first === "form" ? "html" : "form");

    const decided = await fetch(new URL(`/api/reviews/${encodeURIComponent(request.reviewId)}/decide`, daemon.url), {
      method: "POST", headers: { authorization: `Bearer ${daemon.info.token}`, "content-type": "application/json" },
      body: JSON.stringify({ revision: 1, itemId: decisionId(request), actionId: request.items.find(isDecisionItem)!.actions[0]!.id }),
      signal: AbortSignal.timeout(8000),
    });
    expect(decided.status).toBe(200);
    time = "2026-12-20T09:25:00.000Z";
    const [page, checked] = await Promise.all([attempt("html", "second"), attempt("form", "second")]);
    expect(page.headers.get("content-type")).toBe("application/zip");
    const zip = unzipSync(new Uint8Array(await page.arrayBuffer()));
    expect(strFromU8(zip["review.html"]!)).toContain(`<time datetime="${EXPORTED_AT}"`);
    expect(await checked.json()).toMatchObject({ form: "bundle", screenshots: 2 });
    expect(await (await call(`?format=json&${pair}`)).text()).toBe(source);
    expect(reads).toBe(3);
  });
});

it("keeps both encoded images from the preview when the library declines an over-limit comparison", async () => {
  // Load the shared source fixture through Vitest so the CLI build does not include storage's test code.
  const { png } = await vi.importActual<{ png(width: number, height: number): Buffer }>(
    "../../../storage/src/assets/image-fixture.js",
  );
  const review = structuredClone(request);
  review.revision = 2;
  const evidence = review.items.find(isDecisionItem)?.evidence?.[0];
  if (evidence?.type !== "screenshots") throw new Error("Expected screenshot evidence");
  const shot = evidence.shots[0]!;
  const library = await AssetStore.open(home);
  try {
    // The pair's common canvas is over 25 million pixels, though each source is small enough to encode quickly.
    shot.before = (await library.addBytes(png(5000, 1))).asset.ref;
    shot.after = (await library.addBytes(png(1, 5001))).asset.ref;
  } finally {
    library.close();
  }

  const store = await ReviewStore.open(home);
  try {
    await store.publish(review);
    const built = await buildExport(store, renderer, review, clock(EXPORTED_AT), () => librarySource(home));
    expect(await built.incompleteScreenshots()).toBe(false);
  } finally {
    await store.close();
  }

  const real = await renderer();
  const encodedReads: Record<string, string>[] = [];
  const daemon = await startReviewDaemon({
    home, port: 0, now: clock(EXPORTED_AT),
    renderer: async () => ({
      ...real,
      async inlineScreenshots(input, open) {
        const result = await real.inlineScreenshots!(input, open) as { images: Record<string, string> };
        encodedReads.push(result.images);
        return result;
      },
    }),
  });
  try {
    const call = (query: string) => fetch(`${daemon.url}/api/reviews/${encodeURIComponent(review.reviewId)}/export?revision=2&pair=library-mask-limit&${query}`, {
      headers: { authorization: `Bearer ${daemon.info.token}` }, signal: AbortSignal.timeout(20_000),
    });
    const preview = await call("format=form");
    expect(await preview.json()).toEqual({ form: "file", screenshots: 2, imageBytes: expect.any(Number) });
    expect(encodedReads).toEqual([{
      [shot.before]: expect.stringMatching(/^data:image\/webp;base64,/),
      [shot.after]: expect.stringMatching(/^data:image\/webp;base64,/),
    }]);

    const page = await call("format=html&attempt=first");
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await page.text();
    expect(html).toContain(`datetime="${EXPORTED_AT}"`);
    const images = encodedReads[0]!;
    expect(images[shot.before]).not.toBe(images[shot.after]);
    expect(html).toContain(`href="${images[shot.before]}"`);
    expect(html).toContain(`href="${images[shot.after]}"`);
    expect(encodedReads).toHaveLength(1);
  } finally {
    await daemon.close();
  }
});

describe("closing a screenshot form preview", () => {
  const pair = "pair=closing-preview";
  const previewQuery = "format=form";
  const deadline = () => AbortSignal.timeout(8_000);

  async function holdFirstImage() {
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const disconnected = vi.fn();
    const imagesRead = vi.fn();
    const libraryClosed = vi.fn();
    const encoded: Record<string, string>[] = [];
    const real = await renderer();
    const daemon = await startReviewDaemon({
      home, port: 0, linkPort: 0, now: clock(EXPORTED_AT),
      renderer: async () => ({
        ...real,
        async inlineScreenshots(input, open, signal) {
          const result = await real.inlineScreenshots!(input, async () => {
            const source = await open();
            return {
              ...source,
              async image(ref) {
                imagesRead(ref);
                if (imagesRead.mock.calls.length === 1) await blocked;
                return source.image(ref);
              },
              close() {
                source.close();
                libraryClosed();
              },
            };
          }, signal) as { images: Record<string, string> };
          encoded.push(result.images);
          return result;
        },
      }),
    });
    const emit = ServerResponse.prototype.emit;
    const closes = vi.spyOn(ServerResponse.prototype, "emit").mockImplementation(function (
      this: ServerResponse, event: string | symbol, ...args: unknown[]
    ) {
      const emitted = emit.call(this, event, ...args);
      if (event === "close" && !this.writableFinished && this.req.url?.includes(previewQuery)) disconnected();
      return emitted;
    });
    const call = (query: string, signal = deadline()) =>
      fetch(`${daemon.url}/api/reviews/${encodeURIComponent(request.reviewId)}/export?revision=1&${query}`, {
        headers: { authorization: `Bearer ${daemon.info.token}` }, signal,
      });
    return {
      call, disconnected, unblock, imagesRead, libraryClosed, encoded,
      async close() {
        unblock();
        closes.mockRestore();
        await daemon.close();
      },
    };
  }

  it.each(["", `&${pair}`])("releases an abandoned read and can start fresh (pair suffix %s)", async (suffix) => {
    const test = await holdFirstImage();
    const posts = vi.spyOn(Worker.prototype, "postMessage");
    const preview = new AbortController();
    const query = previewQuery + suffix;
    const closed = test.call(query, AbortSignal.any([preview.signal, deadline()])).catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(test.imagesRead).toHaveBeenCalledTimes(1));
      preview.abort();
      await vi.waitFor(() => expect(test.disconnected).toHaveBeenCalledTimes(1));
      test.unblock();
      await vi.waitFor(() => expect(test.libraryClosed).toHaveBeenCalledTimes(1));
      expect(await closed).toMatchObject({ name: "AbortError" });
      expect(test.imagesRead).toHaveBeenCalledTimes(1);
      const encoderMessage = posts.mock.calls.findIndex(([message]) => message?.data instanceof Uint8Array);
      expect(encoderMessage).toBeGreaterThanOrEqual(0);
      const encoder = posts.mock.contexts[encoderMessage] as Worker;
      await vi.waitFor(() => expect(encoder.threadId).toBe(-1));

      const fresh = await test.call(query);
      expect(fresh.status).toBe(200);
      expect(await fresh.json()).toEqual({ form: "file", screenshots: 2, imageBytes: expect.any(Number) });
      expect(test.imagesRead).toHaveBeenCalledTimes(3);
      expect(test.libraryClosed).toHaveBeenCalledTimes(2);
    } finally {
      preview.abort();
      posts.mockRestore();
      await test.close();
    }
  }, 20_000);

  it.each(["format=html", "format=form&download=1"])("stops an unpaired private download on disconnect (%s)", async (query) => {
    const test = await holdFirstImage();
    const download = new AbortController();
    const closed = test.call(query, AbortSignal.any([download.signal, deadline()])).catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(test.imagesRead).toHaveBeenCalledTimes(1));
      download.abort();
      expect(await closed).toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => {
        const emit = vi.mocked(ServerResponse.prototype.emit);
        expect(emit.mock.calls.some(([event], index) => {
          const response = emit.mock.contexts[index] as ServerResponse;
          return event === "close" && !response.writableFinished && response.req.url?.includes(query);
        })).toBe(true);
      });
      test.unblock();
      await vi.waitFor(() => expect(test.libraryClosed).toHaveBeenCalledTimes(1));
      expect(test.imagesRead).toHaveBeenCalledTimes(1);
    } finally {
      download.abort();
      await test.close();
    }
  }, 20_000);

  it("finishes the shared read for a page download and its form after the preview closes", async () => {
    const test = await holdFirstImage();
    const preview = new AbortController();
    const closed = test.call(`${previewQuery}&${pair}`, AbortSignal.any([preview.signal, deadline()])).catch((error: unknown) => error);
    const gets = vi.spyOn(DownloadPairs.prototype, "get");
    try {
      await vi.waitFor(() => expect(test.imagesRead).toHaveBeenCalledTimes(1));
      const attempt = `${pair}&attempt=download-click`;
      const page = test.call(`format=html&${attempt}`);
      void page.catch(() => undefined);
      await vi.waitFor(() => expect(gets.mock.calls.some((args) => args[5] === true)).toBe(true), 5_000);
      preview.abort();
      await vi.waitFor(() => expect(test.disconnected).toHaveBeenCalledTimes(1));
      test.unblock();
      expect(await closed).toMatchObject({ name: "AbortError" });

      const downloaded = await page;
      expect(downloaded.status).toBe(200);
      expect(downloaded.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const html = await downloaded.text();
      const form = await test.call(`format=form&download=1&${attempt}`);
      expect(await form.json()).toEqual({ form: "file", screenshots: 2, imageBytes: expect.any(Number) });
      expect(test.encoded).toHaveLength(1);
      const images = Object.values(test.encoded[0]!);
      expect(images).toHaveLength(2);
      for (const uri of images) expect(html).toContain(`href="${uri}"`);
      expect(test.imagesRead).toHaveBeenCalledTimes(2);
      expect(test.libraryClosed).toHaveBeenCalledTimes(1);
    } finally {
      preview.abort();
      gets.mockRestore();
      await test.close();
    }
  }, 20_000);

  it("keeps the preview read alive while the attachment waits for export metadata", async () => {
    const test = await holdFirstImage();
    const sheet = new AbortController();
    const signal = AbortSignal.any([sheet.signal, deadline()]);
    const preview = test.call(`${previewQuery}&${pair}`, signal).catch((error: unknown) => error);
    let releaseMetadata!: () => void;
    const metadata = new Promise<void>((resolve) => { releaseMetadata = resolve; });
    const getReview = ReviewStore.prototype.getReview;
    const reads = vi.spyOn(ReviewStore.prototype, "getReview");
    const uses = vi.spyOn(DownloadPairs.prototype, "use");
    try {
      await vi.waitFor(() => expect(test.imagesRead).toHaveBeenCalledTimes(1));
      reads.mockImplementationOnce(async function (this: ReviewStore, ...args) {
        await metadata;
        return getReview.apply(this, args);
      });
      const attempt = `${pair}&attempt=waiting-for-metadata`;
      const page = test.call(`format=html&${attempt}`);
      void page.catch(() => undefined);
      await vi.waitFor(() => expect(uses).toHaveBeenCalledTimes(1));
      const form = test.call(`format=form&download=1&${attempt}`, signal).catch((error: unknown) => error);
      await vi.waitFor(() => expect(uses).toHaveBeenCalledTimes(2));
      sheet.abort();
      await vi.waitFor(() => expect(test.disconnected).toHaveBeenCalledTimes(2));
      for (const result of await Promise.all([preview, form])) expect(result).toMatchObject({ name: "AbortError" });

      test.unblock();
      await vi.waitFor(() => expect(test.libraryClosed).toHaveBeenCalledTimes(1));
      releaseMetadata();
      const downloaded = await page;
      const html = await downloaded.text();
      const images = test.encoded.flatMap((batch) => Object.values(batch));
      expect({
        status: downloaded.status,
        reads: test.imagesRead.mock.calls.length,
        closes: test.libraryClosed.mock.calls.length,
        encodes: test.encoded.length,
        images: images.length,
      }).toEqual({ status: 200, reads: 2, closes: 1, encodes: 1, images: 2 });
      for (const image of images) expect(html).toContain(`href="${image}"`);
    } finally {
      sheet.abort();
      releaseMetadata();
      reads.mockRestore();
      uses.mockRestore();
      await test.close();
    }
  }, 20_000);

  it("lets an attachment join the live preview after its download form disconnects", async () => {
    const test = await holdFirstImage();
    const preview = new AbortController();
    const form = new AbortController();
    const gets = vi.spyOn(DownloadPairs.prototype, "get");
    const attempt = `${pair}&attempt=late-attachment`;
    const closedPreview = test.call(`${previewQuery}&${pair}`, AbortSignal.any([preview.signal, deadline()])).catch((error: unknown) => error);
    const attemptCalls = () => gets.mock.calls.filter(([id]) => id === "closing-preview:late-attachment");
    try {
      await vi.waitFor(() => expect(test.imagesRead).toHaveBeenCalledTimes(1));
      const closedForm = test.call(`format=form&download=1&${attempt}`, AbortSignal.any([form.signal, deadline()])).catch((error: unknown) => error);
      await vi.waitFor(() => expect(gets.mock.calls.some((args) => args[0] === "closing-preview" && args[5])).toBe(true));
      form.abort();
      await vi.waitFor(() => expect(attemptCalls()[0]?.[6]?.aborted).toBe(true));
      expect(await closedForm).toMatchObject({ name: "AbortError" });

      const page = test.call(`format=html&${attempt}`);
      void page.catch(() => undefined);
      await vi.waitFor(() => expect(attemptCalls()).toHaveLength(2));
      preview.abort();
      await vi.waitFor(() => expect(test.disconnected).toHaveBeenCalledTimes(2));
      test.unblock();
      expect(await closedPreview).toMatchObject({ name: "AbortError" });

      const downloaded = await page;
      expect(downloaded.status).toBe(200);
      const html = await downloaded.text();
      expect(test.imagesRead).toHaveBeenCalledTimes(2);
      expect(test.libraryClosed).toHaveBeenCalledTimes(1);
      expect(test.encoded).toHaveLength(1);
      const images = Object.values(test.encoded[0]!);
      expect(images).toHaveLength(2);
      for (const uri of images) expect(html).toContain(`href="${uri}"`);
    } finally {
      preview.abort();
      form.abort();
      gets.mockRestore();
      await test.close();
    }
  }, 20_000);

  it("shares an incomplete read between overlapping paired downloads without an attempt ID", async () => {
    await rename(imagePath, `${imagePath}.away`);
    const test = await holdFirstImage();
    const gets = vi.spyOn(DownloadPairs.prototype, "get");
    try {
      const page = test.call(`format=html&${pair}`);
      void page.catch(() => undefined);
      await vi.waitFor(() => expect(test.imagesRead).toHaveBeenCalledTimes(1));
      const form = test.call(`format=form&download=1&${pair}`);
      void form.catch(() => undefined);
      await vi.waitFor(() => {
        const signals = new Set(gets.mock.calls.map((args) => args[6]).filter(Boolean));
        expect(signals.size).toBe(2);
      });
      test.unblock();

      const downloaded = await page;
      expect(downloaded.status).toBe(200);
      expect(downloaded.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const html = await downloaded.text();
      expect(await (await form).json()).toEqual({ form: "file", screenshots: 1, imageBytes: expect.any(Number) });
      expect(test.encoded).toHaveLength(1);
      const [image] = Object.values(test.encoded[0]!);
      expect(image).toBeDefined();
      expect(html).toContain(`href="${image}"`);
      expect(test.imagesRead).toHaveBeenCalledTimes(2);
      expect(test.libraryClosed).toHaveBeenCalledTimes(1);

      await rename(`${imagePath}.away`, imagePath);
      const recovered = await test.call(`format=form&download=1&${pair}`);
      expect(await recovered.json()).toEqual({ form: "file", screenshots: 2, imageBytes: expect.any(Number) });
      expect(test.libraryClosed).toHaveBeenCalledTimes(2);
    } finally {
      gets.mockRestore();
      await test.close();
    }
  }, 20_000);

  it.each(["", "&attempt=download-click"])("stops when the preview, page and download form all close (attempt suffix %s)", async (suffix) => {
    const test = await holdFirstImage();
    const requests = new AbortController();
    const signal = AbortSignal.any([requests.signal, deadline()]);
    const gets = vi.spyOn(DownloadPairs.prototype, "get");
    const uses = vi.spyOn(DownloadPairs.prototype, "use");
    const posts = vi.spyOn(Worker.prototype, "postMessage");
    const terminations = vi.spyOn(Worker.prototype, "terminate");
    try {
      const preview = test.call(`${previewQuery}&${pair}`, signal).catch((error: unknown) => error);
      await vi.waitFor(() => expect(test.imagesRead).toHaveBeenCalledTimes(1));
      const page = test.call(`format=html&${pair}${suffix}`, signal).catch((error: unknown) => error);
      const form = test.call(`format=form&download=1&${pair}${suffix}`, signal).catch((error: unknown) => error);
      await vi.waitFor(() => {
        expect(uses).toHaveBeenCalledTimes(2);
        expect(gets.mock.calls.some((args) => args[5] === true)).toBe(true);
      }, 5_000);
      requests.abort();
      for (const result of await Promise.all([preview, page, form])) expect(result).toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => {
        const closed = vi.mocked(ServerResponse.prototype.emit).mock.calls.flatMap(([event], index) => {
          const response = vi.mocked(ServerResponse.prototype.emit).mock.contexts[index] as ServerResponse;
          return event === "close" && !response.writableFinished && response.req.url?.includes(pair) ? [response.req.url] : [];
        });
        expect(closed).toHaveLength(3);
      });
      test.unblock();
      await vi.waitFor(() => expect(test.libraryClosed).toHaveBeenCalledTimes(1));
      expect(test.imagesRead).toHaveBeenCalledTimes(1);

      const encoderMessage = posts.mock.calls.findIndex(([message]) => message?.data instanceof Uint8Array);
      expect(encoderMessage).toBeGreaterThanOrEqual(0);
      const encoder = posts.mock.contexts[encoderMessage] as Worker;
      const stopped = terminations.mock.contexts.indexOf(encoder);
      expect(stopped).toBeGreaterThanOrEqual(0);
      await terminations.mock.results[stopped]!.value;
      expect(encoder.threadId).toBe(-1);
    } finally {
      requests.abort();
      await test.close();
      terminations.mockRestore();
      posts.mockRestore();
      uses.mockRestore();
      gets.mockRestore();
    }
  }, 20_000);
});
