import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The build copies @diffpanel/web's dist/ into dist/web, the folder `diffpanel serve` serves by default.
describe("the built CLI package", () => {
  it("contains the review app and every asset its page loads", async () => {
    const web = resolve("dist/web");
    const html = await readFile(join(web, "index.html"), "utf8");
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]!);
    expect(assets.some((asset) => asset.endsWith(".js"))).toBe(true);
    expect(assets.some((asset) => asset.endsWith(".css"))).toBe(true);
    await Promise.all(assets.map((asset) => access(join(web, asset))));
    // The daemon's content security policy allows only same-origin files.
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/<style\b/);
  });
});
