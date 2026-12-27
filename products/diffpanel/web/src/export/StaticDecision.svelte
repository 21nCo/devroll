<script lang="ts">
  import type { ReviewDecision, ReviewDecisionItem, ReviewRequestItem } from "diffpanel";
  import EvidenceList from "../evidence/EvidenceList.svelte";
  import ReportLink from "../reports/blocks/ReportLink.svelte";
  import { anchorId, getRenderContext, itemTitle } from "../reports/model";
  import { actionLabel } from "../review/model";
  import Icon from "../shell/Icon.svelte";
  import StaticScreenshots from "./screenshots/StaticScreenshots.svelte";

  // A decision as it stood when the file was exported: read-only, with no controls. `full` adds the actions, the proposal,
  // the sources and the evidence, and is the decision's anchor; the short form sits inside a report.
  let { item, decision, items, from, full = false, stale = false }: {
    item: ReviewDecisionItem;
    decision: ReviewDecision | undefined;
    items: readonly ReviewRequestItem[];
    /** The report the short form sits in, or the decision itself. */
    from: string;
    full?: boolean;
    stale?: boolean;
  } = $props();
  const context = getRenderContext();
  // The short form links to the decision's own entry, which a one-report file does not hold.
  const linked = $derived(context.includes?.(item.id) !== false);
  const kind = $derived(decision?.kind ?? (stale ? "stale" : "open"));
</script>

<section class="decision k-{kind}" id={full ? anchorId(item.id) : undefined} data-block={full ? undefined : "decision"} data-decision={item.id} aria-label={item.title}>
  <div class="head row xs">
    <span class="eyebrow">Decision</span>
    {#if full && item.fromReport}<span class="muted">From <ReportLink link={{ to: item.fromReport }} {from}>{itemTitle(items, item.fromReport)}</ReportLink></span>{/if}
    <span class="grow"></span>
    {#if !full && linked}<ReportLink link={{ to: item.id }} {from} cls="evidence-link">Open with evidence <Icon name="arrowRight" size={11} /></ReportLink>{/if}
  </div>
  <h3>{item.title}</h3>
  <p class="sm muted summary">{item.summary}</p>
  <p class="sm" data-status>
    {#if decision}
      <b>Decided: {decision.label}.</b> {decision.outcome}
      {#if decision.basis === "stale"}<span class="chip warn">Decided on a stale basis</span>{:else if stale}<span class="chip warn">Evidence is stale now</span>{/if}
    {:else}
      <b>{stale ? "Open, and the evidence is stale." : "Open."} Recommended: {actionLabel(item, item.recommended)}.</b> {item.recommendationReason}
    {/if}
  </p>
  {#if decision?.comment}<p class="sm comment" data-comment>“{decision.comment}”</p>{/if}
  {#if full}
    {#if item.proposal}<p class="proposal sm"><span class="eyebrow">Proposal</span> {item.proposal}</p>{/if}
    <ul class="actions xs muted">
      {#each item.actions as action (action.id)}<li><b>{action.label}</b>: {action.outcome}</li>{/each}
    </ul>
    {#if item.related?.length}
      <p class="xs related"><span class="eyebrow">Related</span>
        {#each item.related as source, index (index)}<a href={source.url} target="_blank" rel="noopener noreferrer">{source.label}</a>{#if source.note}<span class="muted"> · {source.note}</span>{/if}{#if index < item.related.length - 1}, {/if}{/each}
      </p>
    {/if}
    {#if item.evidence?.length}
      <EvidenceList evidence={item.evidence}>
        {#snippet screenshots(block)}<StaticScreenshots {block} />{/snippet}
      </EvidenceList>
    {/if}
  {/if}
</section>

<style>
  .decision { display: grid; gap: 6px; min-width: 0; padding: 11px 13px; border: 1px solid var(--dp-border); border-left: 3px solid var(--k); border-radius: 10px; background: var(--dp-card); overflow-wrap: anywhere; scroll-margin-top: 12px; }
  .head { flex-wrap: wrap; }
  .head :global(.evidence-link) { display: inline-flex; align-items: center; gap: 3px; }
  h3 { font-size: 15px; }
  b { font-weight: 500; color: var(--dp-strong); }
  .summary, .proposal, .comment { white-space: pre-line; }
  .actions { margin: 0; padding-left: 16px; }
</style>
