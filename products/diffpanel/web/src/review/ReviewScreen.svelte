<script lang="ts">
  import type { ReviewDecisions } from "diffpanel";
  import { tick, untrack } from "svelte";
  import { isConflict, type DecisionChange, type DecisionClient, type StaleClient, type StoredReview } from "../lib/api";
  import type { ReviewBasisCheck } from "../stale/model";
  import ReportDetail from "../reports/ReportDetail.svelte";
  import type { ReportLink } from "diffpanel";
  import { isReportItem, revealAnchor } from "../reports/model";
  import ItemDetail from "./ItemDetail.svelte";
  import ItemList from "./ItemList.svelte";
  import { decisionItems, decisionsByItem } from "./model";

  let { review, client, checkingBasis = false, basisCheck, basisError, onrefresh, onupdate, onreload }: {
    review: StoredReview;
    /** Absent when this page cannot send decisions; the bar is then read-only. */
    client?: DecisionClient;
    checkingBasis?: boolean;
    basisCheck?: ReviewBasisCheck;
    basisError?: string;
    onrefresh?: StaleClient["requestRefresh"];
    /** The daemon accepted a change and answered with the review's decisions. */
    onupdate: (decisions: ReviewDecisions) => void;
    /** The review changed under the page: load it again. */
    onreload: () => void;
  } = $props();

  const items = $derived(decisionItems(review));
  const decided = $derived(decisionsByItem(review));
  const locked = $derived(!client || review.decisions.state === "submitted");

  const reports = $derived(review.request.items.filter(isReportItem));

  /** The first open item, otherwise the first item; a review without decision items opens on its first report. */
  const firstOpen = () => items.find((item) => !decided.has(item.id))?.id ?? items[0]?.id ?? reports[0]?.id ?? null;
  // The review opens on its first open item, and the selection stays put while the owner decides.
  let picked = $state<string | null>(untrack(firstOpen));
  // An item that a new revision removed falls back to the first open item.
  const selected = $derived(review.request.items.some((item) => item.id === picked) ? picked : firstOpen());
  const item = $derived(items.find((entry) => entry.id === selected));
  const report = $derived(item ? undefined : reports.find((entry) => entry.id === selected));
  // Keep the fallback once it is shown, so deciding that item does not move the selection on.
  $effect(() => {
    if (selected !== picked) picked = selected;
  });

  let busy = $state(false);
  let error = $state<{ itemId: string; message: string; revision?: number } | null>(null);
  let refreshed = $state<{ revision: number; items: Set<string> }>();
  /** Unsaved comments by item, kept while the owner looks at other items. */
  let drafts = $state(new Map<string, string>());
  let pane: HTMLElement | undefined = $state();

  function setDraft(itemId: string, text: string | null) {
    const next = new Map(drafts);
    if (text === null) next.delete(itemId);
    else next.set(itemId, text);
    drafts = next;
  }

  /** Opens an item. From inside the detail, focus moves to the new item's title, since the old detail is gone. */
  async function pick(itemId: string, fromDetail = false) {
    picked = itemId;
    error = null;
    await tick();
    if (fromDetail) pane?.querySelector<HTMLElement>("h2[tabindex='-1']")?.focus({ preventScroll: true });
    // Bring the item's start into view when the page has scrolled down into the previous item.
    const scroller = pane?.closest("main");
    if (!pane || !scroller) return;
    const top = parseFloat(getComputedStyle(pane).getPropertyValue("--pin-top")) || 0;
    const gap = pane.getBoundingClientRect().top - top;
    // Above the pinned bar, or below the visible part of the page (the stacked layout puts the list first).
    const below = pane.getBoundingClientRect().top > scroller.getBoundingClientRect().bottom - 80;
    if (gap < 0 || below) scroller.scrollBy?.({ top: gap });
  }

  /** Until linked-report navigation lands, a link opens its target item and then shows the anchor it names. */
  async function follow(link: ReportLink, from: string) {
    if (link.to === undefined) return;
    // A link to the report itself, with no anchor, goes back to its start.
    if (link.to !== from || link.at === undefined) await pick(link.to, true);
    if (link.at !== undefined && pane) revealAnchor(pane, link.to, link.at);
  }

  async function change(next: DecisionChange) {
    if (!client || busy || checkingBasis) return;
    const { reviewId, revision } = review.request;
    busy = true;
    error = null;
    // The comment this change saves: once it is stored, the box shows the stored comment again, unless the
    // owner typed on while it was being sent.
    const sent = next.type === "clear" ? null : next.comment ?? "";
    try {
      onupdate(await client.applyDecision(reviewId, revision, next));
      const draft = drafts.get(next.itemId);
      if (sent !== null && draft !== undefined && draft.trim() === sent.trim()) setDraft(next.itemId, null);
    } catch (failure) {
      const conflict = isConflict(failure);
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

  async function refresh(itemId: string) {
    if (!onrefresh || busy || locked || checkingBasis) return;
    const { reviewId, revision } = review.request;
    busy = true;
    error = null;
    try {
      await onrefresh(reviewId, revision, itemId);
      const sent = refreshed?.revision === revision ? refreshed.items : [];
      refreshed = { revision, items: new Set([...sent, itemId]) };
    } catch (failure) {
      if (review.request.revision === revision) {
        error = { itemId, revision, message: `Could not request a refresh: ${failure instanceof Error ? failure.message : String(failure)}` };
        if (isConflict(failure)) onreload();
      }
    } finally {
      busy = false;
    }
  }
</script>

<div class="frame">
<div class="split">
  <div class="listpane">
    <ItemList {review} {selected} onpick={pick} />
  </div>
  <div class="detailpane" bind:this={pane}>
    {#if item}
      {#key item.id}
        <ItemDetail
          {review}
          {item}
          decision={decided.get(item.id)}
          checks={basisCheck?.items.find(({ itemId }) => itemId === item.id)?.checks ?? []}
          basisError={item.basis.some(({ kind }) => kind === "git" || kind === "linear") ? basisError : undefined}
          refreshRequested={refreshed?.revision === review.request.revision && refreshed.items.has(item.id)}
          onrefresh={onrefresh && !locked ? () => void refresh(item.id) : undefined}
          {locked}
          busy={busy || checkingBasis}
          error={error?.itemId === item.id && (error.revision === undefined || error.revision === review.request.revision) ? error.message : null}
          draft={drafts.get(item.id) ?? null}
          ondraft={(text) => setDraft(item.id, text)}
          onchange={change}
          onpick={(itemId) => pick(itemId, true)}
        />
      {/key}
    {:else if report}
      {#key report.id}
        <ReportDetail item={report} items={review.request.items} navigate={(link, from) => void follow(link, from)} />
      {/key}
    {:else}
      <p class="muted sm">This review has no items.</p>
    {/if}
  </div>
</div>
</div>

<style>
  /* The review header's progress bar pins at the top of the page; the list pins under it. */
  /* The layout follows the width the shell leaves beside its sidebar, not the window's. */
  .frame { container-type: inline-size; }
  .split { --pin-top: var(--dp-bar-height, 56px); display: grid; grid-template-columns: 320px minmax(0, 1fr); align-items: start; border-top: 1px solid var(--dp-border); }
  .listpane { position: sticky; top: var(--pin-top); height: calc(100vh - var(--pin-top)); display: flex; flex-direction: column; border-right: 1px solid var(--dp-border); }
  .listpane > :global(*) { flex: 1; min-height: 0; }
  .detailpane { min-width: 0; min-height: calc(100vh - var(--pin-top)); display: flex; flex-direction: column; padding: 18px 24px 0; }
  .detailpane > :global(*) { flex: 1; }
  @container (max-width: 720px) {
    .split { grid-template-columns: minmax(0, 1fr); }
    .listpane { position: static; height: auto; max-height: 40vh; border-right: 0; border-bottom: 1px solid var(--dp-border); }
    .detailpane { padding: 14px 16px 0; min-height: 0; }
  }
</style>
