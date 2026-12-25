<script lang="ts">
  import type { ReviewDecisions } from "diffpanel";
  import { tick, type Snippet } from "svelte";
  import { ApiError, type DecisionAnswer, type DecisionClient, type ReviewChange, type StoredReview } from "../lib/api";
  import Icon from "../shell/Icon.svelte";
  import { changeFailure, plural, restPlan } from "./model";
  import SubmitSheet from "./SubmitSheet.svelte";

  let { review, client, checkingBasis = false, folderSaving = false, onrecheck, revisionPending = false, json, submitting = false, reportWriting = false, leading, onjson, onexport, onupdate, onreload }: {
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
    /** Actions shown before these in the bar. */
    leading?: Snippet;
    onjson: () => void;
    /** Absent when this page cannot export: no Export button shows. */
    onexport?: (opener: HTMLElement) => void;
    /** The daemon accepted a change and answered with the review's decisions. */
    onupdate: (decisions: ReviewDecisions) => void | Promise<boolean>;
    /** The review changed under the page: load it again. A returned promise settles once that load is shown. */
    onreload: () => void | Promise<unknown>;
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
  /** Conflict codes that mean the confirmed plan or decision set no longer matches the review. */
  const CONFIRMATION_CONFLICTS = new Set(["plan_changed", "decisions_changed", "no_decisions"]);
  /** The error is a refusal because the review changed. */
  let conflicted = false;
  /**
   * The refusal outlasts the next review snapshot if that snapshot changes the review's state: a submit or reopen
   * from elsewhere is what refused it. The first snapshot that keeps the state spends it, so it never outlives the
   * reload the refusal started.
   */
  let keepThroughState = false;
  /**
   * The reload a refusal started, while it runs. A snapshot from a load that began earlier may land first: until
   * this one settles, no snapshot spends the kept refusal.
   */
  let refusalReload = 0;
  let reloads = 0;
  /** Opener of a confirmation dismissed during a revision catch-up, kept until the shell takes it when that ends. */
  let restoreOnReady: HTMLButtonElement | undefined;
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
  /**
   * What the open confirmation asked the owner to confirm, taken when it opened. The click sends this, not the
   * live review, so the daemon refuses a plan or decision set that changed while it was open.
   */
  let confirmedItemIds: string[] = [];
  let confirmedDecisions: { itemId: string; actionId: string; decidedAt: string }[] = [];
  /** The revision the open confirmation was shown for. */
  let shownFor = $state<number | null>(null);

  // A confirmation closes when what it confirmed no longer holds: a new revision, nothing left to accept or
  // submit, or a submit from elsewhere. Its error goes with it, and focus moves on if it was inside.
  $effect(() => {
    if (confirmRest && (revisionPending || submitted || !plan.itemIds.length || review.request.revision !== shownFor)) {
      dismiss(true, restButton);
    }
  });
  $effect(() => {
    if (confirmSubmit && (revisionPending || submitted || !decidedCount || review.request.revision !== shownFor)) {
      dismiss(true, submitButton);
    }
  });
  // What a confirmation shows follows the review, but its click sends what it opened with: once the two differ,
  // it closes with the refusal, so the owner reopens it and confirms what is there now. Its own request's answer
  // is handled by the effects above.
  $effect(() => {
    if (confirmRest && !busy && !sameIds(plan.itemIds, confirmedItemIds)) refuseChanged(restButton);
  });
  $effect(() => {
    if (confirmSubmit && !busy && !sameIds(review.decisions.decisions.map(decisionKey), confirmedDecisions.map(decisionKey))) {
      refuseChanged(submitButton);
    }
  });
  // An error from before a submit or a reopen no longer applies once the review's state has changed, and the
  // control that had focus may be gone.
  /** The state and snapshot this effect last handled: a newer snapshot may already be in the prop, waiting for it. */
  let lastState: string | null = null;
  let lastReview: StoredReview | null = null;
  /** Whether a catch-up was running when this effect last ran: the shell alone decides where focus goes as it ends. */
  let lastPending = false;
  // Before the snapshot renders: a browser may blur a focused control as soon as it is disabled.
  let focusedBefore: HTMLButtonElement | undefined;
  $effect.pre(() => {
    void review;
    const active = document.activeElement;
    focusedBefore = [reopenButton, submitButton, restButton, jsonButton].find((button) => button && button === active);
  });
  $effect(() => {
    const current = review;
    const state = current.decisions.state;
    const pending = revisionPending;
    if (lastReview !== null && current !== lastReview) {
      if (state !== lastState) {
        if (!keepThroughState) error = null;
        if (!lastPending) void refocus();
      }
      if (!refusalReload) keepThroughState = false;
      // The snapshot may disable the control that has focus, such as Submit once no decision is left.
      void leaveDisabled(focusedBefore);
    }
    lastState = state;
    lastReview = current;
    lastPending = pending;
  });

  /**
   * Closes the open confirmation. A refusal it just got because the review changed stays on as the bar's message,
   * so a closing sheet never reads as a success.
   */
  function dismiss(keepConflict = false, preferred?: HTMLButtonElement) {
    const opener = preferred ?? (confirmRest ? restButton : confirmSubmit ? submitButton : undefined);
    confirmRest = false;
    confirmSubmit = false;
    if (!(keepConflict && conflicted)) error = null;
    // A later dismissal with nothing open keeps the opener an earlier one saved for the catch-up.
    if (revisionPending) restoreOnReady = opener ?? restoreOnReady;
    else void refocus(opener);
  }

  /** Hands over the opener saved during a catch-up. The shell knows whether the reader is still waiting for it. */
  export function takeSavedOpener(): HTMLButtonElement | undefined {
    const opener = restoreOnReady;
    restoreOnReady = undefined;
    return opener;
  }

  /** After a re-render, gives focus to the dismissed confirmation's opener or the bar's main action when focus fell to the body. */
  export async function refocus(preferred?: HTMLButtonElement) {
    await tick();
    // The review is inert while a newer revision loads, and the shell's catch-up notice holds focus.
    if (revisionPending) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    const target = [preferred, reopenButton, submitButton, restButton, jsonButton].find((button) => button?.isConnected && !button.disabled);
    target?.focus();
  }

  function sameIds(current: readonly string[], confirmed: readonly string[]): boolean {
    const ids = new Set(confirmed);
    return ids.size === current.length && current.every((id) => ids.has(id));
  }
  function decisionKey({ itemId, actionId, decidedAt }: { itemId: string; actionId: string; decidedAt: string }): string {
    return JSON.stringify([itemId, actionId, decidedAt]);
  }

  /** Closes the open confirmation because what it was opened with changed, keeping the refusal as the bar's message. */
  function refuseChanged(opener: HTMLButtonElement | undefined) {
    opening += 1;
    error = changeFailure(new ApiError(409, "The review changed", "decisions_changed")).message;
    conflicted = true;
    dismiss(true, opener);
  }

  /**
   * Moves focus off a bar action this snapshot disabled, to the next enabled one. The browser may already have
   * blurred it to the page; focus the owner moved elsewhere stays where it is.
   */
  async function leaveDisabled(focused: HTMLButtonElement | undefined) {
    await tick();
    if (!focused?.disabled) return;
    const active = document.activeElement;
    if (active !== focused && active && active !== document.body) return;
    [reopenButton, submitButton, restButton, jsonButton].find((button) => button?.isConnected && !button.disabled)?.focus();
  }

  /** Reloads after a refusal and keeps its message through every snapshot until that reload has been shown. */
  function reloadAfterRefusal() {
    const reloading = onreload();
    if (!reloading) return;
    const id = ++reloads;
    refusalReload = id;
    const settle = async (shown: unknown) => {
      await tick();
      if (refusalReload !== id) return;
      refusalReload = 0;
      // A load that failed showed nothing and retries later: the first snapshot that does arrive spends the refusal.
      if (shown !== false) keepThroughState = false;
    };
    void reloading.then(settle, () => settle(false));
  }

  /** Handles the answer for the sending confirmation before the live-plan checks resume. */
  async function send(change: ReviewChange, onanswer?: (answer: DecisionAnswer) => void): Promise<DecisionAnswer | null> {
    if (!client || busy || (submitting && !submitted) || (change.type === "submit" && reportWriting)) return null;
    const sentAt = opening;
    const stillShown = () => opening === sentAt;
    const { reviewId, revision } = review.request;
    busy = true;
    error = null;
    conflicted = false;
    keepThroughState = false;
    refusalReload = 0;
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
      if (stillShown()) onanswer?.(answer);
      return answer;
    } catch (failure) {
      const { conflict, message } = changeFailure(failure);
      if (stillShown()) {
        error = message;
        conflicted = conflict;
        // Even when a state change was handled since the send: the state may change again before the reload is shown.
        keepThroughState = conflict;
        if (failure instanceof ApiError && failure.code !== null && CONFIRMATION_CONFLICTS.has(failure.code)) {
          dismiss(true);
        }
      }
      if (conflict) reloadAfterRefusal();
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
    confirmedItemIds = [...plan.itemIds];
    // The drawer would cover the confirmation.
    if (json) onjson();
    await tick();
    popover?.querySelector<HTMLButtonElement>("button.primary")?.focus();
  }

  /** Closes the confirmation. Focus goes back to its button, or to an enabled bar action once nothing is left to accept. */
  async function closeRest() {
    opening += 1;
    confirmRest = false;
    error = null;
    await tick();
    [restButton, submitButton, jsonButton].find((button) => button?.isConnected && !button.disabled)?.focus();
  }

  async function acceptRest() {
    if (checkingBasis) return;
    await send({ type: "accept-rest", confirmedItemIds: [...confirmedItemIds] }, () => {
      // The owner may have moved focus while the write was pending: only focus that fell to the page is restored.
      if (confirmRest) dismiss(false, restButton);
    });
  }

  function openSubmit() {
    if (submitBlocked) return;
    opening += 1;
    confirmRest = false;
    error = null;
    shownFor = review.request.revision;
    confirmedDecisions = review.decisions.decisions.map(({ itemId, actionId, decidedAt }) => ({ itemId, actionId, decidedAt }));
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
    [submitButton, restButton, jsonButton].find((button) => button?.isConnected && !button.disabled)?.focus();
  }

  async function submit() {
    if (checking || busy || !decidedCount) return;
    // Retry may fetch the snapshot that releases a Submit write lock after a failed load.
    if (checkFailed) return checkBeforeSubmit();
    if (submitBlocked) return;
    await send({
      type: "submit",
      ...(onrecheck && { seenStale: review.decisions.stale }),
      confirmedDecisions: [...confirmedDecisions],
    }, (answer) => {
      if (!confirmSubmit) return;
      if (answer.state === "open") {
        if (review.request.revision !== answer.revision) return;
        error = "More items are stale. Review the updated list before submitting.";
        return;
      }
      confirmSubmit = false;
      // The sheet and the Submit button are gone: Reopen takes their place, perhaps only after a reload.
      void refocus();
    });
  }

  async function reopen() {
    if (await send({ type: "reopen" })) await refocus();
  }

  function onwindowclick(event: MouseEvent) {
    if (confirmRest && event.target instanceof Node && !popover?.contains(event.target) && !restButton?.contains(event.target)) {
      opening += 1;
      confirmRest = false;
      error = null;
      void refocus(restButton);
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
  {@render leading?.()}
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
