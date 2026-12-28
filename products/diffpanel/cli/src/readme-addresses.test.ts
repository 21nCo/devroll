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
    expect(naming[0]).toContain(
      "`CONDUCTOR_HOME` also moves the library, like `DIFFPANEL_HOME`, which wins when both are set, "
      + "and a library in another folder uses `http://127.0.0.1:<port>`.",
    );
  });

  it("says how port 443 and Devroll's proxy determine the address even if setup is declined", async () => {
    const address = (await paragraphs(readme)).filter((paragraph) => /[Tt]he address is `https:\/\/diffpanel\.localhost`/.test(paragraph));
    expect(address).toHaveLength(1);
    expect(address[0]).toContain(
      "When `serve` uses Devroll's shared proxy, it prints `https://diffpanel.localhost` if port 443 reaches that proxy, "
      + "or the address with the proxy's own HTTPS port otherwise, even if you decline the setup.",
    );
  });

  it("ties port 8443 to Diffpanel's fallback proxy when port 443 cannot reach it", async () => {
    const fallback = (await paragraphs(readme)).filter((paragraph) => paragraph.includes("`https://diffpanel.localhost:8443`"));
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toContain(
      "`https://diffpanel.localhost:8443` when `serve` uses Diffpanel's fallback proxy and port 443 does not reach it.",
    );
  });
});
