<script lang="ts">
  import type { ReviewDecisions, ReviewRequest } from "diffpanel";
  import { formatDateTime } from "../lib/review";
  import ReportDetail from "../reports/ReportDetail.svelte";
  import { reportTrail } from "../reports/nav/model";
  import ReportStrip from "../reports/strip/ReportStrip.svelte";
  import { standaloneReport } from "../reports/standalone/model";
  import { anchorId, fragment, setRenderContext } from "../reports/model";
  import Icon from "../shell/Icon.svelte";
  import StaticDecision from "./StaticDecision.svelte";
  import { formatExportedAt, linkedElsewhere, MAX_EXPORT_WIDTH, type ExportFiles, type ExportScope } from "./model";

  // A review as one static page: the app's report renderer in export mode, so links between reports are in-page anchors.
  let { request, decisions, scope, exportedAt, files, bundled = false }: {
    request: ReviewRequest;
    decisions: ReviewDecisions;
    scope: ExportScope;
    exportedAt: string;
    files: ExportFiles;
    /** Whether the images are files in `assets/`, beside the page. */
    bundled?: boolean;
  } = $props();

  const items = $derived(request.items);
  const receipts = $derived(new Map((decisions.reports ?? []).map((receipt) => [receipt.itemId, receipt])));
  const decided = $derived(new Map(decisions.decisions.map((decision) => [decision.itemId, decision])));
  const stale = $derived(new Set(decisions.stale));
  const single = $derived(scope.reportId !== undefined);
  const bundle = $derived(single ? undefined : request.bundle);
  const depth = (id: string) => reportTrail(scope.reports.find((report) => report.id === id)!, items).length - 1;
  // The decisions below the reports link back to reports; each report sets its own context for its blocks.
  setRenderContext({
    mode: "export",
    get items() { return items; },
    get includes() { return scope.includes; },
    get decisions() { return decided; },
    get stale() { return stale; },
  });
  const title = (id: string) => items.find((item) => item.id === id)?.title ?? id;
</script>

<div class="export">
  <aside class="toc">
    <div class="brand xs"><Icon name="report" size={13} /> Diffpanel export</div>
    <nav aria-label="Contents">
      <div class="eyebrow">Reports</div>
      {#each scope.reports as report (report.id)}
        <a href={fragment(anchorId(report.id))} class="sm" style:padding-left="{8 + (bundle ? depth(report.id) : 0) * 14}px">{report.title}</a>
      {/each}
      {#if scope.decisions.length}
        <div class="eyebrow">Decisions</div>
        {#each scope.decisions as decision (decision.id)}
          <a href={fragment(anchorId(decision.id))} class="sm k-{decided.get(decision.id)?.kind ?? (stale.has(decision.id) ? 'stale' : 'open')}"><span class="dot"></span>{decision.title}</a>
        {/each}
      {/if}
    </nav>
    <p class="xs muted foot">Exported <time datetime={exportedAt}>{formatExportedAt(exportedAt)}</time>. Source: {#if bundled}the JSON file paired with this ZIP{:else}<code>{files.json}</code>{/if}. This file opens without Diffpanel{single ? "" : ", and links between reports stay inside it"}.{#if bundled}{" "}Its images are in the <code>assets</code> folder: keep both together.{/if}</p>
  </aside>

  <main style:max-width="{MAX_EXPORT_WIDTH}px">
    <header class="top">
      <div class="xs muted">{single ? "One report" : bundle ? "Bundle" : "Review"} · from {request.requestedBy.agent}{bundle?.period ? ` · ${bundle.period}` : ""}</div>
      <h1>{request.title}</h1>
      <p class="sm ask">{request.ask}</p>
      {#if scope.decisions.length}<p class="xs muted" data-summary>Decisions at export: {decisions.summary}</p>{/if}
    </header>

    {#if !single && scope.reports.length}
      <ReportStrip reports={scope.reports} {receipts} href={(id) => fragment(anchorId(id))} />
    {/if}

    {#each scope.reports as report (report.id)}
      {@const receipt = receipts.get(report.id)}
      {@const elsewhere = linkedElsewhere(report, scope)}
      <section class="entry" data-entry={report.id}>
        <ReportDetail item={report} {items} mode="export" {bundle} standalone={!!standaloneReport(request)} includes={scope.includes} decisions={decided} {stale} />
        {#if receipt?.readAt || receipt?.acknowledgedAt || receipt?.decisionAsked.length}
          <div class="xs muted receipt" data-receipt>
            {#if receipt.readAt}<span>Read <time datetime={receipt.readAt}>{formatDateTime(receipt.readAt)}</time>.</span>{/if}
            {#if receipt.acknowledgedAt}<span>Acknowledged <time datetime={receipt.acknowledgedAt}>{formatDateTime(receipt.acknowledgedAt)}</time>.</span>{/if}
            {#each receipt.decisionAsked as ask (ask.line)}<span>Asked for a decision: {ask.text}{ask.comment ? ` (${ask.comment})` : ""}.</span>{/each}
          </div>
        {/if}
        {#if elsewhere.length}
          <div class="xs muted elsewhere" data-elsewhere>
            <span class="eyebrow">Linked items, not included in this file</span>
            <ul>{#each elsewhere as id (id)}<li>{title(id)}</li>{/each}</ul>
          </div>
        {/if}
      </section>
    {/each}

    {#if scope.decisions.length}
      <section class="entry decisions" aria-label="Decisions">
        <h2>Decisions</h2>
        {#each scope.decisions as decision (decision.id)}
          <StaticDecision item={decision} decision={decided.get(decision.id)} {items} from={decision.id} full stale={stale.has(decision.id)} />
        {/each}
      </section>
    {/if}
  </main>
</div>

<style>
  .export { display: grid; grid-template-columns: 250px minmax(0, 1fr); min-height: 100vh; }
  .toc { position: sticky; top: 0; height: 100vh; overflow: auto; display: flex; flex-direction: column; gap: 12px; padding: 16px 12px; border-right: 1px solid var(--dp-border); background: var(--dp-surface); }
  .brand { display: flex; align-items: center; gap: 6px; color: var(--dp-strong); font-weight: 500; }
  nav { display: grid; gap: 2px; }
  nav .eyebrow { margin: 10px 0 4px 8px; }
  nav a { display: flex; align-items: center; gap: 6px; padding: 4px 8px; border-radius: 6px; color: var(--dp-fg); }
  nav a:hover { background: var(--dp-hover); text-decoration: none; }
  .dot { flex: none; width: 8px; height: 8px; border: 1.5px solid var(--k); border-radius: 50%; }
  .foot { margin-top: auto; overflow-wrap: anywhere; }
  /* Keep the report strip and table scroll areas inside the export column. */
  main { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 28px; min-width: 0; padding: 22px 32px 60px; }
  .top { display: grid; gap: 6px; }
  h1 { font-size: 22px; }
  .ask { white-space: pre-line; }
  .entry { display: grid; gap: 12px; padding-top: 18px; border-top: 1px solid var(--dp-border); min-width: 0; }
  .receipt { display: flex; flex-wrap: wrap; gap: 4px 10px; }
  .elsewhere ul { margin: 4px 0 0; padding-left: 16px; }
  h2 { font-size: 19px; }
  @media (max-width: 820px) {
    .export { grid-template-columns: minmax(0, 1fr); }
    .toc { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--dp-border); }
    main { padding: 18px 16px 40px; }
  }
</style>
