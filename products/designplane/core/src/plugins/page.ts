/**
 * Reads a plugin's page and refuses what a page may not hold. A page is HTML and styles only, with gaps for the
 * project's texts, pictures and colour. The reader knows only plain, well-formed tags, and a `<` stands nowhere but
 * at the start of one: what it cannot read for certain it refuses, so a browser never finds an element it did not see.
 * This check comes on top of the locks a page is served with (`pageRules`), and replaces none of them.
 */
import { printable } from "./messages.js";
import { TEXT_GAPS, type TextGap } from "./schema.js";

export type PageGap =
  /** A text, between tags or in a quoted attribute. */
  | { readonly kind: "text"; readonly name: TextGap; readonly start: number; readonly end: number }
  | { readonly kind: "color"; readonly start: number; readonly end: number }
  /** A picture: from the start of the `src` attribute to its end. */
  | { readonly kind: "picture"; readonly type: string; readonly start: number; readonly end: number };

export interface PluginPage {
  /** In the order in which they stand. */
  readonly gaps: readonly PageGap[];
  /** The attributes of the page's root, `<html …>`: where they start and end, and the value of its `class`. */
  readonly root: { readonly start: number; readonly end: number; readonly className: { readonly value: string; readonly start: number; readonly end: number } | null };
}

/** Why a page is refused. The message names file and line, and is safe to show. */
export class PluginPageError extends Error {
  constructor(message: string) {
    super(printable(message));
    this.name = "PluginPageError";
  }
}

const SPACE = "[\\t\\n\\f\\r ]";
const NAME = "[a-zA-Z][\\w:-]*";
/** One attribute: its name, then its value in double or single quotes or without any. `group` opens each of the four. */
const attributePattern = (group: "(" | "(?:") =>
  `${group}[a-zA-Z_][\\w:.-]*)(?:${SPACE}*=${SPACE}*(?:"${group}[^"<]*)"|'${group}[^'<]*)'|${group}[^\\s"'=<>\`]+)))?`;
const DOCTYPE = /<!doctype html>/iy;
const COMMENT = /<!--(?!-?>)([^<]*?)-->/y;
const END_TAG = new RegExp(`</(${NAME})${SPACE}*>`, "y");
const START_TAG = new RegExp(`<(${NAME})((?:${SPACE}+${attributePattern("(?:")})*)${SPACE}*/?>`, "y");
const ATTRIBUTES = new RegExp(`${SPACE}+${attributePattern("(")}`, "g");
const GAP = /\{\{(?:([a-z]+)|asset:([a-z\d-]+))\}\}/y;

const REFUSED_ELEMENTS = new Set(["script", "link", "base", "iframe", "object", "embed", "form"]);
const TEXT_ATTRIBUTES = new Set(["alt", "title", "aria-label"]);
/** Attributes, besides the `src` of a picture, that make a browser fetch something. */
const LOADING_ATTRIBUTES = new Set(["srcset", "poster", "background"]);
const LOADING_STYLES = /@import|url\((?![\t\n\f\r ]*["']?(?:data:|#))/i;
const isTextGap = (name: string): name is TextGap => (TEXT_GAPS as readonly string[]).includes(name);

/** Reads a page, or throws a {@link PluginPageError}. `types` are the plugin's asset types. */
export function readPluginPage(fileName: string, html: string, types: readonly string[], filled = false): PluginPage {
  const gaps: PageGap[] = [];
  let root: PluginPage["root"] | null = null;
  let position = 0;

  const refuse = (at: number, why: string): never => {
    throw new PluginPageError(`${fileName}, line ${html.slice(0, at).split("\n").length}: ${why}`);
  };
  const match = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = position;
    return pattern.exec(html);
  };
  /** Collects the gaps between two positions. `where` names the spot, `allowed` what may stand there. */
  const collect = (start: number, end: number, where: string, allowed: "text" | "color" | null): void => {
    for (let at = html.indexOf("{{", start); at !== -1 && at < end; at = html.indexOf("{{", at)) {
      GAP.lastIndex = at;
      const [whole, name, type] = GAP.exec(html) ?? refuse(at, `the gap that starts ${where} is none that Designplane fills.`);
      const stop = at + whole!.length;
      if (name === "color" && allowed === "color") gaps.push({ kind: "color", start: at, end: stop });
      else if (name !== undefined && isTextGap(name) && allowed === "text") gaps.push({ kind: "text", name, start: at, end: stop });
      else if (name !== undefined && name !== "color" && !isTextGap(name)) refuse(at, `there is no gap ${whole}.`);
      else refuse(at, `the gap ${whole} may not stand ${where}. ${type !== undefined ? "A picture stands only as the whole, quoted src of an img." : name === "color" ? "The colour stands only in styles." : "A text stands only between tags and in a quoted alt, title or aria-label."}`);
      at = stop;
    }
  };

  const attribute = (element: string, start: number, name: string, whole: string, quoted: string | undefined, bare: string | undefined): void => {
    const key = name.toLowerCase();
    const value = quoted ?? bare ?? "";
    const end = start + whole.length;
    if (key.startsWith("on")) refuse(start, `the attribute ${name} on <${element}> may not stand in a page. A page runs no script.`);
    if (key === "data-asset" && !filled) refuse(start, "Designplane sets data-asset when filling a picture gap.");
    if (key === "data-picture") {
      // The picture metadata writer checks its own schema before it escapes the attribute.
      if (filled && element === "img" && quoted !== undefined) return;
      refuse(start, "Designplane sets data-picture when filling a picture gap.");
    }
    if (key === "http-equiv") refuse(start, `<${element}> with http-equiv may not stand in a page.`);
    if (key === "ping") refuse(start, `the attribute ping on <${element}> may not stand in a page. Links do not work inside a place.`);
    if (/(?:^|:)href$/.test(key) && !value.startsWith("#")) refuse(start, `<${element}> has a link target. Links do not work inside a place; ${name} has to begin with #.`);
    if (key === "attributename" && /href|&/i.test(value)) refuse(start, `<${element}> may not change a link target. Links do not work inside a place.`);
    if (element === "img" && key === "src" && quoted !== undefined) {
      const type = /^\{\{asset:([a-z\d-]+)\}\}$/.exec(value)?.[1];
      if (type !== undefined) {
        if (!types.includes(type)) refuse(start, `the plugin has no asset type ${type}.`);
        gaps.push({ kind: "picture", type, start, end });
        return;
      }
    }
    if (element === "html" && value.includes("{{")) refuse(start, "a gap in an attribute of the root element is not supported because Designplane writes the root attributes while rendering.");
    const styles = key === "style";
    collect(start, end, `in ${quoted === undefined && value !== "" ? "the unquoted value of " : ""}${name} on <${element}>`, quoted === undefined ? null : styles ? "color" : TEXT_ATTRIBUTES.has(key) ? "text" : null);
    if (LOADING_ATTRIBUTES.has(key) || (key === "src" && !/^data:image\//i.test(value)) || LOADING_STYLES.test(value)) refuse(start, `${name} on <${element}> loads something. A page loads nothing; a picture of its own stands in it as data.`);
  };

  while (position < html.length) {
    const next = html.indexOf("<", position);
    const end = next === -1 ? html.length : next;
    collect(position, end, "between tags", "text");
    position = end;
    if (next === -1) break;

    const comment = match(COMMENT);
    if (comment) {
      collect(position, position + comment[0].length, "in a comment", null);
      position += comment[0].length;
      continue;
    }
    const plain = match(DOCTYPE) ?? match(END_TAG);
    if (plain) {
      if (plain[1] && REFUSED_ELEMENTS.has(plain[1].toLowerCase())) refuse(position, `</${plain[1].toLowerCase()}> may not stand in a page.`);
      position += plain[0].length;
      continue;
    }
    // An element that is refused is named also when the rest of its tag cannot be read.
    const element = /^<([a-zA-Z][\w:-]*)/.exec(html.slice(position, position + 80))?.[1]?.toLowerCase();
    if (element !== undefined && REFUSED_ELEMENTS.has(element.replace(/^.*:/, ""))) refuse(position, `<${element}> may not stand in a page.`);
    const tag = match(START_TAG);
    if (!tag || element === undefined) return refuse(position, "this cannot be read as a tag. Attributes need a space before them, and a < in a text or a value is written &lt;. A gap may not stand in a tag.");

    const from = position + 1 + tag[1]!.length;
    let className: NonNullable<PluginPage["root"]["className"]> | null = null;
    const seen = new Set<string>();
    for (const found of tag[2]!.matchAll(ATTRIBUTES)) {
      const lead = found[0].length - found[0].trimStart().length;
      const start = from + found.index + lead;
      const whole = found[0].slice(lead);
      const quoted = found[2] ?? found[3];
      const name = found[1]!;
      const key = name.toLowerCase();
      if (!filled && seen.has(key)) refuse(start, `the attribute ${name} occurs twice on <${element}>.`);
      seen.add(key);
      attribute(element, start, name, whole, quoted, found[4]);
      if (element === "html" && key === "class") className = { value: quoted ?? found[4] ?? "", start, end: start + whole.length };
    }
    if (element === "html") root ??= { start: from, end: from + tag[2]!.length, className };
    position += tag[0].length;

    if (element === "style") {
      const close = html.indexOf("<", position);
      const stop = close === -1 ? html.length : close;
      if (!/^<\/style[\t\n\f\r ]*>/i.test(html.slice(stop, stop + 40))) refuse(stop, "the styles hold a <, or have no end.");
      collect(position, stop, "in styles", "color");
      const loads = LOADING_STYLES.exec(html.slice(position, stop));
      if (loads) refuse(position + loads.index, "the styles load something. A page loads nothing; a picture of its own stands in it as data.");
      position = stop;
    }
  }
  return { gaps, root: root ?? refuse(0, "expected an <html> element, which carries the size and the colours.") };
}
