<script lang="ts">
  import { render, anchorId } from "../../lib/report";
  import DecisionBar from "../DecisionBar.svelte";
  import Icon from "../Icon.svelte";
  import A from "./A.svelte";
  let { item: id, rid }: { item: string; rid: string } = $props();
  const ctx = render();
  const review = ctx.review;
  const item = $derived(review.item(id));
  const d = $derived(review.decisions[id]);
  const rec = $derived(item.actions.find((a) => a.id === item.recommended));
  const icon = { accept: "check", reject: "x", later: "later", custom: "custom" } as const;
</script>

<section class="dec k-{d?.kind ?? 'open'}" id={anchorId(rid, `decision-${id}`)}>
  <div class="head">
    <span class="mk">{#if d}<Icon name={icon[d.kind]} size={11} />{/if}</span>
    <span class="eyebrow">Decision</span>
    <span class="grow"></span>
    <A link={{ to: id }} from={rid} cls="xs open">Open with evidence <Icon name="arrowRight" size={11} /></A>
  </div>
  <strong class="t">{item.title}</strong>
  <p class="sm muted">{item.summary}</p>
  {#if ctx.mode === "app"}
    <DecisionBar {review} {item} compact />
  {:else}
    <p class="sm static">
      {#if d}<b>Decided: {d.label}.</b> {d.outcome}{#if d.comment} <span class="muted">“{d.comment}”</span>{/if}
      {:else}<b>Open.</b> Recommended: {rec?.label}. {rec?.outcome}{/if}
    </p>
    <p class="xs muted">Options: {item.actions.map((a) => a.label).join(" · ")}</p>
  {/if}
</section>

<style>
  .dec { display: grid; gap: 6px; padding: 11px 13px; border: 1px solid var(--dp-border); border-left: 3px solid var(--k); border-radius: 10px; background: var(--dp-card); }
  .head { display: flex; align-items: center; gap: 7px; }
  .mk { display: grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; border: 1.5px dashed var(--k); color: #fff; }
  .dec:not(.k-open) .mk { border-style: solid; background: var(--k); }
  .t { font-weight: 500; color: var(--dp-strong); font-size: var(--dp-text); }
  .static b { font-weight: 500; color: var(--k-text); }
  :global(.dplink.open) { display: inline-flex; align-items: center; gap: 3px; }
</style>
