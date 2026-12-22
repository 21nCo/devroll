<script lang="ts">
  import type { ReviewDecisions } from "diffpanel";
  import { tick } from "svelte";
  import type { DecisionAnswer, DecisionClient, ReviewChange, StoredReview } from "../lib/api";
  import Icon from "../shell/Icon.svelte";
  import { changeFailure, plural, restPlan } from "./model";
  import SubmitSheet from "./SubmitSheet.svelte";

  let { review, client, checkingBasis = false, folderSaving = false, onrecheck, revisionPending = false, json, submitting = false, reportWriting = false, onjson, onexport, onupdate, onreload }: {
    review: StoredReview;
    /** Absent when this page cannot send decisions: only the JSON button shows. */
    client?: DecisionClient;
    checkingBasis?: boolean;
    /** A repository folder save is in flight, so a Submit could be checked against the old checkout. */
    folderSaving?: boolean;
    onrecheck?: () => Promise<void> | undefined;
    revisionPending?: boolean;
    /** The JSON drawer is open. */
    json: boolean;
    submitting?: boolean;
    reportWriting?: boolean;
    onjson: () => void;
    /** Absent when this page cannot export: no Export button shows. */
    onexport?: (opener: HTMLElement) => void;
    /** The daemon accepted a change and answered with the review's decisions. */
    onupdate: (decisions: ReviewDecisions) => void | Promise<boolean>;
    /** The review changed under the page: load it again. */
    onreload: () => void;
  } = $props();

  const submitted = $derived(review.decisions.state === "submitted");
  const decidedCount = $derived(review.decisions.decisions.length);
  const plan = $derived(restPlan(review));
  const hasReports = $derived(review.request.items.some((item) => item.type === "report"));
  const skipped = $derived([...plan.stale, ...plan.needComment]);

  let confirmRest = $state(false);
  let confirmSubmit = $state(false);
  let busy = $state(false);
  let checking = $state(false);
  let checkFailed = $state(false);
  const submitBlocked = $derived(busy || submitting || reportWriting || folderSaving);
  let error = $state<string | null>(null);
  /** The error is a refusal because the review changed. */
  let conflicted = false;
  /** The refusal outlasts the next change of the review's state: a submit from another tab is what refused it. */
  let keepThroughState = false;
  /**
   * Counts the owner's openings and dismissals of a confirmation. A request's answer shows its failure, or moves
   * focus, only while no such step happened since it was sent; a confirmation that closed by itself keeps it.
   */
  let opening = 0;
  let restButton: HTMLButtonElement | undefined = $state();
  let submitButton: HTMLButtonElement | undefined = $state();
  let reopenButton: HTMLButtonElement | undefined = $state();
  let jsonButton: HTMLButtonElement | undefined = $state();
  let popover: HTMLElement | undefined = $state();
  /** The revision the open confirmation was shown for. */
  let shownFor = $state<number | null>(null);

  // A confirmation closes when what it confirmed no longer holds: a new revision, nothing left to accept or
  // submit, or a submit from elsewhere. Its error goes with it, and focus moves on if it was inside.
  $effect(() => {
    if (confirmRest && (revisionPending || submitted || !plan.itemIds.length || review.request.revision !== shownFor)) dismiss(true);
  });
  $effect(() => {
    if (confirmSubmit && (revisionPending || submitted || !decidedCount || review.request.revision !== shownFor)) dismiss(true);
  });
  // An error from before a submit or a reopen no longer applies once the review's state has changed, and the
  // control that had focus may be gone.
  let lastState: string | null = null;
  $effect(() => {
    const state = review.decisions.state;
    if (lastState !== null && state !== lastState) {
      if (keepThroughState) keepThroughState = false;
      else error = null;
      void refocus();
    }
    lastState = state;
  });

  /**
   * Closes the open confirmation. A refusal it just got because the review changed stays on as the bar's message,
   * so a closing sheet never reads as a success.
   */
  function dismiss(keepConflict = false) {
    confirmRest = false;
    confirmSubmit = false;
    if (!(keepConflict && conflicted)) error = null;
    void refocus();
  }

  /** After a re-render, gives focus to the bar's main action when the focused control went away with it. */
  export async function refocus() {
    await tick();
    // The review is inert while a newer revision loads, and the shell's catch-up notice holds focus.
    if (revisionPending) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    const target = [reopenButton, submitButton, restButton, jsonButton].find((button) => button?.isConnected && !button.disabled);
    target?.focus();
  }

  /** Sends a review change. A failure shows unless the owner has dismissed or reopened a confirmation since. */
  async function send(change: ReviewChange): Promise<DecisionAnswer | null> {
    if (!client || busy || (submitting && !submitted) || (change.type === "submit" && reportWriting)) return null;
    const sentAt = opening;
    const stillShown = () => opening === sentAt;
    const { reviewId, revision } = review.request;
    busy = true;
    error = null;
    conflicted = false;
    keepThroughState = false;
    try {
      const answer = await client.applyDecision(reviewId, revision, change);
      const updated = onupdate(answer);
      if (change.type === "submit" && answer.state === "open" && await updated === false) {
        if (stillShown() && confirmSubmit && review.request.revision === revision) {
          checkFailed = true;
          error = "Could not load the newly checked items. Retry the re-check before submitting.";
        }
        return null;
      }
      return answer;
    } catch (failure) {
      const { conflict, message } = changeFailure(failure);
      if (stillShown()) {
        error = message;
        conflicted = conflict;
        keepThroughState = conflict;
      }
      if (conflict) onreload();
      return null;
    } finally {
      busy = false;
    }
  }

  async function openRest() {
    if (submitting) return;
    opening += 1;
    confirmSubmit = false;
    confirmRest = !confirmRest;
    error = null;
    if (!confirmRest) return;
    shownFor = review.request.revision;
    // The drawer would cover the confirmation.
    if (json) onjson();
    await tick();
    popover?.querySelector<HTMLButtonElement>("button.primary")?.focus();
  }

  /** Closes the confirmation. Focus goes back to its button, or to Submit once nothing is left to accept. */
  async function closeRest() {
    opening += 1;
    confirmRest = false;
    error = null;
    await tick();
    (restButton?.disabled ? submitButton : restButton)?.focus();
  }

  async function acceptRest() {
    if (checkingBasis) return;
    // Once the owner has dismissed the confirmation, its answer neither shows an error nor moves focus.
    const sentAt = opening;
    if (await send({ type: "accept-rest" }) && confirmRest && opening === sentAt) await closeRest();
  }

  function openSubmit() {
    if (submitBlocked) return;
    opening += 1;
    confirmRest = false;
    error = null;
    shownFor = review.request.revision;
    confirmSubmit = true;
    checking = false;
    checkFailed = false;
    void checkBeforeSubmit();
  }

  async function checkBeforeSubmit() {
    if (!onrecheck || checking) return;
    const openedAt = opening;
    checking = true;
    checkFailed = false;
    error = null;
    try {
      await onrecheck();
    } catch (failure) {
      if (confirmSubmit && opening === openedAt) {
        checkFailed = true;
        error = `Could not re-check the review: ${failure instanceof Error ? failure.message : String(failure)}`;
      }
    } finally {
      if (opening === openedAt) checking = false;
    }
  }

  async function closeSubmit() {
    opening += 1;
    confirmSubmit = false;
    error = null;
    await tick();
    submitButton?.focus();
  }

  async function submit() {
    if (checking || busy || !decidedCount) return;
    // Retry may fetch the snapshot that releases a Submit write lock after a failed load.
    if (checkFailed) return checkBeforeSubmit();
    if (submitBlocked) return;
    const sentAt = opening;
    const answer = await send({ type: "submit", ...(onrecheck && { seenStale: review.decisions.stale }) });
    if (!answer || opening !== sentAt) return;
    if (answer.state === "open") {
      if (!confirmSubmit || review.request.revision !== answer.revision) return;
      error = "More items are stale. Review the updated list before submitting.";
      return;
    }
    confirmSubmit = false;
    // The sheet and the Submit button are gone: Reopen takes their place, perhaps only after a reload.
    await refocus();
  }

  async function reopen() {
    if (await send({ type: "reopen" })) await refocus();
  }

  function onwindowclick(event: MouseEvent) {
    if (confirmRest && event.target instanceof Node && !popover?.contains(event.target) && !restButton?.contains(event.target)) {
      opening += 1;
      confirmRest = false;
      error = null;
    }
  }

  /** Escape closes the confirmation wherever focus is, before the JSON drawer would take it. */
  function onwindowkeydown(event: KeyboardEvent) {
    if (!confirmRest || event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    void closeRest();
  }
</script>

<svelte:window onclick={onwindowclick} onkeydowncapture={onwindowkeydown} />

<div class="actions">
  <button type="button" class="btn ghost sm" bind:this={jsonButton} data-json-toggle aria-pressed={json} onclick={onjson} title="The request and the current decisions as JSON">
    <Icon name="braces" size={14} /> JSON
  </button>
  {#if onexport}
    <button type="button" class="btn ghost sm" data-export-toggle aria-haspopup="dialog" onclick={(event) => onexport(event.currentTarget)} title="Save the review, or one report, as a self-contained HTML file and its JSON source">
      <Icon name="send" size={13} /> Export
    </button>
  {/if}
  {#if client}
    {#if submitted}
      <button type="button" class="btn sm" bind:this={reopenButton} aria-disabled={busy || undefined} onclick={reopen}>
        <Icon name="refresh" size={13} /> Reopen
      </button>
    {:else}
      <div class="pop">
        <button
          type="button"
          class="btn"
          bind:this={restButton}
          disabled={checkingBasis || !plan.itemIds.length}
          aria-disabled={submitting || undefined}
          aria-expanded={confirmRest}
          aria-controls="accept-rest"
          onclick={openRest}
        >
          <Icon name="checks" size={15} /> Accept the rest as recommended{#if plan.itemIds.length}<span class="n" data-testid="rest-count">{plan.itemIds.length}</span>{/if}
        </button>
        {#if confirmRest}
          <div
            id="accept-rest"
            class="popover"
            role="dialog"
            aria-label="Accept the rest as recommended"
            tabindex="-1"
            bind:this={popover}
          >
            <strong class="sm">Decide {plan.itemIds.length} open {plan.itemIds.length === 1 ? "item" : "items"} as recommended</strong>
            <ul class="plan">
              {#each plan.groups as group (JSON.stringify([group.kind, group.label]))}
                <li class="k-{group.kind}"><span class="sw"></span><b>{group.itemIds.length}</b> × {group.label}</li>
              {/each}
            </ul>
            {#if skipped.length}
              <div class="skip xs" data-testid="rest-skipped">
                <p><Icon name="warning" size={12} /> Leaves {plural(skipped.length, "item")} for you to decide:</p>
                <ul>
                  {#each plan.stale as item (item.id)}<li>{item.title} <span class="muted">· stale</span></li>{/each}
                  {#each plan.needComment as item (item.id)}<li>{item.title} <span class="muted">· the recommended action needs a comment</span></li>{/each}
                </ul>
              </div>
            {/if}
            <p class="xs muted">Items you already decided keep your decision. You can change any of these before you submit.</p>
            {#if hasReports}<p class="xs muted">Accept the rest skips reports.</p>{/if}
            {#if error}<p class="warn xs" role="alert"><Icon name="warning" size={12} /> {error}</p>{/if}
            <div class="row end">
              <button type="button" class="btn sm ghost" onclick={closeRest}>Cancel</button>
              <button type="button" class="btn sm primary" aria-disabled={busy || undefined} onclick={acceptRest}>Accept {plan.itemIds.length}</button>
            </div>
          </div>
        {/if}
      </div>
      <button
        type="button"
        class="btn primary"
        bind:this={submitButton}
        disabled={!decidedCount}
        aria-disabled={submitBlocked || undefined}
        aria-haspopup="dialog"
        onclick={openSubmit}
      >
        <Icon name="send" size={15} /> Submit{review.decisions.open.length && decidedCount ? ` ${decidedCount}` : ""}
      </button>
    {/if}
  {/if}
</div>
{#if error && !confirmRest && !confirmSubmit}<p class="warn xs failure" role="alert"><Icon name="warning" size={12} /> {error}</p>{/if}
{#if confirmSubmit && !submitted}
  <SubmitSheet {review} busy={checkFailed ? busy : submitBlocked} {checking} {checkFailed} {error} onsubmit={submit} oncancel={closeSubmit} />
{/if}

<style>
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
  /* The popover places itself against the pinned bar, so it stays inside the review pane at any width. */
  .pop { position: static; min-width: 0; }
  .pop > .btn { height: auto; min-height: 30px; padding-block: 4px; white-space: normal; text-align: left; }
  .n { display: inline-grid; place-items: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px; background: var(--dp-accent-soft); color: var(--dp-accent); font-size: 11px; }
  .btn[aria-disabled="true"] { cursor: progress; }
  .btn[aria-pressed="true"] { background: var(--dp-hover); color: var(--dp-strong); }
  .popover {
    position: absolute; z-index: 30; top: calc(100% + 4px); right: 12px; width: min(380px, calc(100% - 24px)); display: grid; gap: 10px;
    max-height: calc(100vh - 80px); overflow: auto;
    padding: 14px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); box-shadow: var(--dp-shadow);
  }
  .popover:focus { outline: none; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  .plan li { display: flex; align-items: center; gap: 6px; font-size: var(--dp-text-sm); }
  .sw { width: 9px; height: 9px; border-radius: 3px; background: var(--k); flex: none; }
  b { font-weight: 500; }
  .skip { display: grid; gap: 4px; padding: 8px 10px; border-radius: 7px; background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .skip p { display: flex; gap: 5px; align-items: center; }
  .skip ul { max-height: 30vh; overflow: auto; padding-left: 17px; list-style: disc; color: var(--dp-strong); }
  .end { justify-content: flex-end; }
  .warn { display: flex; gap: 5px; align-items: center; color: var(--dp-warn-text); }
  .failure { flex-basis: 100%; justify-content: flex-end; }
</style>
