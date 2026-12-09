<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import { preview } from "../lib/json";
  import Icon from "./Icon.svelte";
  let { review, onclose }: { review: Review; onclose: () => void } = $props();
  let tab = $state<"decisions" | "item" | "envelope">("decisions");
  const envelope = $derived({ ...review.request, items: `[${review.items.length} items, see "This item"]`, stale: undefined, visuals: review.request.visuals ? `[${review.request.visuals.length} visuals]` : undefined });
</script>

<aside class="drawer" aria-label="JSON">
  <div class="head">
    <div class="tabs">
      <button class:on={tab === "decisions"} onclick={() => (tab = "decisions")}>Decisions (live)</button>
      <button class:on={tab === "item"} onclick={() => (tab = "item")}>Request: this item</button>
      <button class:on={tab === "envelope"} onclick={() => (tab = "envelope")}>Request: envelope</button>
    </div>
    <button class="btn ghost sm" onclick={onclose} aria-label="Close"><Icon name="x" size={14} /></button>
  </div>
  <p class="xs muted note">
    {#if tab === "decisions"}What <code>wait_for_decisions</code> hands the agent. It updates as you decide.{:else if tab === "item"}The agent's request for the selected item, in the proposed <code>diffpanel.review/1</code> shape (long arrays shortened here).{:else}The request around the items: who asked, what it is about, what it was written against.{/if}
  </p>
  <pre>{tab === "decisions" ? JSON.stringify(review.decisionsJson(), null, 2) : tab === "item" ? preview(review.current) : preview(envelope)}</pre>
</aside>

<style>
  .drawer { display: flex; flex-direction: column; min-height: 0; border-left: 1px solid var(--dp-border); background: var(--dp-surface); }
  .head { display: flex; align-items: center; gap: 6px; padding: 8px; border-bottom: 1px solid var(--dp-border); }
  .tabs { display: flex; gap: 2px; flex: 1; }
  .tabs button { height: 26px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .tabs button.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .note { padding: 8px 12px 0; }
  pre { flex: 1; margin: 0; padding: 10px 12px 20px; overflow: auto; font-size: 11.5px; line-height: 1.5; color: var(--dp-strong); white-space: pre; }
</style>
