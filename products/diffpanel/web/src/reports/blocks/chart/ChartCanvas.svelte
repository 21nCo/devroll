<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import type { ChartAdapterHandle, ChartSelectEvent, ChartSpec } from "chartfn/echarts";
  import { getRenderContext, linkHref } from "../../model";
  import ReportLink from "../ReportLink.svelte";
  import { barFittingHeight, loadBarLayout } from "./bar-layout";
  import ChartValues from "./ChartValues.svelte";
  import { chartRows, type Mark } from "./model";
  import SidewaysHint from "./SidewaysHint.svelte";
  import { BAR_OVERFLOW_REASON, chartSpec, chartWidth, defaultChartHeight, linkAt, MAX_SIZE, toBlock, toDrawing, zooms, type DrawnChart } from "./spec";
  import { chartColours } from "./theme";

  // A chart in the page. The chart code is loaded when the first chart is shown, not with the app.
  let { block, from, shown, phase, ondraw, onfail, details }: {
    block: DrawnChart;
    from: string;
    /** The series or slices to draw, by their place in the block. */
    shown: readonly number[];
    /** While the chart is late, something else stands in its place. */
    phase: "waiting" | "late" | "drawn";
    ondraw: () => void;
    onfail: () => void;
    details: Snippet;
  } = $props();
  const context = getRenderContext();
  /** The height of the slider below a chart that can be zoomed. */
  const SLIDER = 34;
  let drawing: HTMLDivElement;
  let box = $state<HTMLDivElement>();
  let fallback = $state<HTMLDivElement>();
  let keyboard = $state<HTMLUListElement>();
  let width = $state(0);
  let fit = $state(barFittingHeight);
  let handle = $state.raw<ChartAdapterHandle>();
  let drawn: ChartSpec | undefined;
  /** Counts the changes of the page's colours. */
  let repaint = $state(0);

  const spec = $derived.by(() => {
    void repaint;
    const styles = getComputedStyle(document.documentElement);
    const mode = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    return chartSpec(block, chartColours(mode, (token) => styles.getPropertyValue(token)), true, shown);
  });
  const ready = $derived(block.kind !== "bar" || fit !== undefined);
  const fitted = $derived(block.kind === "bar" && width > 0 ? fit?.(spec, width) : undefined);
  const tooTall = $derived(fitted !== undefined && fitted > MAX_SIZE);
  const height = $derived((fitted ?? defaultChartHeight()) + (zooms(block) ? SLIDER : 0));
  /** With zoom, the reader widens the columns; without it, a wide chart scrolls in its frame. */
  const least = $derived(zooms(block) ? 0 : chartWidth(block, shown, true));

  const linkOf = (mark: Mark) => {
    const { seriesIndex, dataIndex } = toBlock(block, shown, mark);
    return linkAt(block, seriesIndex, dataIndex);
  };
  const hrefOf = (link: ReturnType<typeof linkAt>) => link && linkHref(link, context.reviewId, context.includes);

  /** The links of the marks, for the keyboard. */
  const links = $derived(chartRows(block).flatMap(({ label, value, mark }, row) => {
    const link = mark && linkAt(block, mark.seriesIndex, mark.dataIndex);
    const at = mark && toDrawing(block, shown, mark);
    return link && at && hrefOf(link) !== undefined ? [{ link, at, row, text: `${label}: ${value}` }] : [];
  }));
  /** Beside the row it belongs to, so that it is in view and does not cover it. Other charts show it at their lower edge. */
  const topOf = ({ dataIndex }: Mark) => {
    if (block.kind !== "bar") return undefined;
    return `${Math.round((height / block.series.length) * (dataIndex === 0 ? 1 : dataIndex - 1))}px`;
  };

  function follow({ point, button, ctrlKey, metaKey, shiftKey, altKey }: ChartSelectEvent) {
    const link = linkOf(point);
    const href = hrefOf(link);
    if (!link || href === undefined) return;
    if (link.url !== undefined || button !== 0 || ctrlKey || metaKey || shiftKey || altKey) window.open(href, "_blank", "noopener,noreferrer");
    else if (context.navigate) context.navigate(link, from);
    else window.location.assign(href);
  }

  function attempt(work: () => void) {
    try {
      work();
    } catch {
      onfail();
    }
  }

  function showDrawing() {
    const activeRow = document.activeElement?.closest("li");
    const row = Array.from(fallback?.querySelectorAll("li") ?? []).findIndex((item) => item === activeRow);
    ondraw();
    if (row < 0) return;
    void tick().then(() => {
      if (!box?.isConnected || document.activeElement !== document.body) return;
      const index = links.findIndex((link) => link.row === row);
      const link = keyboard?.querySelectorAll<HTMLAnchorElement>("a[href]")[index];
      (link ?? box.closest<HTMLElement>(".frame"))?.focus({ preventScroll: true });
    });
  }

  $effect(() => {
    if (block.kind !== "bar") return;
    let gone = false;
    const measure = () => { width = drawing.clientWidth; };
    measure();
    const sizes = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    sizes?.observe(drawing);
    if (!barFittingHeight) void loadBarLayout().then((fittingHeight) => {
      if (!gone) attempt(() => {
        // Resolve the theme inside attempt, just as when starting the renderer.
        fittingHeight(spec, width);
        fit = fittingHeight;
      });
    }, () => { if (!gone) onfail(); });
    return () => {
      gone = true;
      sizes?.disconnect();
    };
  });

  $effect(() => {
    const target = box;
    if (!target) return;
    let gone = false;
    let made: ChartAdapterHandle | undefined;
    const sizes = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => attempt(() => made?.resize?.()));
    sizes?.observe(target);
    const colours = () => (repaint += 1);
    const themes = new MutationObserver(colours);
    const system = window.matchMedia?.("(prefers-color-scheme: dark)");
    void import("chartfn/echarts").then(({ chartFn, echartsAdapter }) => {
      if (gone) return;
      attempt(() => {
        const first = spec;
        const answer = chartFn({ defaultAdapter: "echarts", adapters: { echarts: echartsAdapter } }).render(target, first, {
          onSelect: follow,
          isSelectable: (point) => hrefOf(linkOf(point)) !== undefined,
        });
        if (!answer.ok) return onfail();
        made = answer.result;
        drawn = first;
        handle = made;
        showDrawing();
        themes.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
        system?.addEventListener("change", colours);
      });
    }, () => { if (!gone) onfail(); });
    return () => {
      gone = true;
      sizes?.disconnect();
      themes.disconnect();
      system?.removeEventListener("change", colours);
      made?.dispose();
      handle = undefined;
    };
  });

  $effect(() => {
    const chart = handle;
    if (!chart) return;
    attempt(() => {
      if (spec === drawn) return;
      chart.update(spec);
      drawn = spec;
    });
  });
</script>

{#if least > 0}<SidewaysHint width={least} />{/if}
<div class="drawing" bind:this={drawing} style:min-width={least ? `${least}px` : undefined}>
  {#if tooTall}
    <ChartValues {block} {from} reason={BAR_OVERFLOW_REASON} />
  {:else}
    {#if phase === "waiting"}<p class="wait xs muted">Drawing the chart…</p>{/if}
    {#if ready}
      <div class="canvas" class:late={phase === "late"} bind:this={box} style:height="{height}px" role="img" aria-label={block.title}></div>
    {/if}
    {#if phase === "late"}
      <div class="fallback" class:reserved={ready} style:max-height={ready ? undefined : `${height}px`} bind:this={fallback}>
        <ChartValues {block} {from} reason="Drawing the chart…" />
      </div>
    {/if}
    {#if ready && phase !== "late" && links.length > 0}
      <ul class="links xs" aria-label="Links in the chart" bind:this={keyboard}>
        {#each links as { link, at, text }, index (index)}
          <li class:beside={block.kind === "bar"} style:top={topOf(at)} onfocusin={() => handle?.highlight?.(at)} onfocusout={() => handle?.highlight?.(null)}>
            <ReportLink {link} {from}>{text}</ReportLink>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>
{#if !tooTall}{@render details()}{/if}

<style>
  .drawing { position: relative; }
  /* The values occupy the same space as the drawing while its code is delayed. */
  .late { visibility: hidden; }
  .fallback { overflow: auto; }
  .reserved { position: absolute; inset: 0; }
  .wait { position: absolute; top: 0; left: 0; margin: 0; }
  .canvas { width: 100%; }
  .links { margin: 0; padding: 0; list-style: none; }
  /* Only the keyboard reaches these: the pointer uses the marks themselves. */
  .links li { position: absolute; bottom: 0; left: 0; max-width: 100%; padding: 2px 8px; border: 1px solid var(--dp-border-strong); border-radius: 6px; background: var(--dp-card); overflow-wrap: anywhere; opacity: 0; pointer-events: none; }
  .links li.beside { bottom: auto; }
  .links li:focus-within { opacity: 1; pointer-events: auto; }
</style>
