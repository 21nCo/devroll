import type { ChartTheme } from "chartfn/echarts";

// Diffpanel's colours as a chart theme. The page reads them from its computed styles and an export from the text of
// app.css, so both schemes, and any later look, come from the one style sheet.

const channel = (value: number) => Math.round(Math.min(255, Math.max(0, value))).toString(16).padStart(2, "0");

/** An opaque `#rgb`, `#rrggbb`, `rgb(...)` or `hsl(...)` colour as `#rrggbb`. Any other form throws. */
export function toHex(colour: string): string {
  const text = colour.trim().toLowerCase();
  if (/^#[\da-f]{6}$/.test(text)) return text;
  if (/^#[\da-f]{3}$/.test(text)) return `#${[...text.slice(1)].map((digit) => digit + digit).join("")}`;
  const [, form, inner] = /^(rgb|hsl)a?\(([^()/]+)\)$/.exec(text) ?? [];
  const parts = inner?.split(/[\s,]+/).filter(Boolean) ?? [];
  // Of the many ways to write a colour only these are read; the rest, such as rgb() in percent, must not turn into another one.
  const forms = form === "rgb" ? [/^[\d.]+$/, /^[\d.]+$/, /^[\d.]+$/] : [/^[\d.]+(deg)?$/, /^[\d.]+%?$/, /^[\d.]+%?$/];
  const numbers = parts.map((part) => Number(part.replace(/%$|deg$/, "")));
  if (parts.length !== 3 || !parts.every((part, index) => forms[index]!.test(part)) || !numbers.every(Number.isFinite)) throw new Error(`Not a colour a chart can use: ${colour}`);
  const [first, second, third] = numbers as [number, number, number];
  if (form === "rgb") return `#${[first, second, third].map(channel).join("")}`;
  const lightness = third / 100;
  const spread = Math.min(1, second / 100) * Math.min(lightness, 1 - lightness);
  const part = (offset: number) => {
    const place = (offset + first / 30) % 12;
    return channel(255 * (lightness - spread * Math.max(-1, Math.min(place - 3, 9 - place, 1))));
  };
  return `#${part(0)}${part(8)}${part(4)}`;
}

/** The size of all text in a chart. */
export const FONT_SIZE = 12;
/** The variables a chart uses. Each is an opaque colour in both schemes. */
export const CHART_TOKENS = {
  background: "--dp-card", text: "--dp-strong", mutedText: "--dp-muted", axis: "--dp-border-strong", grid: "--dp-border", tooltipBackground: "--dp-card",
} as const;
export const CHART_PALETTE = ["--dp-accent", "--dp-ok", "--dp-warn", "--dp-later"] as const;
export const CHART_TONES = {
  danger: "--dp-danger", warn: "--dp-warn", info: "--dp-accent", ok: "--dp-ok", neutral: "--dp-faint",
} as const;

export interface ChartColours {
  theme: ChartTheme;
  tones: Record<keyof typeof CHART_TONES, string>;
}

export function chartColours(mode: "light" | "dark", read: (token: string) => string): ChartColours {
  const hex = (token: string) => toHex(read(token));
  const { background, text, mutedText, axis, grid, tooltipBackground } = CHART_TOKENS;
  return {
    theme: {
      kind: "chartfn-theme", mode,
      background: hex(background), text: hex(text), mutedText: hex(mutedText), axis: hex(axis), grid: hex(grid), tooltipBackground: hex(tooltipBackground),
      palette: CHART_PALETTE.map(hex),
      fontFamily: read("--dp-font").trim(),
      fontSize: FONT_SIZE,
    },
    tones: Object.fromEntries(Object.entries(CHART_TONES).map(([tone, token]) => [tone, hex(token)])) as ChartColours["tones"],
  };
}
