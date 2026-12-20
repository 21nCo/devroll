<script lang="ts">
  import type { ReportReceipt, ReviewReportItem } from "diffpanel";
  import Icon from "../../shell/Icon.svelte";
  import { directionIcon, goodness, reportIcon, runIcon, runLabel } from "../model";
  import UnreadDot from "../list/UnreadDot.svelte";
  import { attentionCount, reportGlance, REPORTS_TITLE } from "../list/model";

  // The cards pick a report in the app and are links to its anchor in an HTML export (`href` is set).
  let { reports, receipts, selected = null, onpick, href }: {
    reports: readonly ReviewReportItem[];
    receipts: ReadonlyMap<string, ReportReceipt>;
    selected?: string | null;
    onpick?: (itemId: string) => void;
    href?: (itemId: string) => string;
  } = $props();
</script>

<section class="strip" aria-label="Report cards">
  <div class="title sm">{REPORTS_TITLE}</div>
  <div class="cards">
    {#each reports as { id, title, report } (id)}
      {@const glance = reportGlance(report)}
      {@const attention = attentionCount(report)}
      {@const run = report.run}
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
        {#if run || attention}
          <span class="foot xs muted">
            {#if run}<span><Icon name={runIcon(run.status)} size={11} /> {runLabel(run.status)}</span>{/if}
            {#if attention}<span class="attention"><Icon name="warning" size={11} /> {attention} to look at</span>{/if}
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
</section>

<style>
  .strip { background: var(--dp-surface); }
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
</style>
