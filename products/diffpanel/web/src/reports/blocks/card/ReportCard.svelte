<script lang="ts">
  import type { ReportBlock } from "diffpanel";
  import Icon from "../../../shell/Icon.svelte";
  import { attentionCount, reportGlance } from "../../list/model";
  import { getRenderContext, isReportItem, reportIcon, runLabel } from "../../model";
  import Placeholder from "../Placeholder.svelte";
  import ReportLink from "../ReportLink.svelte";

  let { block, from }: { block: Extract<ReportBlock, { type: "report" }>; from: string } = $props();
  const context = getRenderContext();
  const target = $derived(context.items.find((item) => item.id === block.to));
</script>

{#if target && isReportItem(target) && (context.navigate || context.mode === "export")}
  {@const report = target.report}
  {@const glance = reportGlance(report)}
  {@const attention = attentionCount(report)}
  <div data-block="report">
    <ReportLink link={{ to: target.id }} {from} cls="report-card">
      <span class="row xs"><Icon name={reportIcon(report.icon)} size={14} /><strong>{target.title}</strong></span>
      {#if report.run?.status === "held" || report.run?.status === "failed"}
        <span class="value">{runLabel(report.run.status)}</span>
      {:else if glance}
        <span class="value">{glance.value} <span class="xs muted">{glance.label}</span></span>
      {/if}
      {#if attention || block.note}
        <span class="xs muted">{attention ? `${attention} to look at` : ""}{#if block.note}{attention ? " · " : ""}{block.note}{/if}</span>
      {/if}
    </ReportLink>
  </div>
{:else}
  <Placeholder {block} {from} />
{/if}

<style>
  :global(.report-card.rlink) { display: grid; gap: 6px; min-width: 0; padding: 10px 12px; border: 1px solid var(--dp-border); border-radius: 10px; color: var(--dp-strong); background: var(--dp-surface); text-decoration: none; overflow-wrap: anywhere; }
  :global(.report-card.rlink:hover) { border-color: var(--dp-accent); }
  strong { font-weight: 600; }
  .value { font-size: 17px; font-weight: 600; }
</style>
