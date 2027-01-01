import { fittingHeight } from "chartfn/layout";
import { renderChartToSVG } from "chartfn/server";
import { MAX_EXPORT_WIDTH } from "../../../export/model";
import type { ChartPicture, DrawPictures } from "./pictures";
import { canDraw, chartSpec, chartWidth, defaultChartHeight, isRound, linkAt, MAX_SIZE } from "./spec";
import { CHART_PALETTE, CHART_TOKENS, CHART_TONES, chartColours } from "./theme";

// The finished pictures of an export. Only the export renderer imports this file.

/**
 * The widths the pictures are laid out for, which are also the least they take; the narrow one fits the frame on a phone.
 * They fill their frame. A chart whose columns need more gets it, and its frame scrolls. A pie does not grow with its
 * frame, so it has a third picture, with the names of its parts, for half of a page.
 */
const WIDTHS = { narrow: 320, middle: 440, wide: 640 } as const;

// ChartFn draws with fixed colours, but a picture in a page can use the page's variables. So each variable is drawn in a
// colour of its own, which then gets its name back: one picture is right in both schemes.
const VARIABLES = [...new Set<string>([...Object.values(CHART_TOKENS), ...CHART_PALETTE, ...Object.values(CHART_TONES)])];
/** The first of these colours, as a number. */
const FIRST = 0x100000;
// ChartFn measures the same font as the page. The finished SVG inherits the viewer's styles through the variable.
const COLOURS = chartColours("light", (variable) => variable === "--dp-font" ? APP_FONT : `#${(FIRST + VARIABLES.indexOf(variable)).toString(16)}`);
/** Quotes in a text are escaped in the drawing, so only attributes match. */
const withVariables = (svg: string) =>
  svg.replace(/ font-family="[^"]*"/g, ' font-family="var(--dp-font)"')
    .replace(/="(?:#([\da-f]{6})|rgb\((\d+),(\d+),(\d+)\))"/g, (attribute, hex: string | undefined, ...[red, green, blue]: string[]) => {
    const variable = VARIABLES[(hex ? parseInt(hex, 16) : (Number(red) << 16) + (Number(green) << 8) + Number(blue)) - FIRST];
    return variable ? `="var(${variable})"` : attribute;
  });

/** CSS selects the same fitted widths as the page, in whole pixels. An export stops shrinking its drawing at 320 px. */
function barWidths(spec: ReturnType<typeof chartSpec>, selector: string) {
  const first: Partial<Record<"narrow" | "wide", number>> = {};
  const rules: string[] = [];
  let overflow: number | undefined;
  for (let width: number = WIDTHS.narrow; width <= MAX_EXPORT_WIDTH + 1; width++) {
    const fits = width <= MAX_EXPORT_WIDTH && (fittingHeight(spec, width) ?? 0) <= MAX_SIZE;
    if (fits) first[width < WIDTHS.wide ? "narrow" : "wide"] ??= width;
    if (fits || width > MAX_EXPORT_WIDTH) {
      if (overflow === undefined) continue;
      const limits = [
        overflow === WIDTHS.narrow ? "" : `(width >= ${overflow - 0.5}px)`,
        width > MAX_EXPORT_WIDTH ? "" : `(width < ${width - 0.5}px)`,
      ].filter(Boolean);
      if (limits.length) rules.push(`@container ${limits.join(" and ")}{.${selector}>.fitted{display:none}.${selector}>.overflow{display:block}}`);
      overflow = undefined;
    } else {
      overflow ??= width;
    }
  }
  return { first, fallback: rules.length ? { selector, style: rules.join("") } : undefined };
}

/** Draws every chart of one export; the names inside the pictures are numbered, so they never meet in the page. */
export function pictureDrawer(): DrawPictures {
  let charts = 0;
  return (block, hrefFor) => {
    charts += 1;
    if (!canDraw(block)) return undefined;
    const spec = chartSpec(block, COLOURS, false);
    if (block.kind === "bar") {
      // At a wide width with empty labels, even the shortest possible drawing may be too tall.
      const shortest = { ...spec, data: { ...spec.data, dimensions: block.series.map(() => "") } };
      if ((fittingHeight(shortest, WIDTHS.wide) ?? 0) > MAX_SIZE) return "too-tall";
    }
    const widths = block.kind === "bar" ? barWidths(spec, `chart-fit-${charts}`) : undefined;
    const round = isRound(block);
    const pictures: ChartPicture[] = [];
    for (const size of round ? (["wide", "middle", "narrow"] as const) : (["wide", "narrow"] as const)) {
      const fittingWidth = widths && size !== "middle" ? widths.first[size] : WIDTHS[size];
      if (fittingWidth === undefined) continue;
      const width = Math.max(fittingWidth, chartWidth(block, undefined, true));
      const height = fittingHeight(spec, width) ?? defaultChartHeight(size === "narrow");
      const drawn = renderChartToSVG(round && size === "narrow" ? { ...spec, options: { ...spec.options, sliceNames: false } } : spec, {
        width,
        height,
        idPrefix: `c${charts}-${size[0]}`,
        stretch: !round,
        linkFor: ({ seriesIndex, dataIndex }) => {
          const link = linkAt(block, seriesIndex, dataIndex);
          return link && hrefFor(link);
        },
      });
      if (!drawn.ok) return undefined;
      pictures.push({ size, width, svg: withVariables(drawn.result) });
    }
    return pictures.length ? { pictures, ...(widths?.fallback && { fallback: widths.fallback }) } : "too-tall";
  };
}
