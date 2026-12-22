import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { composite, contrast, PAIRS } from "./contrast";
import { dark, light, topLevelRules } from "./tokens";

const SRC = join(import.meta.dirname, "..");

// All 148 CSS Color 4 named colours (transparent and currentColor follow the theme).
const NAMED_LIST = [
  "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure",
  "beige", "bisque", "black", "blanchedalmond", "blue", "blueviolet", "brown", "burlywood",
  "cadetblue", "chartreuse", "chocolate", "coral", "cornflowerblue", "cornsilk", "crimson", "cyan",
  "darkblue", "darkcyan", "darkgoldenrod", "darkgray", "darkgreen", "darkgrey", "darkkhaki", "darkmagenta",
  "darkolivegreen", "darkorange", "darkorchid", "darkred", "darksalmon", "darkseagreen", "darkslateblue",
  "darkslategray", "darkslategrey", "darkturquoise", "darkviolet", "deeppink", "deepskyblue", "dimgray",
  "dimgrey", "dodgerblue",
  "firebrick", "floralwhite", "forestgreen", "fuchsia",
  "gainsboro", "ghostwhite", "gold", "goldenrod", "gray", "green", "greenyellow", "grey",
  "honeydew", "hotpink",
  "indianred", "indigo", "ivory",
  "khaki",
  "lavender", "lavenderblush", "lawngreen", "lemonchiffon", "lightblue", "lightcoral", "lightcyan",
  "lightgoldenrodyellow", "lightgray", "lightgreen", "lightgrey", "lightpink", "lightsalmon", "lightseagreen",
  "lightskyblue", "lightslategray", "lightslategrey", "lightsteelblue", "lightyellow", "lime", "limegreen", "linen",
  "magenta", "maroon", "mediumaquamarine", "mediumblue", "mediumorchid", "mediumpurple", "mediumseagreen",
  "mediumslateblue", "mediumspringgreen", "mediumturquoise", "mediumvioletred", "midnightblue", "mintcream",
  "mistyrose", "moccasin",
  "navajowhite", "navy",
  "oldlace", "olive", "olivedrab", "orange", "orangered", "orchid",
  "palegoldenrod", "palegreen", "paleturquoise", "palevioletred", "papayawhip", "peachpuff", "peru", "pink",
  "plum", "powderblue", "purple",
  "rebeccapurple", "red", "rosybrown", "royalblue",
  "saddlebrown", "salmon", "sandybrown", "seagreen", "seashell", "sienna", "silver", "skyblue", "slateblue",
  "slategray", "slategrey", "snow", "springgreen", "steelblue",
  "tan", "teal", "thistle", "tomato", "turquoise",
  "violet",
  "wheat", "white", "whitesmoke",
  "yellow", "yellowgreen",
] as const;

const NAMED = NAMED_LIST.join("|");
const HEX = String.raw`(?<![&\w-])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![\w-])`;
// Functional colour literals (allowing signed numbers, `none`, `calc(...)` and multiline args); `from var(--x)` derives from a token.
const FUNC = String.raw`\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(\s*(?:[+-]?(?:\d|\.\d)|none\b|calc\()(?:[^()]*|\([^()]*\))*\)`;
const COLOR_FN = String.raw`\bcolor\(\s*(?!from\b)(?:--)?[a-z][a-z0-9-]*(?:[^()]*|\([^()]*\))*\)`;
const NAMED_IN_CSS = String.raw`(?<![\w-#.])(?:${NAMED})(?![\w-(])`;
const CSS_VALUE_LITERAL = new RegExp([HEX, FUNC, COLOR_FN, NAMED_IN_CSS].join("|"), "gi");
const EXPLICIT_COLOR_LITERAL = new RegExp([HEX, FUNC, COLOR_FN].join("|"), "gi");
const EXACT_NAMED = new RegExp(`^(?:${NAMED})$`, "i");
const NON_COLOR_CSS_PROPS = new Set(["content", "font-family", "font", "grid-template-areas", "animation-name", "counter-reset", "counter-increment"]);
const COLOR_ATTRS = new Set(["fill", "stroke", "color", "bgcolor", "stop-color", "flood-color", "lighting-color"]);

type SourceKind = "css" | "svelte" | "ts";

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, " ");
}

function stripUrls(text: string): string {
  return text.replace(/\burl\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\)/gi, " ");
}

function stripQuotedStrings(text: string): string {
  return text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ");
}

function scanCssValue(value: string): string[] {
  const cleaned = stripQuotedStrings(stripUrls(stripCssComments(value)));
  return [...cleaned.matchAll(CSS_VALUE_LITERAL)].map((m) => m[0]);
}

function splitDeclarations(body: string): Array<{ prop: string; value: string }> {
  const decls: Array<{ prop: string; value: string }> = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  const push = (chunk: string) => {
    const colon = chunk.indexOf(":");
    if (colon === -1) return;
    const prop = chunk.slice(0, colon).trim().toLowerCase();
    const value = chunk.slice(colon + 1).trim();
    if (prop && value) decls.push({ prop, value });
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < body.length) i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === ";" && depth === 0) {
      push(body.slice(start, i));
      start = i + 1;
    }
  }
  push(body.slice(start));
  return decls;
}

function scanCssDeclarationList(text: string): string[] {
  const hits: string[] = [];
  for (const { prop, value } of splitDeclarations(stripCssComments(text))) {
    if (NON_COLOR_CSS_PROPS.has(prop)) continue;
    hits.push(...scanCssValue(value));
  }
  return hits;
}

function scanCss(css: string): string[] {
  const clean = stripCssComments(css);
  if (!clean.includes("{")) return scanCssDeclarationList(clean);
  const hits: string[] = [];
  let quote: string | null = null;
  const buffers: string[] = [];
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (quote) {
      if (buffers.length > 0) buffers[buffers.length - 1] += ch;
      if (ch === "\\" && i + 1 < clean.length) {
        i++;
        if (buffers.length > 0) buffers[buffers.length - 1] += clean[i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      if (buffers.length > 0) buffers[buffers.length - 1] += ch;
    } else if (ch === "{") {
      if (buffers.length > 0) {
        // Drop the nested selector text since the last declaration terminator.
        const prev = buffers[buffers.length - 1]!;
        const semi = prev.lastIndexOf(";");
        buffers[buffers.length - 1] = semi === -1 ? "" : prev.slice(0, semi + 1);
      }
      buffers.push("");
    } else if (ch === "}" && buffers.length > 0) {
      hits.push(...scanCssDeclarationList(buffers.pop()!));
    } else if (buffers.length > 0) {
      buffers[buffers.length - 1] += ch;
    }
  }
  return hits;
}

/** Extracts string and template-chunk contents from JS/TS source, skipping comments and regex literals. */
function scriptStrings(code: string): string[] {
  const out: string[] = [];
  let prevToken = "";
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      const nl = code.indexOf("\n", i + 2);
      i = nl === -1 ? code.length : nl;
    } else if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 1;
    } else if (ch === "/" && (prevToken === "" || /[=([,:;!&|?{}~^+\-*%<>]/.test(prevToken))) {
      // Skip regex literal so quotes inside `/.../` never start a false string.
      let inClass = false;
      i++;
      for (; i < code.length; i++) {
        const rc = code[i]!;
        if (rc === "\\" && i + 1 < code.length) i++;
        else if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) break;
        else if (rc === "\n") break;
      }
      prevToken = "/";
    } else if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let buf = "";
      i++;
      for (; i < code.length; i++) {
        const c = code[i]!;
        if (c === "\\" && i + 1 < code.length) {
          buf += code[i + 1]!;
          i++;
        } else if (quote === "`" && c === "$" && code[i + 1] === "{") {
          out.push(buf);
          buf = "";
          // Step over the interpolated expression; inner strings are scanned recursively below.
          let depth = 1;
          let innerQuote: string | null = null;
          const exprStart = i + 2;
          i += 2;
          for (; i < code.length && depth > 0; i++) {
            const ec = code[i]!;
            if (innerQuote) {
              if (ec === "\\" && i + 1 < code.length) i++;
              else if (ec === innerQuote) innerQuote = null;
            } else if (ec === '"' || ec === "'" || ec === "`") {
              innerQuote = ec;
            } else if (ec === "{") {
              depth++;
            } else if (ec === "}") {
              depth--;
            }
          }
          out.push(...scriptStrings(code.slice(exprStart, i - 1)));
          i--;
        } else if (c === quote) {
          break;
        } else {
          buf += c;
        }
      }
      out.push(buf);
      prevToken = quote;
    } else if (!/\s/.test(ch)) {
      prevToken = ch;
    }
  }
  return out;
}

function scanScriptString(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  // Skip URLs, protocol links (e.g. `r:report#face`) and hash routes (`#/review`).
  if (/^(?:(?:https?|mailto|tel|data|blob|file|vscode|cursor|r):|\/\/|#\/)/i.test(trimmed)) return [];
  if (EXACT_NAMED.test(trimmed)) return [trimmed];
  // A string that holds inline CSS declarations (e.g. `"color: red"`).
  if (/^[a-z-]+\s*:/i.test(trimmed)) return scanCssDeclarationList(trimmed);
  const cleaned = stripUrls(value);
  return [...cleaned.matchAll(EXPLICIT_COLOR_LITERAL)].map((m) => m[0]);
}

function scanTs(code: string): string[] {
  return scriptStrings(code).flatMap(scanScriptString);
}

function scanSvelteStyleAttr(value: string): string[] {
  const hits: string[] = [];
  // Split out `{...}` Svelte expressions so `style="color: {ok ? '#fff' : 'red'}"` scans both parts.
  let staticPart = "";
  let i = 0;
  while (i < value.length) {
    if (value[i] === "{") {
      let depth = 1;
      const start = i + 1;
      i++;
      while (i < value.length && depth > 0) {
        if (value[i] === "{") depth++;
        else if (value[i] === "}") depth--;
        i++;
      }
      hits.push(...scanTs(value.slice(start, i - 1)));
      staticPart += " var(--expr) ";
    } else {
      staticPart += value[i]!;
      i++;
    }
  }
  hits.push(...scanCssDeclarationList(staticPart));
  return hits;
}

function scanSvelte(source: string): string[] {
  const hits: string[] = [];
  const withoutBlocks = source
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, css: string) => {
      hits.push(...scanCss(css));
      return " ";
    })
    .replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, (_, code: string) => {
      hits.push(...scanTs(code));
      return " ";
    });

  // Inline `style="..."` / `style='...'` attributes.
  for (const m of withoutBlocks.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    hits.push(...scanSvelteStyleAttr(m[1] ?? m[2] ?? ""));
  }
  // Svelte `style:prop=...` directives.
  for (const m of withoutBlocks.matchAll(/\bstyle:([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/gi)) {
    const prop = m[1]!.toLowerCase();
    if (NON_COLOR_CSS_PROPS.has(prop)) continue;
    if (m[4] !== undefined) hits.push(...scanTs(m[4]));
    else hits.push(...scanCssValue(m[2] ?? m[3] ?? ""));
  }
  // HTML/SVG colour-bearing attributes (`fill="white"`, `stroke={cond ? "#fff" : "black"}`).
  for (const m of withoutBlocks.matchAll(/(?<![\w:-])([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/gi)) {
    const attr = m[1]!.toLowerCase();
    if (!COLOR_ATTRS.has(attr)) continue;
    if (m[4] !== undefined) hits.push(...scanTs(m[4]));
    else hits.push(...scanCssValue(m[2] ?? m[3] ?? ""));
  }
  return hits;
}

/** The colour literals in source text, ignoring comments, URLs and non-colour markup. */
export function colourLiterals(text: string, kind?: SourceKind): string[] {
  if (kind === "css") return scanCss(text);
  if (kind === "svelte") return scanSvelte(text);
  if (kind === "ts") return scanTs(text);
  if (/<!--|<[a-z]/i.test(text)) return scanSvelte(text);
  if (/^\s*(?:\/\/|const\b|let\b|var\b|function\b|return\b|import\b|export\b)/m.test(text)) return scanTs(text);
  return scanCss(text);
}

function sourceKind(file: string): SourceKind {
  const ext = extname(file);
  if (ext === ".css") return "css";
  if (ext === ".svelte") return "svelte";
  return "ts";
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(svelte|css|ts)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

/** Parses exact `property: value` declarations from a CSS rule body (never matching property substrings). */
export function ruleDeclarations(css: string, selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  const target = selector.replace(/\s+/g, " ").trim();
  for (const rule of topLevelRules(stripCssComments(css))) {
    const selectors = rule.selector.split(",").map((s) => s.replace(/\s+/g, " ").trim());
    if (!selectors.includes(target)) continue;
    for (const { prop, value } of splitDeclarations(rule.body)) out[prop] = value;
  }
  return out;
}

function extractStyle(svelte: string): string {
  const match = svelte.match(/<style\b[^>]*>([\s\S]*?)<\/style>/i);
  if (!match) throw new Error("Expected a <style> block");
  return match[1]!;
}

describe("Diffpanel colour literals", () => {
  it("has no colour literal in web/src outside app.css", () => {
    // src/theme reads colours out of app.css to test them; it draws nothing.
    const found = sources(SRC)
      .map((file) => relative(SRC, file))
      .filter((file) => file !== "app.css" && !file.startsWith("theme/"))
      .flatMap((file) => colourLiterals(readFileSync(join(SRC, file), "utf8"), sourceKind(file)).map((hit) => `${file}: ${hit}`));
    expect(found).toEqual([]);
  });

  it("finds the literals it is meant to", () => {
    expect(colourLiterals("a { color: #fff; }")).toEqual(["#fff"]);
    expect(colourLiterals("a { background: rgb(0 0 0 / .2); }")).toEqual(["rgb(0 0 0 / .2)"]);
    expect(colourLiterals("a { background: rgb(\n  15 20 30 / .28\n); }")).toEqual(["rgb(\n  15 20 30 / .28\n)"]);
    expect(colourLiterals("a { box-shadow: 0 1px 2px rgba(15, 20, 30, .12); }")).toEqual(["rgba(15, 20, 30, .12)"]);
    expect(colourLiterals("a { border: 1px solid hsl(-20 80% 55%); }")).toEqual(["hsl(-20 80% 55%)"]);
    expect(colourLiterals("a { color: color(srgb 1 1 1); }")).toEqual(["color(srgb 1 1 1)"]);
    expect(colourLiterals("a { color: color(display-p3 1 0 .5); }")).toEqual(["color(display-p3 1 0 .5)"]);
    expect(colourLiterals("a { color: white; }")).toEqual(["white"]);
    expect(colourLiterals("a { --accent: rebeccapurple; }")).toEqual(["rebeccapurple"]);
    expect(colourLiterals("a { color: whitesmoke; background: lightgray; }")).toEqual(["whitesmoke", "lightgray"]);
    expect(colourLiterals("a { border: white 1px solid }")).toEqual(["white"]);
    expect(colourLiterals("a { box-shadow: inset black 0 1px 2px; }")).toEqual(["black"]);
    expect(colourLiterals("a { background: color-mix(in srgb, black 20%, var(--k)); }")).toEqual(["black"]);
    expect(colourLiterals("a { background: linear-gradient(red 0%, var(--dp-bg)); }")).toEqual(["red"]);
    expect(colourLiterals("a { color: var(--dp-fg, black); }")).toEqual(["black"]);
    expect(colourLiterals('<path fill="white" />')).toEqual(["white"]);
    expect(colourLiterals('<p style="color: red">Hi</p>')).toEqual(["red"]);
    expect(colourLiterals('const c = "white"; const s = "color: red";', "ts")).toEqual(["white", "red"]);
    expect(colourLiterals("const re = /'/; const c = \"#fff\";", "ts")).toEqual(["#fff"]);
    expect(colourLiterals("@media (min-width: 600px) { .a:hover { color: #fff; } }")).toEqual(["#fff"]);
  });

  it("leaves tokens, derived colours, comments, URLs and non-colour text alone", () => {
    expect(colourLiterals("a { color: var(--dp-on-fill); white-space: nowrap; }")).toEqual([]);
    expect(colourLiterals("a { background: rgb(from var(--k-text) calc(r * .8) calc(g * .8) calc(b * .8)); }")).toEqual([]);
    expect(colourLiterals("a { color: color(from var(--dp-ok) srgb r g b / .5); }")).toEqual([]);
    expect(colourLiterals("a { transform: rotate(tan(45deg)); }")).toEqual([]);
    expect(colourLiterals("/* white labels at #fff */ <!-- black -->")).toEqual([]);
    expect(colourLiterals("// see #172 and #fff\nconst ok = true;", "ts")).toEqual([]);
    expect(colourLiterals('const u = "https://example.com/#face"; const r = "r:report#beef";', "ts")).toEqual([]);
    expect(colourLiterals("a { color: transparent; border-color: currentColor; fill: none; }")).toEqual([]);
    expect(colourLiterals('<a href="#face">Needs a red flag &#8230;</a>')).toEqual([]);
    expect(colourLiterals('<path fill="url(#fade)" />')).toEqual([]);
  });
});

describe("Diffpanel chosen decision buttons and dialog backdrop", () => {
  const appCss = readFileSync(join(SRC, "app.css"), "utf8");
  const decisionBar = readFileSync(join(SRC, "review/DecisionBar.svelte"), "utf8");
  const decisionBarStyle = extractStyle(decisionBar);
  const KIND_CLASSES = [".k-accept", ".k-reject", ".k-later", ".k-custom"] as const;

  const resolveVar = (value: string | undefined, context: string): string => {
    const match = value?.match(/^var\((--dp-[\w-]+)\)$/);
    if (!match) throw new Error(`Expected a --dp-* token for ${context}, got ${String(value)}`);
    return match[1]!;
  };

  it("reads exact properties without confusing border-color for color", () => {
    const mutated = ruleDeclarations(".act.chosen { background: var(--k-text); border-color: var(--dp-on-fill); color: var(--k-text); }", ".act.chosen");
    expect(mutated["color"]).toBe("var(--k-text)");
    expect(mutated["color"]).not.toBe("var(--dp-on-fill)");
  });

  it("fills a chosen button with the kind's text colour and labels it with the on-fill colour", () => {
    expect(decisionBar).toMatch(/class="act k-\{action\.kind\}"/);
    const chosen = ruleDeclarations(decisionBarStyle, ".act.chosen");
    expect(chosen["background"]).toBe("var(--k-text)");
    expect(chosen["border-color"]).toBe("var(--k-text)");
    expect(chosen["color"]).toBe("var(--dp-on-fill)");

    const badge = ruleDeclarations(decisionBarStyle, ".chosen .recmark");
    expect(badge["background"]).toBe("var(--k-wash)");
    expect(badge["color"]).toBe("var(--dp-on-fill)");
  });

  for (const [scheme, tokens] of [["light", light], ["dark", dark]] as const) {
    it(`gives the label and recommended badge 4.5:1 on every kind's fill in ${scheme}`, () => {
      const chosen = ruleDeclarations(decisionBarStyle, ".act.chosen");
      const fgToken = resolveVar(chosen["color"], ".act.chosen color");
      const badge = ruleDeclarations(decisionBarStyle, ".chosen .recmark");
      const badgeFgToken = resolveVar(badge["color"], ".chosen .recmark color");

      for (const cls of KIND_CLASSES) {
        const decl = ruleDeclarations(appCss, cls);
        const kindFill = resolveVar(decl["--k-text"], `${cls} --k-text`);
        const wash = decl["--k-wash"];
        expect(wash, `${cls} --k-wash`).toBeDefined();

        expect(PAIRS.some(([fg, bg, min]) => fg === fgToken && bg === kindFill && min >= 4.5), cls).toBe(true);
        expect(contrast(tokens, fgToken, kindFill), `${cls} button`).toBeGreaterThanOrEqual(4.5);

        const badgeBg = composite({ ...tokens, "--wash": wash! }, "--wash", kindFill);
        expect(contrast({ ...tokens, "--badge-bg": badgeBg }, badgeFgToken, "--badge-bg"), `${cls} badge`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  it("mirrors --dp-scrim directly on dialog::backdrop for both schemes", () => {
    const settingsStyle = extractStyle(readFileSync(join(SRC, "settings/Settings.svelte"), "utf8"));
    expect(ruleDeclarations(settingsStyle, "dialog::backdrop")["background"]).toBe("var(--dp-scrim)");
    expect(ruleDeclarations(appCss, "dialog::backdrop")["--dp-scrim"]).toBe(light["--dp-scrim"]);
    expect(ruleDeclarations(appCss, ':root[data-theme="dark"] dialog::backdrop')["--dp-scrim"]).toBe(dark["--dp-scrim"]);
  });
});
