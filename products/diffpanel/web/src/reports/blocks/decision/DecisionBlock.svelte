<script lang="ts">
  import { isDecisionItem, type ReportBlock } from "diffpanel";
  import StaticDecision from "../../../export/StaticDecision.svelte";
  import DecisionBar from "../../../review/DecisionBar.svelte";
  import { actionLabel } from "../../../review/model";
  import Icon from "../../../shell/Icon.svelte";
  import { getRenderContext } from "../../model";
  import Placeholder from "../Placeholder.svelte";
  import ReportLink from "../ReportLink.svelte";

  let { block, from }: { block: Extract<ReportBlock, { type: "decision" }>; from: string } = $props();
  const context = getRenderContext();
  const item = $derived(context.items.find((item) => item.id === block.item));
  const controls = $derived(context.decisionControls?.(block.item));
</script>

{#if item && isDecisionItem(item) && controls}
  <section class="decision k-{controls.decision?.kind ?? (controls.stale ? 'stale' : 'open')}" data-block="decision" aria-label={item.title}>
    <div class="head row">
      <span class="eyebrow">Decision</span>
      <span class="grow"></span>
      <ReportLink link={{ to: item.id }} {from} cls="xs evidence-link">Open with evidence <Icon name="arrowRight" size={11} /></ReportLink>
    </div>
    <strong>{item.title}</strong>
    <p class="sm muted">{item.summary}</p>
    <p class="sm recommendation"><b>Recommended: {actionLabel(item, item.recommended)}.</b> {item.recommendationReason}</p>
    {#if controls.decision?.basis === "stale"}
      <p class="xs"><span class="chip warn">Decided on a stale basis</span></p>
    {/if}
    {#if controls.stale && !controls.locked}
      <p class="xs muted">The evidence is stale. A decision here will be marked as made on stale evidence.</p>
    {/if}
    {#key item.id}
      <DecisionBar {item} {...controls} />
    {/key}
  </section>
{:else if item && isDecisionItem(item) && context.mode === "export"}
  <StaticDecision {item} decision={context.decisions?.get(item.id)} items={context.items} {from} stale={context.stale?.has(item.id)} />
{:else}
  <Placeholder {block} {from} />
{/if}

<style>
  .decision { display: grid; gap: 6px; min-width: 0; padding: 11px 13px; border: 1px solid var(--dp-border); border-left: 3px solid var(--k); border-radius: 10px; background: var(--dp-card); overflow-wrap: anywhere; }
  .head { flex-wrap: wrap; }
  .head :global(.evidence-link) { display: inline-flex; align-items: center; gap: 3px; }
  strong, b { font-weight: 500; color: var(--dp-strong); }
  .recommendation { color: var(--dp-fg); }
</style>
