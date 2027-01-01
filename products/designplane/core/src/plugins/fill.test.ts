import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readProjectPicture } from "../node/index.js";
import { fillPlacePage, NO_PICTURE, pageRules, type FillRequest } from "./fill.js";
import { readPluginPage } from "./page.js";
import { parseAssetsFile, parsePluginFile, TEXT_GAPS, type Brand, type PluginFile } from "./schema.js";

const support = resolve(dirname(fileURLToPath(import.meta.url)), "../../../e2e/test/support");
const text = (file: string) => readFile(join(support, file), "utf8");
const readPlugin = parsePluginFile(await text("pebble/plugin.json"));
const readAssets = parseAssetsFile(await text("pebble-project/assets.json"));
if (readPlugin.status !== "ok" || readAssets.status !== "ok") throw new Error("The made-up plugin is not right");
const plugin: PluginFile = readPlugin.plugin;
const [tern, wren] = readAssets.assets.brands as [Brand, Brand];
const pages: Record<string, string> = Object.fromEntries(await Promise.all(plugin.places.map(async ({ id, page }) => [id, await text(`pebble/${page}`)] as const)));
const types = plugin.assets.map(({ id }) => id);

/** The path of a picture as its address, so a test reads which file went in. */
const pathAsPicture = async (path: string) => `data:image/svg+xml;base64,${Buffer.from(path).toString("base64")}`;
const pathsIn = (html: string) => [...html.matchAll(/src="data:image\/svg\+xml;base64,([^"]*)" data-asset="([^"]*)"/g)].map((found) => [found[2], Buffer.from(found[1]!, "base64").toString()]);

function fill(id: string, change: Partial<FillRequest> = {}): Promise<string> {
  const place = (change.plugin ?? plugin).places.find((each) => each.id === id)!;
  return fillPlacePage({ plugin, place, html: pages[id]!, brand: tern, shown: place.shows[0]!, theme: "light", size: "whole", ...change }, pathAsPicture);
}
const problem = (html: string): string => {
  try {
    readPluginPage("a.html", html, types);
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};
const page = (body: string, head = "") => `<!doctype html>\n<html>\n<head>${head}</head>\n<body>\n${body}\n</body>\n</html>`;

describe("filling a page", () => {
  it("fills every text gap, in the text and in attributes", async () => {
    const [post, notes, shelf] = await Promise.all([fill("post"), fill("notes"), fill("shelf")]);
    for (const part of ['alt="Tern"', '<b class="name">Tern</b>', "@tern<", '<p class="text">Maps for long walks</p>', '<b class="none">T</b>', '<p class="from">tern.example</p>', "background: #1f5f78;"]) expect(post).toContain(part);
    for (const part of ["https://tern.example<", "<span>Tern</span>", '<h1 class="title">Tern: maps for long walks</h1>', 'title="Maps for long walks">Draw a walk, share it', 'aria-label="Tern"']) expect(notes).toContain(part);
    expect(shelf).toContain("tern-maps/tern, TypeScript");
    for (const html of [post, notes, shelf]) expect(html).not.toContain("{{");
    // The made-up pages use every gap there is.
    const used = new Set(Object.values(pages).flatMap((html) => [...html.matchAll(/\{\{([a-z]+)\}\}/g)].map((found) => found[1])));
    expect([...TEXT_GAPS, "color"].filter((gap) => !used.has(gap))).toEqual([]);
  });

  it("puts a text in as text, whatever it holds", async () => {
    const name = `<script>a</script> & "b" 'c' {{title}}`;
    const html = await fill("post", { brand: { ...tern, name, about: "<!-- -->" } });
    const shown = "&lt;script&gt;a&lt;/script&gt; &amp; &quot;b&quot; &#39;c&#39; &#123;&#123;title}}";
    expect(html).toContain(`alt="${shown}"`);
    expect(html).toContain(`<b class="name">${shown}</b>`);
    expect(html).not.toMatch(/<script|<!-- -->/);
    const elements = (source: string) => [...source.matchAll(/<[a-z]+/g)].length;
    expect(elements(html)).toBe(elements(pages.post!));
  });

  it.each(["{{draft}}", "@import"])("draws the version and path containing %s", async (name) => {
    const path = `brand/${name}/card.svg`;
    const html = await fill("post", {
      brand: { ...tern, assets: { ...tern.assets, card: { versions: { [name]: path } } } },
      versions: { card: name },
    });
    expect(pathsIn(html)).toContainEqual(["card", path]);
    expect(html).toContain(`&quot;path&quot;:&quot;${path}&quot;`);
    expect(html).toContain(`&quot;version&quot;:&quot;${name}&quot;`);
  });

  it("leaves a gap empty for a text the brand lacks", async () => {
    const html = await fill("post", { brand: { ...wren, domain: undefined, about: undefined }, shown: "card" });
    expect(html).toContain('<p class="from"></p>');
    expect(await fill("notes", { brand: { ...wren, domain: undefined } })).toContain('<p class="address"></p>');
  });

  it("takes the first letter as a person sees it", async () => {
    for (const [name, letter] of [["Été", "É"], ["🧑‍🌾 Farm", "🧑‍🌾"], ["e\u0301te", "e\u0301"]]) expect(await fill("post", { brand: { ...tern, name: name! } })).toContain(`<b class="none">${letter}</b>`);
  });

  it.each(plugin.places.flatMap(({ id }) => (["whole", "close"] as const).flatMap((size) => (["light", "dark"] as const).map((theme) => [id, size, theme] as const))))("writes size and colours on the root of %s, %s, %s", async (id, size, theme) => {
    const html = await fill(id, { size, theme });
    const { shows } = plugin.places.find((place) => place.id === id)!;
    expect(html).toContain(`<html class="${size === "close" ? "close" : "full"} ${theme}" data-shown="${shows[0]}" data-missing="" lang="en">`);
    const badge = theme === "light" || id === "notes" ? "light" : "dark";
    expect(pathsIn(html)).toContainEqual(["badge", `brand/badge-${badge}.svg`]);
    if (shows.includes("card")) expect(pathsIn(html)).toContainEqual(["card", `brand/card-${theme}.svg`]);
  });

  it("keeps a class the root has", async () => {
    const place = plugin.places[0]!;
    for (const [root, wanted] of [['<html lang="en" class="wide">', 'class="wide full light"'], ["<html class=wide lang='en'>", 'class="wide full light"'], ["<html>", 'class="full light"']]) {
      const html = await fill(place.id, { html: page("<p>{{name}}</p>").replace("<html>", root!) });
      expect(html).toContain(`<html ${wanted}`);
      expect(html.match(/class=/g)).toHaveLength(1);
    }
  });

  it("lets a type stand for another only while it is looked at, with its texts and its colour", async () => {
    const looked = await fill("notes", { shown: "code-card" });
    expect(pathsIn(looked)).toEqual([["badge", "brand/badge-light.svg"], ["code-card", "brand/code-card.svg"]]);
    for (const part of ['data-shown="code-card"', "<span>Cove</span>", "https://cove.example/tern-maps/tern<", ">Cove - tern-maps/tern: Maps for long walks<", "solid #334455"]) expect(looked).toContain(part);
    const other = await fill("notes", { shown: "card" });
    expect(pathsIn(other)).toEqual([["badge", "brand/badge-light.svg"], ["card", "brand/card-light.svg"]]);
    expect(other).not.toMatch(/Cove|#334455/);
    expect(pathsIn(await fill("shelf", { shown: "sign", theme: "dark" }))).toEqual([["sign", "brand/sign.svg"]]);
  });

  it("names the types without a picture on the root and puts a see-through one in", async () => {
    const html = await fill("post", { brand: wren });
    expect(html).toContain('data-missing="badge"');
    expect(html).toContain(`src="${NO_PICTURE}" data-asset="badge"`);
    // The card is there, but the type that is looked at has no file.
    expect(await fill("post", { brand: wren, shown: "code-card" })).toContain('data-missing="badge card"');
  });

  it("refuses a colour and a picture that are none, and a type the place does not show", async () => {
    await expect(fill("post", { brand: { ...tern, color: "red;background:url(x)" } })).rejects.toThrow(/colour/);
    const place = plugin.places[0]!;
    await expect(fillPlacePage({ plugin, place, html: pages.post!, brand: tern, shown: "card", theme: "light", size: "whole" }, async () => 'x" onerror="a')).rejects.toThrow(/not a picture/);
    await expect(fill("shelf", { shown: "card" })).rejects.toThrow(/does not show/);
  });

  it.each([0, 1, 2])("fills the other places the same without place %i", async (index) => {
    const fewer = { ...plugin, places: plugin.places.filter((_, at) => at !== index) };
    for (const { id } of fewer.places) expect(await fill(id, { plugin: fewer })).toBe(await fill(id));
  });
});

describe("where a gap may stand", () => {
  it.each([
    ["in a tag", "<p {{name}}>a</p>", "tag"], ["as a tag", "<{{name}}>", "tag"], ["in an unquoted value", "<p title={{name}}>a</p>", "unquoted value of title"], ["in href", '<a href="#{{name}}">a</a>', "in href on <a>"],
    ["as a text in style", '<p style="color:{{name}}">a</p>', "in style on <p>"], ["as a text in styles", "<style>a{color:{{name}}}</style>", "in styles"], ["as a colour outside styles", "<p>{{color}}</p>", "between tags"],
    ["as a colour in alt", '<img alt="{{color}}">', "in alt on <img>"], ["as a picture in the text", "<p>{{asset:card}}</p>", "between tags"], ["as a picture in styles", "<style>a{background:url({{asset:card}})}</style>", "in styles"],
    ["as a part of src", '<img src="a{{asset:card}}">', "in src on <img>"], ["as an unquoted src", "<img src={{asset:card}}>", "unquoted value of src"], ["as the src of something else", '<video src="{{asset:card}}">', "in src on <video>"],
    ["in a class", '<p class="{{name}}">a</p>', "in class on <p>"], ["in a comment", "<!-- {{name}} -->", "in a comment"], ["that nobody knows", "<p>{{surname}}</p>", "no gap {{surname}}"], ["that is not closed", "<p>{{name</p>", "between tags"], ["of an unknown type", '<img src="{{asset:poster}}">', "no asset type poster"],
  ])("refuses one %s, with file and line", (_, body, words) => {
    const message = problem(page(`<p>a</p>\n${body}`));
    expect(message).toContain("a.html, line 6: ");
    expect(message).toContain(words);
  });

  it("takes the gaps where they may stand", () => {
    expect(problem(page('<p title="{{name}}" style="color:{{color}}">{{title}}</p><img src=\'{{asset:card}}\' alt="">', "<style>\na { color: {{color}} }\n@media print { a { color: {{color}}}}\n</style>"))).toBe("");
  });
});

describe("what a page may not hold", () => {
  it.each([
    ["script", "<script>a()</script>"], ["script", '<script nonce="abcdefghijklmnopqrst">a()</script>'], ["script", '<script type="module" src="/@id/@designplane/vite/client"></script>'], ["script", "<ScRiPt\n>a()</sCrIpT>"], ["script", "<svg><script href='#a'/></svg>"], ["svg:script", "<svg:script>"], ["script", "</script>"], ["script", "<script/src=a>"],
    ["link", '<link rel="dns-prefetch" href="//name.example">'], ["link", '<link rel="preconnect" href="#a">'], ["link", '<LINK rel="stylesheet" href="#a">'], ["base", '<base href="#">'], ["iframe", "<iframe></iframe>"], ["object", "<object></object>"], ["embed", "<embed>"], ["form", "<form></form>"], ["form", "<svg><g><FORM></g></svg>"],
    ["http-equiv", '<meta http-equiv="refresh" content="0">'], ["http-equiv", "<META HTTP-EQUIV=refresh>"], ["onerror", '<img alt="" onerror="a()">'], ["onload", '<svg ONLOAD="a()"></svg>'], ["onclick", "<svg><g onclick=a()></g></svg>"],
  ])("refuses %s in %s", (name, body) => {
    const message = problem(page(`\n${body}`));
    expect(message).toMatch(/^a\.html, line 6: /);
    expect(message.toLowerCase()).toContain(name);
  });

  it("refuses link targets and names the element", () => {
    for (const [element, body] of [["a", '<a href="/x">a</a>'], ["a", '<a href="">a</a>'], ["a", "<a href>a</a>"], ["a", '<a href=" #a">a</a>'], ["a", '<a href="&#47;x">a</a>'], ["a", '<svg><a xlink:href="https://name.example">a</a></svg>'], ["a", '<svg><a href="b">a</a></svg>'], ["use", '<svg><use href="b.svg#a"/></svg>'], ["area", '<area HREF="x">']]) {
      expect(problem(page(body!)), body).toMatch(new RegExp(`<${element}> has a link target\\. Links do not work inside a place`));
    }
    expect(problem(page('<a href="#a" ping="/x">a</a>'))).toMatch(/ping on <a>.*Links do not work/);
    expect(problem(page('<svg><a href="#a"><animate attributeName="href" to="/x"/></a></svg>'))).toMatch(/<animate> may not change a link target/);
    expect(problem(page('<svg><defs><pattern id="p"/></defs><rect fill="url(#p)"/><use xlink:href="#p"/></svg><a href="#p">a</a>'))).toBe("");
  });

  it("refuses what loads something", () => {
    for (const body of ['<img src="https://name.example/a.png">', '<img src="a.png">', '<img srcset="a.png 2x">', '<video poster="a.png">', "<style>a{background:url(//name.example/a)}</style>", '<style>@import "a.css";</style>', '<p style="background:url( a.png )">a</p>']) expect(problem(page(body)), body).toMatch(/loads? something/);
    for (const body of ['<img src="data:image/gif;base64,AA">', '<style>a{background:url( "data:image/gif;base64,AA")}</style>']) expect(problem(page(body)), body).toBe("");
  });

  it("refuses what it cannot read for certain", () => {
    for (const body of ["<p a='<b>'>", "<style>a{}<img onerror=a></style>", "<style>a{}", '<title><p a="</title><script>"></title>', "<p\u00a0onclick=a>", '<p a="b"onclick="c">', "<p/onclick=a>", "a < b", "<p", "<![CDATA[<p>]]>", "<!--><p onclick=a>-->", "<!-- <b> -->", "<?xml ?>", "<scr\0ipt>"]) expect(problem(page(body)), body).toMatch(/^a\.html, line \d+: /);
    expect(problem("<p>a</p>")).toMatch(/expected an <html> element/);
  });

  it("lets the made-up pages and a charset pass", () => {
    for (const { id, page: file } of plugin.places) expect(() => readPluginPage(file, pages[id]!, types)).not.toThrow();
    expect(problem(page("<!-- a > b --><p>a &lt; b</p><br/>", '<meta charset="utf-8">'))).toBe("");
  });

  it("checks the filled page too, and a brand's texts never trigger it", async () => {
    // A gap that passes and a text that would be refused if it stood in the page as it is.
    for (const name of ["<script>", "<img onerror=a>", '" onerror="a', "{{asset:card}}", "javascript:a", "{{"]) await expect(fill("post", { brand: { ...tern, name } })).resolves.toContain("</html>");
    // A picture's address is the only thing that goes in unescaped. One that lies about itself is found on the filled page or before.
    await expect(fill("post", { html: page("<p onclick=a>") })).rejects.toThrow(/post\.html, line 5/);
    expect(() => readPluginPage("post.html", "<html class=\"full\"><p onclick=\"a\">", types)).toThrow(/onclick/);
  });
});

it("refuses a gap in the root attributes during plugin page validation", () => {
  expect(() => readPluginPage("test.html", '<html style="--accent: {{color}}"></html>', types)).toThrow(/root element.*Designplane/);
});

describe("the project's pictures", () => {
  let root: string;
  let outside: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "designplane-pictures-")));
    outside = await realpath(await mkdtemp(join(tmpdir(), "designplane-pictures-outside-")));
    await mkdir(join(root, "brand"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it("are read as data, by what they hold and not by their name", async () => {
    const files: [string, string | Buffer][] = [["png", Buffer.from("\x89PNG\r\n\x1a\nrest", "latin1")], ["jpeg", Buffer.from("\xff\xd8\xff\xe0", "latin1")], ["x-icon", Buffer.from("\0\0\x01\0\x01", "latin1")], ["svg+xml", '<?xml version="1.0"?>\n<!-- a -->\n<svg xmlns="http://www.w3.org/2000/svg"/>']];
    for (const [type, data] of files) {
      await writeFile(join(root, "brand/a"), data);
      expect(await readProjectPicture(root, "brand/a")).toBe(`data:image/${type};base64,${Buffer.from(data).toString("base64")}`);
    }
  });

  it("accepts an SVG doctype with an internal subset", async () => {
    await writeFile(join(root, "brand/art.svg"), '<!DOCTYPE svg [<!ENTITY brand "Tern">]><svg viewBox="0 0 48 48"/>');
    expect(await readProjectPicture(root, "brand/art.svg")).toMatch(/^data:image\/svg\+xml;/);
  });

  it("classifies a file with many leading comments promptly", async () => {
    await writeFile(join(root, "brand/art.svg"), "<!-- note -->".repeat(25) + "<html>");
    const start = performance.now();
    await expect(readProjectPicture(root, "brand/art.svg")).rejects.toThrow(/is not a picture/);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("treats the project's protected folders as outside the picture library", async () => {
    const data = join(root, ".designplane");
    await mkdir(data);
    await writeFile(join(data, "test.svg"), "<svg viewBox='0 0 1 1'/>");
    await symlink(data, join(root, "pictures"), "junction");
    await expect(readProjectPicture(root, "pictures/test.svg")).rejects.toThrow(/protected/);
  });

  it("are refused when they are something else, are not there or have become a link out of the project", async () => {
    await writeFile(join(root, "brand/a.png"), "<html><svg></svg></html>");
    await expect(readProjectPicture(root, "brand/a.png")).rejects.toThrow(/"brand\/a\.png" is not a picture/);
    await expect(readProjectPicture(root, "brand/b.png")).rejects.toThrow(/is not there/);
    await expect(readProjectPicture(root, "brand")).rejects.toThrow(/is not a file/);
    await writeFile(join(outside, "a.svg"), "<svg/>");
    await symlink(join(outside, "a.svg"), join(root, "brand/c.svg"));
    await expect(readProjectPicture(root, "brand/c.svg")).rejects.toThrow(/leaves the project through a symbolic link/);
  });
});

it("the rules allow a plugin's page no script, and the page around it only those with the one-time code", () => {
  const rules = pageRules("abcdefghijklmnop");
  expect(rules.plugin).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'");
  expect(rules.outer.split("; ").sort()).toEqual(["base-uri 'none'", "connect-src 'self'", "default-src 'none'", "form-action 'none'", "frame-src 'self'", "img-src data: blob:", "script-src 'nonce-abcdefghijklmnop'", "style-src 'unsafe-inline'"]);
  for (const nonce of ["", "short", "abcdefghijklmnop'; script-src *"]) expect(() => pageRules(nonce)).toThrow();
});
