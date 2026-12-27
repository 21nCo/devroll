<script lang="ts">
  import type { ReportReceipt, ReviewBundle, ReviewReportItem } from "diffpanel";
  import Icon from "../../shell/Icon.svelte";
  import { directionIcon, goodness, reportIcon, runIcon, runLabel } from "../model";
  import UnreadDot from "../list/UnreadDot.svelte";
  import { attentionCount, reportGlance, REPORTS_TITLE } from "../list/model";

  // The cards pick a report in the app and are links to its anchor in an HTML export (`href` is set).
  // The summary line, Collapse and the open decisions belong to the app; the export has none of them.
  let { reports, receipts, selected = null, bundle, openDecisions, onpick, href }: {
    reports: readonly ReviewReportItem[];
    receipts: ReadonlyMap<string, ReportReceipt>;
    selected?: string | null;
    bundle?: ReviewBundle;
    /** How many undecided decisions each report raised. */
    openDecisions?: ReadonlyMap<string, number>;
    onpick?: (itemId: string) => void;
    href?: (itemId: string) => string;
  } = $props();

  const cardsId = $props.id();
  // Lasts while the review is open; nothing stores it.
  let expanded = $state(true);
  const read = $derived(reports.filter(({ id }) => receipts.get(id)?.readAt).length);
  const flagged = $derived(reports.filter(({ report }) => attentionCount(report)).length);
</script>

{#snippet cards()}
  <div class="cards">
    {#each reports as { id, title, report } (id)}
      {@const glance = reportGlance(report)}
      {@const attention = attentionCount(report)}
      {@const run = report.run}
      {@const raised = openDecisions?.get(id) ?? 0}
      {#snippet face()}
        <span class="top xs">
          <span class="icon"><Icon name={reportIcon(report.icon)} size={13} /></span>
          <span class="trunc grow">{title}</span>
          <UnreadDot unread={!receipts.get(id)?.readAt} />
        </span>
        {#if run?.status === "held" || run?.status === "failed"}
          <span class="xs muted">{run.note ?? report.source}</span>
        {:else if glance}
          <span class="metric">{glance.value}</span>
          <span class="sub xs muted">
            {glance.label}
            {#if glance.delta}<span class="delta {goodness(glance.delta.good)}"><Icon name={directionIcon(glance.delta.dir)} size={10} /> {glance.delta.text}</span>{/if}
          </span>
        {:else}
          <span class="xs muted">{report.source}</span>
        {/if}
        {#if run || attention || raised}
          <span class="foot xs muted">
            {#if run}<span><Icon name={runIcon(run.status)} size={11} /> {runLabel(run.status)}</span>{/if}
            {#if attention}<span class="attention"><Icon name="warning" size={11} /> {attention} to look at</span>{/if}
            {#if raised}<span class="raised"><Icon name="tray" size={11} /> {raised} {raised === 1 ? "decision" : "decisions"}</span>{/if}
          </span>
        {/if}
      {/snippet}
      {#if href}
        <a class="card" href={href(id)}>{@render face()}</a>
      {:else}
        <button type="button" class="card" class:sel={selected === id} aria-current={selected === id ? "true" : undefined} onclick={() => onpick?.(id)}>{@render face()}</button>
      {/if}
    {/each}
  </div>
{/snippet}

{#if href}
  <section class="strip" aria-label="Report cards">
    <div class="title sm">{REPORTS_TITLE}</div>
    {@render cards()}
  </section>
{:else}
  <div class="strip">
    <div class="head">
      <strong class="sm">{REPORTS_TITLE}</strong>
      <span class="summary xs muted">{bundle ? `${bundle.title}: ` : ""}{reports.length} {reports.length === 1 ? "report" : "reports"} · {read} read · {flagged} with something to look at · nothing to decide here</span>
      <button type="button" class="btn ghost sm" aria-expanded={expanded} aria-controls={cardsId} onclick={() => (expanded = !expanded)}>{expanded ? "Collapse" : "Expand"}</button>
    </div>
    <section id={cardsId} aria-label="Report cards" hidden={!expanded}>{@render cards()}</section>
  </div>
{/if}

<style>
  .strip { background: var(--dp-surface); }
  .head { display: flex; align-items: center; gap: 4px 12px; padding: 6px 20px; }
  .head strong { flex: none; color: var(--dp-strong); font-weight: 500; }
  .summary { min-width: 0; overflow-wrap: anywhere; }
  .head button { flex: none; margin-left: auto; }
  .title { padding: 10px 20px 6px; color: var(--dp-strong); font-weight: 500; }
  .cards { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(176px, 1fr); gap: 8px; padding: 4px 20px 12px; overflow-x: auto; }
  .card { display: grid; align-content: start; gap: 4px; min-width: 0; padding: 9px 11px 8px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); text-align: left; cursor: pointer; color: inherit; box-shadow: var(--dp-shadow-sm); overflow-wrap: anywhere; }
  a.card { text-decoration: none; }
  .card:hover { border-color: var(--dp-border-strong); }
  .card.sel { border-color: var(--dp-accent); box-shadow: 0 0 0 2px var(--dp-accent-soft); }
  .top { display: flex; align-items: center; gap: 6px; color: var(--dp-strong); font-weight: 500; }
  .icon { flex: none; display: grid; place-items: center; width: 20px; height: 20px; border-radius: 6px; background: var(--dp-info-soft); color: var(--dp-info-text); }
  .metric { font-size: 20px; line-height: 1.2; color: var(--dp-strong); font-variant-numeric: tabular-nums; }
  .sub, .foot { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; }
  .foot { border-top: 1px solid var(--dp-border); padding-top: 6px; }
  .foot span, .delta { display: inline-flex; align-items: center; gap: 3px; }
  .delta.good { color: var(--dp-ok-text); }
  .delta.bad { color: var(--dp-danger-text); }
  .attention { color: var(--dp-warn-text); }
  .raised { color: var(--dp-accent); font-weight: 500; }
  /* Too narrow for one line: the summary takes a row of its own under the title and the button. */
  @container (max-width: 720px) {
    .head { flex-wrap: wrap; }
    .summary { order: 1; flex-basis: 100%; }
  }
</style>
