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
const HEX_RE = /(?<![&\w-])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![\w-])/g;
const COLOR_FN_OPEN = /\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/gi;
const NAMED_IN_CSS_RE = new RegExp(String.raw`(?<![\w-#.])(?:${NAMED})(?![\w-(])`, "gi");
const EXACT_NAMED = new RegExp(`^(?:${NAMED})$`, "i");
const NON_COLOR_CSS_PROPS = new Set(["content", "font-family", "font", "grid-template-areas", "animation-name", "counter-reset", "counter-increment"]);
const COLOR_ATTRS = new Set(["fill", "stroke", "color", "bgcolor", "stop-color", "flood-color", "lighting-color"]);
const CSS_DECL_COLOR_PROP = /^(?:--[\w-]+|color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left))?(?:-color)?|outline(?:-color)?|box-shadow|text-shadow|fill|stroke|accent-color|caret-color|text-decoration-color|column-rule-color|stop-color|flood-color|lighting-color)\s*:/i;
const TS_COLOR_CONTEXT = /(?:(?:\.style\.(?!content\b|fontFamily\b|font\b|gridTemplateAreas\b|animationName\b)[a-zA-Z]+|\.style\[["'][^"']+["']\]|\b(?:fillStyle|strokeStyle|fill|stroke|color|colour|background|backgroundColor|borderColor|outlineColor|accentColor|caretColor|stopColor|floodColor|lightingColor|bg|fg|scrim|shadow|tint|wash))\s*[:=]|\bsetProperty\(\s*["'](?:--[\w-]+|[^"']*color[^"']*|background|border|outline|fill|stroke|box-shadow)["']\s*,|\bsetAttribute\(\s*["'](?:fill|stroke|color|bgcolor|stop-color|flood-color|lighting-color|style)["']\s*,)/i;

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

/** Linear-time balanced-parenthesis scan for CSS functional colour literals (avoids regex backtracking). */
function findFunctionalColours(text: string): Array<{ start: number; end: number; value: string }> {
  const closeAt = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") stack.push(i);
    else if (ch === ")" && stack.length > 0) closeAt.set(stack.pop()!, i);
  }
  const hits: Array<{ start: number; end: number; value: string }> = [];
  let minStart = 0;
  for (const m of text.matchAll(COLOR_FN_OPEN)) {
    const start = m.index;
    if (start < minStart) continue;
    const open = start + m[0].length - 1;
    const close = closeAt.get(open);
    if (close === undefined) continue;
    const name = m[1]!.toLowerCase();
    const args = text.slice(open + 1, close).trim();
    const isLiteral = name === "color"
      ? /^(?!from\b)(?:--)?[a-z][a-z0-9-]*\b/i.test(args)
      : /^(?:[+-]?(?:\d|\.\d)|none\b|calc\()/i.test(args);
    if (isLiteral) {
      hits.push({ start, end: close + 1, value: text.slice(start, close + 1) });
      minStart = close + 1;
    }
  }
  return hits;
}

function findExplicitColours(text: string): string[] {
  const fns = findFunctionalColours(text);
  const hits: Array<{ start: number; value: string }> = fns.map(({ start, value }) => ({ start, value }));
  for (const m of text.matchAll(HEX_RE)) {
    const start = m.index;
    if (!fns.some((fn) => start >= fn.start && start < fn.end)) hits.push({ start, value: m[0] });
  }
  return hits.sort((a, b) => a.start - b.start).map((h) => h.value);
}

function scanCssValue(value: string): string[] {
  const cleaned = stripQuotedStrings(stripUrls(stripCssComments(value)));
  const fns = findFunctionalColours(cleaned);
  const hits: Array<{ start: number; value: string }> = fns.map(({ start, value: v }) => ({ start, value: v }));
  const insideFn = (idx: number) => fns.some((fn) => idx >= fn.start && idx < fn.end);
  for (const m of cleaned.matchAll(HEX_RE)) {
    if (!insideFn(m.index)) hits.push({ start: m.index, value: m[0] });
  }
  for (const m of cleaned.matchAll(NAMED_IN_CSS_RE)) {
    if (!insideFn(m.index)) hits.push({ start: m.index, value: m[0] });
  }
  return hits.sort((a, b) => a.start - b.start).map((h) => h.value);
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

/** Finds the closing `}` for the `{` at `open`, respecting nested braces, strings, templates and comments. */
function findBalancedBrace(text: string, open: number): number {
  let depth = 1;
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? text.length : nl;
    } else if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i++;
      for (; i < text.length; i++) {
        const c = text[i]!;
        if (c === "\\" && i + 1 < text.length) {
          i++;
        } else if (quote === "`" && c === "$" && text[i + 1] === "{") {
          const end = findBalancedBrace(text, i + 1);
          i = end === -1 ? text.length : end;
        } else if (c === quote) {
          break;
        }
      }
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function hasColorContextPrefix(code: string, start: number): boolean {
  // Inspect the current statement/entry prefix back to the nearest terminator or opening brace.
  let bound = Math.max(0, start - 160);
  for (let i = start - 1; i >= bound; i--) {
    const ch = code[i];
    if (ch === ";" || ch === "\n" || ch === "{") {
      bound = i + 1;
      break;
    }
  }
  const prefix = code.slice(bound, start).replace(/\/\*[\s\S]*?\*\//g, " ");
  return TS_COLOR_CONTEXT.test(prefix);
}

/** Extracts string/template chunks from JS/TS source with whether each sits in a colour-bearing context. */
function scriptStrings(code: string, inheritedColorContext: boolean): Array<{ value: string; colorContext: boolean }> {
  const out: Array<{ value: string; colorContext: boolean }> = [];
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
      const colorContext = inheritedColorContext || hasColorContextPrefix(code, i);
      let buf = "";
      i++;
      for (; i < code.length; i++) {
        const c = code[i]!;
        if (c === "\\" && i + 1 < code.length) {
          buf += code[i + 1]!;
          i++;
        } else if (quote === "`" && c === "$" && code[i + 1] === "{") {
          out.push({ value: buf, colorContext });
          buf = "";
          const close = findBalancedBrace(code, i + 1);
          const expr = code.slice(i + 2, close === -1 ? code.length : close);
          out.push(...scriptStrings(expr, colorContext));
          i = close === -1 ? code.length : close;
        } else if (c === quote) {
          break;
        } else {
          buf += c;
        }
      }
      out.push({ value: buf, colorContext });
      prevToken = quote;
    } else if (!/\s/.test(ch)) {
      prevToken = ch;
    }
  }
  return out;
}

function scanScriptString(value: string, colorContext: boolean): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  // Skip URLs, protocol links (e.g. `r:report#face`) and hash routes (`#/review`).
  if (/^(?:(?:https?|mailto|tel|data|blob|file|vscode|cursor|r):|\/\/|#\/)/i.test(trimmed)) return [];
  if (colorContext) {
    if (EXACT_NAMED.test(trimmed)) return [trimmed];
    if (/^[a-z-]+\s*:/i.test(trimmed)) return scanCssDeclarationList(trimmed);
    return scanCssValue(value);
  }
  if (CSS_DECL_COLOR_PROP.test(trimmed)) return scanCssDeclarationList(trimmed);
  return findExplicitColours(stripUrls(value));
}

function scanTs(code: string, colorContext = false): string[] {
  return scriptStrings(code, colorContext).flatMap(({ value, colorContext: ctx }) => scanScriptString(value, ctx));
}

/** Splits `{...}` Svelte expressions out of a quoted attribute value, scanning each expression and returning static text. */
function scanQuotedSvelteAttr(value: string, colorContext: boolean): { exprHits: string[]; staticText: string } {
  const exprHits: string[] = [];
  let staticText = "";
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "{") {
      const close = findBalancedBrace(value, i);
      const expr = value.slice(i + 1, close === -1 ? value.length : close);
      exprHits.push(...scanTs(expr, colorContext));
      staticText += " var(--expr) ";
      i = close === -1 ? value.length : close;
    } else {
      staticText += value[i]!;
    }
  }
  return { exprHits, staticText };
}

function scanSvelteTag(markup: string, start: number, hits: string[]): number {
  let i = start + 1;
  // Skip tag name.
  while (i < markup.length && /[\w:.-]/.test(markup[i]!)) i++;
  while (i < markup.length) {
    while (i < markup.length && /\s/.test(markup[i]!)) i++;
    if (i >= markup.length) return i;
    if (markup[i] === ">") return i;
    if (markup[i] === "/" && markup[i + 1] === ">") return i + 1;
    if (markup[i] === "{") {
      const close = findBalancedBrace(markup, i);
      const expr = markup.slice(i + 1, close === -1 ? markup.length : close);
      hits.push(...scanTs(expr, false));
      i = close === -1 ? markup.length : close + 1;
      continue;
    }
    const nameStart = i;
    while (i < markup.length && !/[\s=/>]/.test(markup[i]!)) i++;
    const rawName = markup.slice(nameStart, i);
    const name = rawName.toLowerCase();
    while (i < markup.length && /\s/.test(markup[i]!)) i++;
    if (markup[i] !== "=") continue;
    i++;
    while (i < markup.length && /\s/.test(markup[i]!)) i++;

    const isStyleAttr = name === "style";
    const styleProp = name.startsWith("style:") ? name.slice(6).split("|")[0]! : null;
    const isStyleDirective = styleProp !== null && !NON_COLOR_CSS_PROPS.has(styleProp);
    const isColorAttr = COLOR_ATTRS.has(name);
    const colorContext = isStyleAttr || isStyleDirective || isColorAttr;

    if (markup[i] === "{") {
      const close = findBalancedBrace(markup, i);
      const expr = markup.slice(i + 1, close === -1 ? markup.length : close);
      hits.push(...scanTs(expr, colorContext));
      i = close === -1 ? markup.length : close + 1;
    } else if (markup[i] === '"' || markup[i] === "'") {
      const quote = markup[i]!;
      const valStart = i + 1;
      i++;
      while (i < markup.length && markup[i] !== quote) {
        if (markup[i] === "{") {
          const close = findBalancedBrace(markup, i);
          i = close === -1 ? markup.length : close + 1;
        } else {
          i++;
        }
      }
      const val = markup.slice(valStart, i);
      if (i < markup.length) i++;
      const { exprHits, staticText } = scanQuotedSvelteAttr(val, colorContext);
      hits.push(...exprHits);
      if (isStyleAttr) hits.push(...scanCssDeclarationList(staticText));
      else if (isStyleDirective || isColorAttr) hits.push(...scanCssValue(staticText));
    } else {
      const valStart = i;
      while (i < markup.length && !/[\s/>]/.test(markup[i]!)) i++;
      const val = markup.slice(valStart, i);
      if (isStyleAttr) hits.push(...scanCssDeclarationList(val));
      else if (isStyleDirective || isColorAttr) hits.push(...scanCssValue(val));
    }
  }
  return i;
}

/** Walks a Svelte/HTML document once without HTML-filtering regexes, extracting `<style>` and `<script>` bodies. */
function splitSvelteBlocks(source: string): { markup: string; styles: string[]; scripts: string[] } {
  const lower = source.toLowerCase();
  const styles: string[] = [];
  const scripts: string[] = [];
  let markup = "";
  let i = 0;

  while (i < source.length) {
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i + 4);
      markup += " ";
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    if (source[i] === "<") {
      const tag = lower.startsWith("<style", i) ? "style" : lower.startsWith("<script", i) ? "script" : null;
      const afterName = tag ? source[i + 1 + tag.length] : undefined;
      if (tag && (afterName === ">" || afterName === "/" || (afterName !== undefined && /\s/.test(afterName)))) {
        let openEnd = i + 1 + tag.length;
        let quote: string | null = null;
        while (openEnd < source.length) {
          const ch = source[openEnd]!;
          if (quote) {
            if (ch === quote) quote = null;
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === ">") {
            break;
          }
          openEnd++;
        }
        if (openEnd >= source.length) break;
        if (source[openEnd - 1] === "/") {
          markup += " ";
          i = openEnd + 1;
          continue;
        }
        const bodyStart = openEnd + 1;
        const closeNeedle = `</${tag}`;
        let searchFrom = bodyStart;
        let closeStart = -1;
        let closeEnd = -1;
        while (searchFrom < source.length) {
          const idx = lower.indexOf(closeNeedle, searchFrom);
          if (idx === -1) break;
          const afterClose = source[idx + closeNeedle.length];
          if (afterClose === ">" || (afterClose !== undefined && /\s/.test(afterClose))) {
            const gt = source.indexOf(">", idx + closeNeedle.length);
            if (gt !== -1) {
              closeStart = idx;
              closeEnd = gt + 1;
              break;
            }
          }
          searchFrom = idx + closeNeedle.length;
        }
        const body = source.slice(bodyStart, closeStart === -1 ? source.length : closeStart);
        if (tag === "style") styles.push(body);
        else scripts.push(body);
        markup += " ";
        i = closeEnd === -1 ? source.length : closeEnd;
        continue;
      }
    }
    markup += source[i]!;
    i++;
  }
  return { markup, styles, scripts };
}

function scanSvelte(source: string): string[] {
  const hits: string[] = [];
  const { markup, styles, scripts } = splitSvelteBlocks(source);
  for (const css of styles) hits.push(...scanCss(css));
  for (const code of scripts) hits.push(...scanTs(code, false));

  for (let i = 0; i < markup.length; i++) {
    const ch = markup[i]!;
    if (ch === "<" && /[A-Za-z]/.test(markup[i + 1] ?? "")) {
      i = scanSvelteTag(markup, i, hits);
    } else if (ch === "{") {
      const close = findBalancedBrace(markup, i);
      const expr = markup.slice(i + 1, close === -1 ? markup.length : close);
      hits.push(...scanTs(expr, false));
      i = close === -1 ? markup.length : close;
    }
  }
  return hits;
}

/** The colour literals in source text, ignoring comments, URLs and non-colour markup. */
export function colourLiterals(text: string, kind?: SourceKind): string[] {
  if (kind === "css") return scanCss(text);
  if (kind === "svelte") return scanSvelte(text);
  if (kind === "ts") return scanTs(text, false);
  if (/<!--|<[a-z]|\{[#:@]/i.test(text)) return scanSvelte(text);
  if (/^\s*(?:\/\/|const\b|let\b|var\b|function\b|return\b|import\b|export\b)/m.test(text)) return scanTs(text, false);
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

/** Parses exact `property: value` declarations from matching top-level CSS rules (never matching property substrings). */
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

/** Computes CSS specificity `(classes/attrs/pseudos, elements)` for simple class/pseudo selectors used in DecisionBar. */
function selectorSpecificity(selector: string): number {
  const withoutNot = selector.replace(/:not\(([^)]*)\)/g, "$1");
  const classes = (withoutNot.match(/\.[a-zA-Z_-][\w-]*|:[a-zA-Z_-][\w-]*|\[[^\]]+\]/g) ?? []).length;
  return classes;
}

/** Resolves effective declarations for an element matching `activeSelectors`, applying CSS specificity then source order. */
function effectiveDeclarations(css: string, activeSelectors: readonly string[]): Record<string, string> {
  const matched: Array<{ specificity: number; order: number; decls: Array<{ prop: string; value: string }> }> = [];
  let order = 0;
  for (const rule of topLevelRules(stripCssComments(css))) {
    const selectors = rule.selector.split(",").map((s) => s.replace(/\s+/g, " ").trim());
    const matching = selectors.filter((s) => activeSelectors.includes(s));
    if (matching.length === 0) continue;
    const specificity = Math.max(...matching.map(selectorSpecificity));
    matched.push({ specificity, order: order++, decls: splitDeclarations(rule.body) });
  }
  matched.sort((a, b) => a.specificity - b.specificity || a.order - b.order);
  const out: Record<string, string> = {};
  for (const entry of matched) {
    for (const { prop, value } of entry.decls) out[prop] = value;
  }
  return out;
}

function extractStyle(svelte: string): string {
  const { styles } = splitSvelteBlocks(svelte);
  if (styles.length === 0) throw new Error("Expected a <style> block");
  return styles.join("\n");
}

function isScannedSource(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  return normalized !== "app.css" && !normalized.startsWith("theme/");
}

describe("Diffpanel colour literals", () => {
  it("has no colour literal in web/src outside app.css", () => {
    // src/theme reads colours out of app.css to test them; it draws nothing.
    const found = sources(SRC)
      .map((file) => relative(SRC, file))
      .filter(isScannedSource)
      .flatMap((file) => colourLiterals(readFileSync(join(SRC, file), "utf8"), sourceKind(file)).map((hit) => `${file}: ${hit}`));
    expect(found).toEqual([]);
  });

  it("excludes app.css and theme/ on both POSIX and Windows paths", () => {
    expect(isScannedSource("app.css")).toBe(false);
    expect(isScannedSource("theme/contrast.ts")).toBe(false);
    expect(isScannedSource("theme\\contrast.ts")).toBe(false);
    expect(isScannedSource("review\\DecisionBar.svelte")).toBe(true);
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
    expect(colourLiterals("@media (min-width: 600px) { .a:hover { color: #fff; } }")).toEqual(["#fff"]);
    expect(colourLiterals('<path fill="white" />')).toEqual(["white"]);
    expect(colourLiterals('<path fill="{ok ? \'white\' : \'black\'}" />')).toEqual(["white", "black"]);
    expect(colourLiterals('<path fill={f({ a: 1 }, "#fff")} />')).toEqual(["#fff"]);
    expect(colourLiterals('<p style="color: red">Hi</p>')).toEqual(["red"]);
    expect(colourLiterals('<p style:color="{ok ? \'#fff\' : \'red\'}">Hi</p>')).toEqual(["#fff", "red"]);
    expect(colourLiterals('<div style={ok ? "background: #fff" : "color: red"}></div>')).toEqual(["#fff", "red"]);
    expect(colourLiterals('<p style={`color: #fff`}>Hi</p>')).toEqual(["#fff"]);
    expect(colourLiterals('{#each [["n", "#fff"], ["m", "var(--dp-muted)"]] as [id, stroke]}<path {stroke} />{/each}')).toEqual(["#fff"]);
    expect(colourLiterals('{@const c = "#fff"}<p>{c}</p>')).toEqual(["#fff"]);
    expect(colourLiterals('<script>const c = "#fff";</script ><style>a { color: red; }</style >')).toEqual(["red", "#fff"]);
    expect(colourLiterals('el.style.color = ok ? "white" : "black"; const s = "color: red";', "ts")).toEqual(["white", "black", "red"]);
    expect(colourLiterals('const re = /\'/; const c = "#fff";', "ts")).toEqual(["#fff"]);
  });

  it("leaves tokens, derived colours, comments, URLs and non-colour text alone", () => {
    expect(colourLiterals("a { color: var(--dp-on-fill); white-space: nowrap; }")).toEqual([]);
    expect(colourLiterals("a { background: rgb(from var(--k-text) calc(r * .8) calc(g * .8) calc(b * .8)); }")).toEqual([]);
    expect(colourLiterals("a { color: color(from var(--dp-ok) srgb r g b / .5); }")).toEqual([]);
    expect(colourLiterals("a { transform: rotate(tan(45deg)); }")).toEqual([]);
    expect(colourLiterals("/* white labels at #fff */ <!-- black -->")).toEqual([]);
    expect(colourLiterals("// see #172 and #fff\nconst ok = true;", "ts")).toEqual([]);
    expect(colourLiterals('const label = "Orange"; const note = "Status: Orange";', "ts")).toEqual([]);
    expect(colourLiterals('const u = "https://example.com/#face"; const r = "r:report#beef";', "ts")).toEqual([]);
    expect(colourLiterals("a { color: transparent; border-color: currentColor; fill: none; }")).toEqual([]);
    expect(colourLiterals('<a href="#face">Needs a red flag &#8230;</a>')).toEqual([]);
    expect(colourLiterals('<div data-style="color: red"></div>')).toEqual([]);
    expect(colourLiterals('<path fill="url(#fade)" />')).toEqual([]);
  });

  it("handles unterminated functional colour strings in linear time", () => {
    const malformed = `const s = "rgb(0${" ".repeat(500)}";`;
    expect(colourLiterals(malformed, "ts")).toEqual([]);
  });
});

describe("Diffpanel chosen decision buttons and dialog backdrop", () => {
  const appCss = readFileSync(join(SRC, "app.css"), "utf8");
  const decisionBar = readFileSync(join(SRC, "review/DecisionBar.svelte"), "utf8");
  const decisionBarStyle = extractStyle(decisionBar);
  const KIND_CLASSES = [".k-accept", ".k-reject", ".k-later", ".k-custom"] as const;
  const CHOSEN_SELECTORS = [".act", ".act.chosen"] as const;
  const CHOSEN_HOVER_SELECTORS = [".act", ".act:hover:not(:disabled)", ".act.chosen", ".act.chosen:hover:not(:disabled)"] as const;

  const resolveVar = (value: string | undefined, context: string): string => {
    const match = value?.match(/^var\((--dp-[\w-]+)\)$/);
    if (!match) throw new Error(`Expected a --dp-* token for ${context}, got ${String(value)}`);
    return match[1]!;
  };

  it("reads exact properties and respects hover specificity", () => {
    const mutatedColor = ruleDeclarations(".act.chosen { background: var(--k-text); border-color: var(--dp-on-fill); color: var(--k-text); }", ".act.chosen");
    expect(mutatedColor["color"]).toBe("var(--k-text)");
    expect(mutatedColor["color"]).not.toBe("var(--dp-on-fill)");

    const missingHover = ".act:hover:not(:disabled) { background: var(--k-soft); } .act.chosen { background: var(--k-text); color: var(--dp-on-fill); }";
    expect(effectiveDeclarations(missingHover, CHOSEN_HOVER_SELECTORS)["background"]).toBe("var(--k-soft)");
  });

  it("fills a chosen button (including on hover) with the kind's text colour and labels it with the on-fill colour", () => {
    expect(decisionBar).toMatch(/class="act k-\{action\.kind\}"/);
    for (const [label, selectors] of [["resting", CHOSEN_SELECTORS], ["hovered", CHOSEN_HOVER_SELECTORS]] as const) {
      const effective = effectiveDeclarations(decisionBarStyle, selectors);
      expect(effective["background"], label).toBe("var(--k-text)");
      expect(effective["border-color"], label).toBe("var(--k-text)");
      expect(effective["color"], label).toBe("var(--dp-on-fill)");
    }

    const badge = ruleDeclarations(decisionBarStyle, ".chosen .recmark");
    expect(badge["background"]).toBe("var(--k-wash)");
    expect(badge["color"]).toBe("var(--dp-on-fill)");
  });

  for (const [scheme, tokens] of [["light", light], ["dark", dark]] as const) {
    it(`gives the label and recommended badge 4.5:1 on every kind's fill in ${scheme}`, () => {
      const resting = effectiveDeclarations(decisionBarStyle, CHOSEN_SELECTORS);
      const hovered = effectiveDeclarations(decisionBarStyle, CHOSEN_HOVER_SELECTORS);
      const badge = ruleDeclarations(decisionBarStyle, ".chosen .recmark");
      const badgeFgToken = resolveVar(badge["color"], ".chosen .recmark color");

      for (const cls of KIND_CLASSES) {
        const decl = ruleDeclarations(appCss, cls);
        const kindFill = resolveVar(decl["--k-text"], `${cls} --k-text`);
        const wash = decl["--k-wash"];
        expect(wash, `${cls} --k-wash`).toBeDefined();

        for (const [state, effective] of [["resting", resting], ["hovered", hovered]] as const) {
          const fgToken = resolveVar(effective["color"], `${state} color`);
          const bgToken = effective["background"] === "var(--k-text)" ? kindFill : resolveVar(effective["background"], `${state} background`);
          expect(PAIRS.some(([fg, bg, min]) => fg === fgToken && bg === bgToken && min >= 4.5), `${cls} ${state}`).toBe(true);
          expect(contrast(tokens, fgToken, bgToken), `${cls} ${state}`).toBeGreaterThanOrEqual(4.5);
        }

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
