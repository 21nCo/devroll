<script lang="ts">
  import type { ReviewDecisions } from "diffpanel";
  import { tick, untrack } from "svelte";
  import { ApiError, type DecisionChange, type DecisionClient, type StoredReview } from "../lib/api";
  import ItemDetail from "./ItemDetail.svelte";
  import ItemList from "./ItemList.svelte";
  import { decisionsByItem } from "./model";

  let { review, client, onupdate, onreload }: {
    review: StoredReview;
    /** Absent when this page cannot send decisions; the bar is then read-only. */
    client?: DecisionClient;
    /** The daemon accepted a change and answered with the review's decisions. */
    onupdate: (decisions: ReviewDecisions) => void;
    /** The review changed under the page: load it again. */
    onreload: () => void;
  } = $props();

  const items = $derived(review.request.items);
  const decided = $derived(decisionsByItem(review));
  const locked = $derived(!client || review.decisions.state === "submitted");

  /** The first open item, otherwise the first item. */
  const firstOpen = () => items.find((item) => !decided.has(item.id))?.id ?? items[0]?.id ?? null;
  // The review opens on its first open item, and the selection stays put while the owner decides.
  let picked = $state<string | null>(untrack(firstOpen));
  // An item that a new revision removed falls back to the first open item.
  const selected = $derived(items.some((item) => item.id === picked) ? picked : firstOpen());
  const item = $derived(items.find((entry) => entry.id === selected));

  let busy = $state(false);
  let error = $state<{ itemId: string; message: string } | null>(null);
  let split: HTMLElement | undefined = $state();

  async function pick(itemId: string) {
    picked = itemId;
    error = null;
    await tick();
    // Bring the item's start into view when the page has scrolled down into the previous item.
    const scroller = split?.closest("main");
    if (!split || !scroller) return;
    const top = parseFloat(getComputedStyle(split).getPropertyValue("--pin-top")) || 0;
    const gap = split.getBoundingClientRect().top - top;
    if (gap < 0) scroller.scrollBy?.({ top: gap });
  }

  const CONFLICTS = new Set(["invalid_revision", "revision_conflict", "review_submitted", "already_decided", "not_decided"]);

  async function change(next: DecisionChange) {
    if (!client || busy) return;
    const { reviewId, revision } = review.request;
    busy = true;
    error = null;
    try {
      onupdate(await client.applyDecision(reviewId, revision, next));
    } catch (failure) {
      const conflict = failure instanceof ApiError && failure.code !== null && CONFLICTS.has(failure.code);
      error = {
        itemId: next.itemId,
        message: conflict
          ? "The review changed before this was saved. It is loading again; check the item and decide again."
          : `Could not save: ${failure instanceof Error ? failure.message : String(failure)}`,
      };
      if (conflict) onreload();
    } finally {
      busy = false;
    }
  }
</script>

<div class="split" bind:this={split}>
  <div class="listpane">
    <ItemList {review} {selected} onpick={pick} />
  </div>
  <div class="detailpane">
    {#if item}
      {#key item.id}
        <ItemDetail
          {review}
          {item}
          decision={decided.get(item.id)}
          {locked}
          {busy}
          error={error?.itemId === item.id ? error.message : null}
          onchange={change}
          onpick={pick}
        />
      {/key}
    {:else}
      <p class="muted sm">This review has no items.</p>
    {/if}
  </div>
</div>

<style>
  /* The review header's progress bar pins at the top of the page; the list pins under it. */
  .split { --pin-top: 56px; display: grid; grid-template-columns: 320px minmax(0, 1fr); align-items: start; border-top: 1px solid var(--dp-border); }
  .listpane { position: sticky; top: var(--pin-top); height: calc(100vh - var(--pin-top)); display: flex; flex-direction: column; border-right: 1px solid var(--dp-border); }
  .listpane > :global(*) { flex: 1; min-height: 0; }
  .detailpane { min-width: 0; min-height: calc(100vh - var(--pin-top)); display: flex; flex-direction: column; padding: 18px 24px 0; }
  .detailpane > :global(*) { flex: 1; }
  @media (max-width: 720px) {
    .split { grid-template-columns: minmax(0, 1fr); }
    .listpane { position: static; height: auto; max-height: 40vh; border-right: 0; border-bottom: 1px solid var(--dp-border); }
    .detailpane { padding: 14px 16px 0; min-height: 0; }
  }
</style>
