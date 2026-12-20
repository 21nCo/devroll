<script lang="ts">
  import type { ReportLink, ReviewDecisions } from "diffpanel";
  import { tick, untrack } from "svelte";
  import { isConflict, type DecisionChange, type DecisionClient, type ReportChange, type ReportClient, type SeriesClient, type StaleClient, type StoredReview } from "../lib/api";
  import type { ItemDestination } from "../lib/route";
  import type { ReviewBasisCheck } from "../stale/model";
  import ReportDetail from "../reports/ReportDetail.svelte";
  import ReportStrip from "../reports/strip/ReportStrip.svelte";
  import { isReportItem, revealAnchor } from "../reports/model";
  import BackChip from "../reports/nav/BackChip.svelte";
  import { standaloneReport } from "../reports/standalone/model";
  import type { ItemNavigation } from "../reports/nav/model";
  import RoadmapBand from "../visuals/RoadmapBand.svelte";
  import ItemDetail from "./ItemDetail.svelte";
  import ItemList from "./ItemList.svelte";
  import { decisionsInListOrder, decisionsByItem, matchesFilter, type DecisionControls, type ItemFilter } from "./model";

  let { review, client, reportClient, submitting = false, reportWriting = false, checkingBasis = false, basisCheck, basisError, onrefresh, loadSeries, onupdate, onreload, navigation, onexport, shownReport = $bindable() }: {
    review: StoredReview;
    /** Absent when this page cannot send decisions; the bar is then read-only. */
    client?: DecisionClient;
    reportClient?: ReportClient;
    submitting?: boolean;
    reportWriting?: boolean;
    checkingBasis?: boolean;
    basisCheck?: ReviewBasisCheck;
    basisError?: string;
    onrefresh?: StaleClient["requestRefresh"];
    /** Absent when this page cannot read series: a report in a series then shows no list. */
    loadSeries?: SeriesClient["getSeries"];
    /** The daemon accepted a change and answered with the review's decisions. */
    onupdate: (decisions: ReviewDecisions) => void;
    /** The review changed under the page: load it again. */
    onreload: () => void;
    navigation?: ItemNavigation;
    /** Absent when this page cannot export: the report footer then has no Export button. */
    onexport?: (opener: HTMLElement) => void;
    /** The ID of the report on screen, for the export sheet; undefined while a decision is. */
    shownReport?: string;
  } = $props();

  const items = $derived(decisionsInListOrder(review));
  const decided = $derived(decisionsByItem(review));
  const stale = $derived(new Set(review.decisions.stale));
  const submitted = $derived(review.decisions.state === "submitted");
  const reportLocked = $derived(submitting || submitted);
  const locked = $derived(!client || reportLocked);

  const reports = $derived(review.request.items.filter(isReportItem));
  /** A standalone report opens full width: no list, no report strip, nothing to submit. */
  const standalone = $derived(!!standaloneReport(review.request));
  const receipts = $derived(new Map(review.decisions.reports?.map((receipt) => [receipt.itemId, receipt])));

  /** The first open item, otherwise the first item; a review without decision items opens on its first report. */
  const firstOpen = () => items.find((item) => !decided.has(item.id))?.id ?? items[0]?.id ?? reports[0]?.id ?? null;
  // The review opens on its first open item, and the selection stays put while the owner decides.
  let picked = $state<string | null>(untrack(() => navigation?.destination?.itemId ?? firstOpen()));
  let filter = $state<ItemFilter>("all");
  const routedItem = $derived(navigation?.destination?.itemId);
  // A standalone report has nothing else to open, so a stale item URL shows the report instead of a dead end.
  const missingDestination = $derived(!standalone && routedItem !== undefined && !review.request.items.some((item) => item.id === routedItem));
  // Keep a stale explicit URL visible as unavailable. The base page can still fall back to its first open item.
  const selected = $derived.by(() => {
    if (missingDestination) return null;
    return review.request.items.some((item) => item.id === picked) ? picked : firstOpen();
  });
  const item = $derived(items.find((entry) => entry.id === selected));
  const report = $derived(item ? undefined : reports.find((entry) => entry.id === selected));
  $effect.pre(() => {
    shownReport = report?.id;
  });
  const backReport = $derived(reports.find((entry) => entry.id === navigation?.backTo && entry.id !== selected));
  // Keep the fallback once it is shown, so deciding that item does not move the selection on.
  $effect(() => {
    if (!navigation?.destination && selected !== picked) picked = selected;
  });

  let busy = $state(false);
  let reportWriteRevision = $state<number | null>(null);
  const reportBusy = $derived(reportWriting || reportWriteRevision === review.request.revision);
  let error = $state<{ itemId: string; message: string; revision?: number } | null>(null);
  let refreshed = $state<{ revision: number; items: Set<string> }>();
  type ReportFailure = { itemId: string; revision: number; message: string };
  let readFailure = $state<ReportFailure | null>(null);
  let actionFailure = $state<ReportFailure | null>(null);
  let attemptedRead: { itemId: string; revision: number } | undefined;
  const pendingReads = new Set<string>();

  $effect(() => {
    const itemId = report?.id;
    const revision = review.request.revision;
    if (attemptedRead?.itemId !== itemId || attemptedRead?.revision !== revision) attemptedRead = undefined;
    if (!itemId || !reportClient || receipts.get(itemId)?.readAt || attemptedRead) return;
    attemptedRead = { itemId, revision };
    untrack(() => void changeReport({ type: "read-report", itemId }));
  });
  /** Unsaved comments by item, kept while the owner looks at other items. */
  let drafts = $state(new Map<string, string>());
  let pane: HTMLElement | undefined = $state();
  let scrollRequest = 0;
  let focusNext = true;
  let hadDestination = false;

  $effect.pre(() => {
    const destination = navigation?.destination;
    if ((destination && !missingDestination) || (!destination && hadDestination)) {
      const focus = focusNext;
      untrack(() => void showItem(destination?.itemId ?? firstOpen(), focus, destination?.anchor));
    }
    hadDestination = destination !== undefined;
    focusNext = true;
  });

  function setDraft(itemId: string, text: string | null) {
    const next = new Map(drafts);
    if (text === null) next.delete(itemId);
    else next.set(itemId, text);
    drafts = next;
  }

  const decisionControls = (itemId: string): DecisionControls => ({
    decision: decided.get(itemId),
    stale: stale.has(itemId),
    locked,
    busy: busy || checkingBasis,
    error: error?.itemId === itemId && (error.revision === undefined || error.revision === review.request.revision) ? error.message : null,
    draft: submitted ? null : drafts.get(itemId) ?? null,
    ondraft: (text) => setDraft(itemId, text),
    onchange: change,
  });

  /** Applies a selection and reveals its destination after the new detail has rendered. */
  async function showItem(itemId: string | null, focus: boolean, anchor?: string) {
    const request = ++scrollRequest;
    if (itemId !== null && items.some((entry) => entry.id === itemId) && !matchesFilter(filter, itemId, decided, stale)) filter = "all";
    if (picked !== itemId) {
      readFailure = null;
      actionFailure = null;
    }
    if (picked !== itemId || anchor === undefined) error = null;
    picked = itemId;
    await tick();
    if (request !== scrollRequest || !pane) return;
    if (itemId !== null && selected === itemId && anchor !== undefined && revealAnchor(pane, itemId, anchor)) return;
    if (focus) pane.querySelector<HTMLElement>("h2[tabindex='-1']")?.focus({ preventScroll: true });
    // Bring the item's start into view when the page has scrolled down into the previous item.
    const scroller = pane.closest("main");
    if (!scroller) return;
    const top = parseFloat(getComputedStyle(pane).getPropertyValue("--pin-top")) || 0;
    const gap = pane.getBoundingClientRect().top - top;
    // Above the pinned bar, or below the visible part of the page (the stacked layout puts the list first).
    const below = pane.getBoundingClientRect().top > scroller.getBoundingClientRect().bottom - 80;
    if (gap < 0 || below) scroller.scrollBy?.({ top: gap });
  }

  function visit(destination: ItemDestination, focus: boolean, linked = false) {
    if (!navigation) return showItem(destination.itemId, focus, destination.anchor);
    focusNext = focus;
    navigation.open(destination, selected, linked);
  }

  function pick(itemId: string, fromDetail = false) {
    return visit({ itemId }, fromDetail);
  }

  function pickReport(itemId: string) {
    return pick(itemId, true);
  }

  function follow(link: ReportLink, from: string) {
    if (link.to === undefined || !review.request.items.some((entry) => entry.id === link.to)) return;
    return visit({ itemId: link.to, anchor: link.at }, true, from === selected);
  }

  async function change(next: DecisionChange) {
    if (!client || busy || locked || checkingBasis) return;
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

  async function changeReport(next: ReportChange) {
    const read = next.type === "read-report";
    if (!reportClient || report?.id !== next.itemId) return;
    if (!read && (reportBusy || reportLocked)) return;
    const { reviewId, revision } = review.request;
    // Opening another report can record its own receipt while the previous write is still in flight.
    const readKey = read ? JSON.stringify([revision, next.itemId]) : null;
    if (readKey) {
      if (pendingReads.has(readKey)) return;
      pendingReads.add(readKey);
      readFailure = null;
    } else {
      reportWriteRevision = revision;
      actionFailure = null;
    }
    try {
      onupdate(await reportClient.applyReportChange(reviewId, revision, next));
    } catch (failure) {
      const conflict = isConflict(failure);
      if (review.request.revision === revision && report?.id === next.itemId) {
        const details = {
          itemId: next.itemId, revision, read,
          message: conflict
            ? "The review changed before this was saved. It is loading again."
            : `Could not ${read ? "mark this report read" : "save this report action"}: ${failure instanceof Error ? failure.message : String(failure)}`,
        };
        if (read) readFailure = details;
        else actionFailure = details;
      }
      if (conflict) onreload();
    } finally {
      if (readKey) pendingReads.delete(readKey);
      else if (reportWriteRevision === revision) reportWriteRevision = null;
    }
  }
</script>

{#snippet back()}
  {#if navigation && (backReport || navigation.backTitle)}<BackChip title={backReport?.title ?? navigation.backTitle ?? ""} onback={navigation.back} />{/if}
{/snippet}

<div class="frame">
{#if review.request.visuals?.length}
  <RoadmapBand {review} {selected} onpick={(itemId) => pick(itemId, true)} />
{/if}
{#if reports.length && !standalone}<ReportStrip {reports} {receipts} {selected} onpick={pickReport} />{/if}
<div class="split" class:standalone>
  {#if !standalone}
    <div class="listpane">
      <ItemList {review} {reports} {receipts} {selected} bind:filter onpick={pick} onreportpick={pickReport} />
    </div>
  {/if}
  <div class="detailpane" bind:this={pane}>
    {#if missingDestination}
      <div class="missing-item">
        <p class="muted sm" role="status">This item is no longer available in the review.</p>
        {@render back()}
      </div>
    {:else if item}
      {#key item.id}
        <ItemDetail
          {review}
          {item}
          {back}
          {...decisionControls(item.id)}
          checks={basisCheck?.items.find(({ itemId }) => itemId === item.id)?.checks ?? []}
          basisError={item.basis.some(({ kind }) => kind === "git" || kind === "linear") ? basisError : undefined}
          refreshRequested={refreshed?.revision === review.request.revision && refreshed.items.has(item.id)}
          onrefresh={onrefresh && !locked ? () => void refresh(item.id) : undefined}
          onpick={(itemId) => pick(itemId, true)}
        />
      {/key}
    {:else if report}
      {#key report.id}
        <ReportDetail
          item={report}
          items={review.request.items}
          reviewId={navigation ? review.request.reviewId : undefined}
          bundle={review.request.bundle}
          {back}
          navigate={(link, from) => void follow(link, from)}
          {decisionControls}
          {onexport}
          {loadSeries}
          revision={review.request.revision}
          onopeninstance={navigation?.openInstance && ((instance) => navigation.openInstance?.(instance, { itemId: report.id, title: report.title }))}
          receiptControls={reportClient && { receipt: receipts.get(report.id), busy: reportBusy, locked: reportLocked, onchange: changeReport }}
        />
        {#if readFailure?.itemId === report.id && readFailure.revision === review.request.revision && !receipts.get(report.id)?.readAt}
          <div class="report-error sm" role="alert">
            {readFailure.message}
            <button class="btn sm" type="button" onclick={() => changeReport({ type: "read-report", itemId: report.id })}>Retry marking read</button>
          </div>
        {/if}
        {#if actionFailure?.itemId === report.id && actionFailure.revision === review.request.revision}
          <p class="report-error sm" role="alert">{actionFailure.message}</p>
        {/if}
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
  .split.standalone { grid-template-columns: minmax(0, 1fr); }
  .listpane { position: sticky; top: var(--pin-top); height: calc(100vh - var(--pin-top)); display: flex; flex-direction: column; border-right: 1px solid var(--dp-border); }
  .listpane > :global(*) { flex: 1; min-height: 0; }
  .detailpane { min-width: 0; min-height: calc(100vh - var(--pin-top)); display: flex; flex-direction: column; padding: 18px 24px 0; }
  .detailpane > :global(*) { flex: 1; }
  .missing-item { display: flex; flex-wrap: wrap; align-items: center; align-content: start; gap: 8px; }
  .report-error { flex: none; padding: 8px 0; color: var(--dp-danger-text); }
  @container (max-width: 720px) {
    .split { grid-template-columns: minmax(0, 1fr); }
    .listpane { position: static; height: auto; max-height: 40vh; border-right: 0; border-bottom: 1px solid var(--dp-border); }
    .detailpane { padding: 14px 16px 0; min-height: 0; }
  }
</style>
