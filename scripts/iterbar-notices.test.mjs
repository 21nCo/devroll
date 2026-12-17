import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

for (const [label, path] of [
  ["the Iterbar bar", "../products/iterbar/bar/THIRD-PARTY-NOTICES.md"],
  ["the Diffpanel CLI's review app", "../products/diffpanel/cli/THIRD-PARTY-NOTICES.md"],
]) test(`${label} includes license text for every listed bundled dependency`, () => {
  const notices = readFileSync(new URL(path, import.meta.url), "utf8");
  const [inventory, ...sections] = notices.split(/^## /mu);
  const packages = [...inventory.matchAll(/^- `([^`]+)` /gmu)].map((match) => match[1]);
  assert.ok(packages.length > 0, "the bundled dependency inventory must name its packages");

  for (const name of packages) {
    const section = sections.find((entry) => entry.startsWith(`\`${name}\` `));
    assert.ok(section, `missing license section for ${name}`);
    const license = section.match(/^```text\r?\n([\s\S]*?)^```\r?$/mu)?.[1].trim();
    assert.ok(license, `missing license text for ${name}`);
  }
});
