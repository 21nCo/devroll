<script lang="ts">
  import type { ReportLink, ReviewBundle, ReviewReportItem, ReviewRequestItem } from "diffpanel";
  import { tick, type Snippet } from "svelte";
  import type { SeriesClient, SeriesInstance } from "../lib/api";
  import { formatDateTime } from "../lib/review";
  import Icon from "../shell/Icon.svelte";
  import Blocks from "./blocks/Blocks.svelte";
  import { anchorId, reportIcon, runIcon, runLabel, setRenderContext, type ReceiptControls, type RenderContext, type RunStatus } from "./model";
  import Breadcrumbs from "./nav/Breadcrumbs.svelte";
  import SeriesInstances from "./series/SeriesInstances.svelte";
  import { standaloneLabel } from "./standalone/model";

  // The shared report renderer: the app's detail pane uses it in app mode, and the HTML export in export mode.
  let { item, items, mode = "app", reviewId, bundle, standalone = false, barLayoutMissing, back, navigate, receiptControls, decisionControls, onexport, loadSeries, onopeninstance, revision, includes, decisions, stale }: {
    item: ReviewReportItem;
    /** Every item of the request, for link targets and placeholders. */
    items: readonly ReviewRequestItem[];
    mode?: "app" | "export";
    reviewId?: string;
    bundle?: ReviewBundle;
    /** The report is the whole review: see `standaloneReport`. */
    standalone?: boolean;
    barLayoutMissing?: RenderContext["barLayoutMissing"];
    back?: Snippet;
    /** App mode: follows a link to an item or an anchor in place. */
    navigate?: (link: ReportLink, from: string) => void;
    receiptControls?: ReceiptControls;
    decisionControls?: RenderContext["decisionControls"];
    /** App mode: opens the export sheet for this report. */
    onexport?: (opener: HTMLElement) => void;
    /** App mode: lists the report's series, and opens one of its earlier instances. Absent, no list shows. */
    loadSeries?: SeriesClient["getSeries"];
    onopeninstance?: (instance: SeriesInstance) => void;
    revision?: number;
    /** Export mode: whether the file holds an item; links to other items stay text. */
    includes?: RenderContext["includes"];
    /** Export mode: the decisions at export time. */
    decisions?: RenderContext["decisions"];
    /** Export mode: the items whose evidence was stale at export time. */
    stale?: RenderContext["stale"];
  } = $props();

  setRenderContext({
    get mode() { return mode; },
    get items() { return items; },
    get reviewId() { return mode === "app" ? reviewId : undefined; },
    get barLayoutMissing() { return barLayoutMissing; },
    get navigate() { return navigate; },
    get receiptControls() { return mode === "app" ? receiptControls : undefined; },
    get decisionControls() { return mode === "app" ? decisionControls : undefined; },
    get includes() { return mode === "export" ? includes : undefined; },
    get decisions() { return mode === "export" ? decisions : undefined; },
    get stale() { return mode === "export" ? stale : undefined; },
  });

  const titleId = $props.id();
  const report = $derived(item.report);
  const run = $derived(report.run);
  const acknowledged = $derived(!!receiptControls?.receipt?.acknowledgedAt);
  const RUN_TONES: Record<RunStatus, string> = { success: "ok", partial: "warn", failed: "danger", held: "later" };
  let article: HTMLElement | undefined = $state();
  let heading: HTMLHeadingElement | undefined = $state();

  $effect.pre(() => {
    void report.blocks;
    const focused = document.activeElement;
    if (!(focused instanceof HTMLButtonElement) || !focused.hasAttribute("data-report-ask") || !article?.contains(focused)) return;
    void tick().then(() => {
      if (document.activeElement !== document.body) return;
      if (focused.isConnected && !focused.disabled) focused.focus({ preventScroll: true });
      else heading?.focus();
    });
  });
</script>

<article class="report" id={anchorId(item.id)} aria-labelledby={titleId} data-report={item.id} bind:this={article}>
  <header>
    <div class="row xs muted meta">
      {#if bundle}
        <Breadcrumbs {bundle} {item} {items} />
      {:else}
        <span class="eyebrow">{standalone ? standaloneLabel(report) : "Report"}</span>
      {/if}
      {@render back?.()}
      <span class="grow"></span>
      {#if run}
        <span class="chip {RUN_TONES[run.status]}" data-run={run.status} title={run.note}><Icon name={runIcon(run.status)} size={11} /> {runLabel(run.status)}</span>
      {/if}
    </div>
    <h2 id={titleId} tabindex="-1" bind:this={heading}><span class="icon-box"><Icon name={reportIcon(report.icon)} size={17} /></span><span>{item.title}</span></h2>
    <div class="row xs muted meta">
      <span class="source">{report.source}</span>
      {#if run}
        <span class="faint">·</span><span>{run.status === "held" ? "Was due" : "Ran"} <time datetime={run.at}>{formatDateTime(run.at)}</time></span>
        {#if run.previous}<span class="faint">·</span><span>compared with <time datetime={run.previous}>{formatDateTime(run.previous)}</time></span>{/if}
      {/if}
    </div>
    {#if run?.note}<p class="run-note xs">{run.note}</p>{/if}
  </header>

  {#if mode === "app" && report.series}
    <SeriesInstances series={report.series} date={report.instanceDate} revision={revision ?? 0} load={loadSeries} onopen={onopeninstance} />
  {/if}

  <Blocks blocks={report.blocks} from={item.id} />

  {#if mode === "app"}
    <footer class="xs muted">
      <span class="row"><Icon name="info" size={13} /> No decision needed.{#if receiptControls?.receipt?.readAt}{" "}Marked read.{/if}</span>
      <span class="actions">
      {#if onexport}
        <button type="button" class="btn sm ghost" title="Save this report as a self-contained HTML file and its JSON source" onclick={(event) => onexport(event.currentTarget)}><Icon name="send" size={13} /> Export this report</button>
      {/if}
      {#if receiptControls}
        <button
          type="button"
          class="btn sm"
          class:acknowledged
          disabled={receiptControls.locked}
          aria-disabled={receiptControls.busy || undefined}
          title={acknowledged ? "Undo acknowledgement" : "Tell the agent you've seen this report"}
          onclick={() => receiptControls?.onchange({ type: acknowledged ? "unacknowledge-report" : "acknowledge-report", itemId: item.id })}
        ><Icon name="check" size={13} /> {acknowledged ? "Undo acknowledgement" : "Acknowledge"}</button>
      {/if}
      </span>
    </footer>
  {/if}
</article>

<style>
  .report { display: flex; flex-direction: column; gap: 14px; min-width: 0; padding-bottom: 4px; }
  header { display: grid; gap: 6px; }
  /* Anchors land below the review's pinned header. */
  .report :global([id]) { scroll-margin-top: calc(var(--dp-bar-height, 56px) + 16px); }
  h2 { display: flex; align-items: center; gap: 8px; font-size: 19px; line-height: 1.3; overflow-wrap: anywhere; }
  h2:focus { outline: none; }
  .icon-box { display: grid; place-items: center; flex: none; width: 28px; height: 28px; border-radius: 8px; background: var(--dp-info-soft); color: var(--dp-info-text); }
  .meta { flex-wrap: wrap; gap: 4px 8px; }
  .eyebrow { overflow-wrap: anywhere; }
  .source { overflow-wrap: anywhere; }
  .run-note { color: var(--dp-fg); overflow-wrap: anywhere; }
  footer { position: sticky; bottom: 0; z-index: 2; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px; padding: 10px 0; border-top: 1px solid var(--dp-border); background: var(--dp-bg); }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .acknowledged { background: var(--dp-ok-soft); color: var(--dp-ok-text); }
</style>
