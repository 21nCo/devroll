// Both npm package pages must say why `serve` can print another port, and which settings move the library folder.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const readmes = [
  ["@diffpanel/cli", new URL("../README.md", import.meta.url)],
  ["diffpanel", new URL("../../core/README.md", import.meta.url)],
] as const;

/** A README's paragraphs, each on one line, so that a sentence may wrap anywhere. */
async function paragraphs(readme: URL): Promise<string[]> {
  return (await readFile(readme, "utf8")).split(/\r?\n\s*\r?\n/).map((paragraph) => paragraph.replace(/\s+/g, " "));
}

describe.each(readmes)("the %s README", (_package, readme) => {
  it("names CONDUCTOR_HOME as a setting that moves the library folder", async () => {
    const naming = (await paragraphs(readme)).filter((paragraph) => paragraph.includes("`CONDUCTOR_HOME`"));
    expect(naming).toHaveLength(1);
    expect(naming[0]).toContain("`DIFFPANEL_HOME`, which wins when both are set");
    expect(naming[0]).toContain("`http://127.0.0.1:<port>`");
  });

  it("says with the address that its port can be the one DevFn's proxy uses", async () => {
    const address = (await paragraphs(readme)).filter((paragraph) => /[Tt]he address is `https:\/\/diffpanel\.localhost`/.test(paragraph));
    expect(address).toHaveLength(1);
    expect(address[0]).toMatch(/DevFn proxy that runs, or is set to run, on another HTTPS port, and port 443 does not reach it, it uses and prints the address with that port instead of 8443, also when you decline the setup/);
  });

  it("calls 8443 the fallback port, which declining the setup does not always give", async () => {
    const fallback = (await paragraphs(readme)).filter((paragraph) => paragraph.includes("`https://diffpanel.localhost:8443`"));
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toContain("`https://diffpanel.localhost:8443`, Diffpanel's fallback port,");
  });
});
