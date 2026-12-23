// WCAG 2.x contrast between two `--dp-*` colour values, for the colour forms app.css uses.
import type { TokenMap } from "./tokens";

interface Colour {
  rgb: [number, number, number];
  alpha: number;
}

const NUM = String.raw`(\d+(?:\.\d+)?|\.\d+)`;

// Values above a channel's range clamp to it, as CSS does; a form outside these patterns throws.
function parseColour(value: string): Colour {
  const hsl = value.match(new RegExp(String.raw`^hsl\(\s*${NUM}\s+${NUM}%\s+${NUM}%(?:\s*/\s*${NUM})?\s*\)$`));
  if (hsl) {
    const h = Number(hsl[1]) / 360;
    const s = Math.min(Number(hsl[2]), 100) / 100;
    const l = Math.min(Number(hsl[3]), 100) / 100;
    const channel = (n: number) => {
      const k = (n + h * 12) % 12;
      return (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
    };
    return { rgb: [channel(0), channel(8), channel(4)], alpha: hsl[4] ? Math.min(Number(hsl[4]), 1) : 1 };
  }
  const rgb = value.match(new RegExp(String.raw`^rgb\(\s*${NUM}\s+${NUM}\s+${NUM}(?:\s*/\s*${NUM})?\s*\)$`));
  if (rgb) {
    const channel = (v: string | undefined) => Math.min(Number(v), 255);
    return { rgb: [channel(rgb[1]), channel(rgb[2]), channel(rgb[3])], alpha: rgb[4] ? Math.min(Number(rgb[4]), 1) : 1 };
  }
  if (value === "#fff") return { rgb: [255, 255, 255], alpha: 1 };
  throw new Error(`Cannot read the colour ${value}`);
}

function luminance([r, g, b]: [number, number, number]): number {
  const linear = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function compositeRgb(tokens: TokenMap, fg: string, bg: string): { mixed: [number, number, number]; back: [number, number, number] } {
  const back = parseColour(value(tokens, bg));
  // The backdrop under a translucent background is not known here, so a pair may not use one.
  if (back.alpha !== 1) throw new Error(`Background ${bg} must be opaque to measure contrast`);
  const front = parseColour(value(tokens, fg));
  const mixed = front.rgb.map((x, i) => x * front.alpha + back.rgb[i]! * (1 - front.alpha)) as [number, number, number];
  return { mixed, back: back.rgb };
}

/** Composites `fg` (opaque or translucent) over opaque `bg`, returning an opaque `rgb(...)` colour. */
export function composite(tokens: TokenMap, fg: string, bg: string): string {
  const { mixed } = compositeRgb(tokens, fg, bg);
  const channels = mixed.map((v) => (Math.max(0, Math.min(255, v)) || 0).toFixed(6));
  return `rgb(${channels[0]} ${channels[1]} ${channels[2]})`;
}

/** Contrast ratio of `fg` over `bg`; a translucent `fg` is composited on `bg` first. */
export function contrast(tokens: TokenMap, fg: string, bg: string): number {
  const { mixed, back } = compositeRgb(tokens, fg, bg);
  const [hi, lo] = [luminance(mixed), luminance(back)].sort((a, b) => b - a) as [number, number];
  const ratio = (hi + 0.05) / (lo + 0.05);
  if (!Number.isFinite(ratio)) throw new Error(`Cannot measure ${fg} on ${bg}`);
  return ratio;
}

function value(tokens: TokenMap, name: string): string {
  const v = tokens[name];
  if (v === undefined) throw new Error(`Token ${name} is not defined`);
  return v;
}

const SURFACES = ["--dp-bg", "--dp-surface", "--dp-card", "--dp-sunken", "--dp-hover"];
const TEXT = [
  "--dp-fg", "--dp-strong", "--dp-muted", "--dp-faint", "--dp-accent",
  "--dp-ok-text", "--dp-danger-text", "--dp-warn-text", "--dp-later",
];

/** [foreground token, background token, minimum ratio]: 4.5 for text, 3 for graphics, 1.4 for a border. */
export const PAIRS: ReadonlyArray<readonly [string, string, number]> = [
  ...TEXT.flatMap((t) => SURFACES.map((s) => [t, s, 4.5] as const)),
  ["--dp-accent", "--dp-accent-soft", 4.5],
  ["--dp-accent-fg", "--dp-accent", 4.5],
  ["--dp-ok-text", "--dp-ok-soft", 4.5],
  ["--dp-danger-text", "--dp-danger-soft", 4.5],
  ["--dp-warn-text", "--dp-warn-soft", 4.5],
  ["--dp-warn-strong", "--dp-warn-soft", 4.5],
  ["--dp-info-text", "--dp-info-soft", 4.5],
  ["--dp-later", "--dp-later-soft", 4.5],
  ["--dp-add-fg", "--dp-add-bg", 4.5],
  ["--dp-del-fg", "--dp-del-bg", 4.5],
  ["--dp-fg", "--dp-add-bg", 4.5],
  ["--dp-fg", "--dp-del-bg", 4.5],
  // Icons on status fills (ticks, list marks, timeline pins): 3:1 for graphics.
  ["--dp-on-fill", "--dp-ok", 3],
  ["--dp-on-fill", "--dp-danger", 3],
  ["--dp-on-fill", "--dp-warn", 3],
  // Text on a chosen decision button, filled with the kind's text colour.
  ["--dp-on-fill", "--dp-ok-text", 4.5],
  ["--dp-on-fill", "--dp-danger-text", 4.5],
  ["--dp-on-fill", "--dp-warn-text", 4.5],
  ["--dp-on-fill", "--dp-later", 4.5],
  ["--dp-toast-fg", "--dp-toast-bg", 4.5],
  ["--dp-ok", "--dp-bg", 3],
  ["--dp-danger", "--dp-bg", 3],
  ["--dp-border-strong", "--dp-bg", 1.4],
];
