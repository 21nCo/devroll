<script lang="ts">
  import type { ReportReceipt, ReviewReportItem } from "diffpanel";
  import Icon from "../../shell/Icon.svelte";
  import { reportIcon, runLabel } from "../model";
  import { attentionCount, REPORTS_TITLE, reportGlance } from "./model";
  import UnreadDot from "./UnreadDot.svelte";

  let { reports, receipts, selected, onpick }: {
    reports: readonly ReviewReportItem[];
    receipts: ReadonlyMap<string, ReportReceipt>;
    selected: string | null;
    onpick: (itemId: string) => void;
  } = $props();
</script>

<section aria-label={REPORTS_TITLE}>
  <div class="head xs"><span>{REPORTS_TITLE}</span><span class="faint">{reports.filter(({ id }) => receipts.get(id)?.readAt).length}/{reports.length} read</span></div>
  {#each reports as { id, title, report } (id)}
    {@const receipt = receipts.get(id)}
    {@const glance = reportGlance(report)}
    {@const attention = attentionCount(report)}
    {@const asked = receipt?.decisionAsked.length ?? 0}
    <button type="button" class="report" class:sel={selected === id} aria-current={selected === id ? "true" : undefined} data-item={id} onclick={() => onpick(id)}>
      <span class="icon"><Icon name={reportIcon(report.icon)} size={11} /></span>
      <span class="text">
        <span class="title sm">{title} <UnreadDot unread={!receipt?.readAt} /></span>
        <span class="xs muted">{report.source}</span>
        <span class="meta xs muted">
          {#if report.run?.status === "held" || report.run?.status === "failed"}
            <span>{runLabel(report.run.status)}</span>
          {:else if glance}
            <span><b>{glance.value}</b> {glance.label}</span>
          {/if}
          {#if report.run?.status === "partial"}<span>{runLabel(report.run.status)}</span>{/if}
          {#if attention}<span class="flag attention"><Icon name="warning" size={10} /> {attention} to look at</span>{/if}
          {#if receipt?.acknowledgedAt}<span class="flag"><Icon name="check" size={10} /> acknowledged</span>{/if}
          {#if asked}<span class="flag asked"><Icon name="chat" size={10} /> {asked} asked</span>{/if}
        </span>
      </span>
    </button>
  {/each}
</section>

<style>
  .head { display: flex; justify-content: space-between; gap: 8px; padding: 10px 8px 4px; font-weight: 500; color: var(--dp-muted); }
  .report { display: flex; align-items: flex-start; gap: 9px; width: 100%; padding: 8px; border: 0; border-radius: 7px; background: transparent; text-align: left; cursor: pointer; }
  .report:hover { background: var(--dp-hover); }
  .report.sel { background: var(--dp-card); box-shadow: inset 0 0 0 1px var(--dp-border-strong), var(--dp-shadow-sm); }
  .icon { flex: none; display: grid; place-items: center; width: 16px; height: 16px; margin-top: 1px; border-radius: 4px; background: var(--dp-info-soft); color: var(--dp-info-text); }
  .text { display: grid; gap: 3px; min-width: 0; overflow-wrap: anywhere; }
  .title { color: var(--dp-strong); line-height: 1.3; }
  .meta { display: flex; flex-wrap: wrap; gap: 4px 6px; }
  .meta:empty { display: none; }
  .flag { display: inline-flex; align-items: center; gap: 3px; }
  .attention { color: var(--dp-warn-text); }
  .asked { color: var(--dp-accent); }
</style>
