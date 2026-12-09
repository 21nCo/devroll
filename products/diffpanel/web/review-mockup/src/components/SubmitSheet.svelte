<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import Icon from "./Icon.svelte";
  let { review }: { review: Review } = $props();
  const open = $derived(review.openIds.length);
</script>

<div class="scrim" role="presentation" onclick={() => (review.confirmSubmit = false)}></div>
<div class="sheet" role="dialog" aria-modal="true" aria-label="Submit decisions">
  <h2>Submit {review.decidedCount} decision{review.decidedCount > 1 ? "s" : ""} to {review.request.requestedBy.agent}</h2>
  <p class="sm muted">{review.request.requestedBy.agent} has been receiving each decision as you made it. Submitting closes this revision: the record is the request snapshot plus these decisions.</p>
  {#if open}
    <p class="note sm"><Icon name="info" size={14} /> {open} item{open > 1 ? "s stay" : " stays"} open. {review.request.requestedBy.agent} brings {open > 1 ? "them" : "it"} back in the next revision.</p>
  {/if}
  {#if review.staleIds.some((id) => review.decisions[id]?.basis === "stale")}
    <p class="note warn sm"><Icon name="warning" size={14} /> You decided a stale item anyway; its decision is marked stale.</p>
  {/if}
  <div class="orca">
    <div class="eyebrow">Orca item {review.request.requestedBy.orcaItem?.id} gets this line</div>
    <p class="sm">Owner submitted in Diffpanel: {review.summaryLine()}</p>
  </div>
  <div class="row end">
    <button class="btn ghost" onclick={() => (review.confirmSubmit = false)}>Keep reviewing</button>
    <button class="btn primary" onclick={() => review.submit()}><Icon name="send" size={15} /> Submit</button>
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; background: rgb(15 20 30 / .28); z-index: 40; }
  .sheet { position: fixed; z-index: 41; top: 14vh; left: 50%; transform: translateX(-50%); width: min(520px, 92vw); display: grid; gap: 12px; padding: 20px; border-radius: 12px; background: var(--dp-card); box-shadow: var(--dp-shadow); }
  h2 { font-size: 17px; }
  .note { display: flex; gap: 7px; align-items: flex-start; padding: 8px 10px; border-radius: 7px; background: var(--dp-info-soft); color: var(--dp-info-text); }
  .note.warn { background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .orca { padding: 10px 12px; border: 1px solid var(--dp-border); border-radius: 8px; background: var(--dp-surface); display: grid; gap: 4px; }
  .end { justify-content: flex-end; }
</style>
