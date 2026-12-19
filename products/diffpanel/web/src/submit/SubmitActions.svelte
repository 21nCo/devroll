<script lang="ts">
  import type { ReviewDecisions } from "diffpanel";
  import { tick } from "svelte";
  import type { DecisionClient, ReviewChange, StoredReview } from "../lib/api";
  import Icon from "../shell/Icon.svelte";
  import { changeFailure, plural, restPlan } from "./model";
  import SubmitSheet from "./SubmitSheet.svelte";

  let { review, client, json, onjson, onupdate, onreload }: {
    review: StoredReview;
    /** Absent when this page cannot send decisions: only the JSON button shows. */
    client?: DecisionClient;
    /** The JSON drawer is open. */
    json: boolean;
    onjson: () => void;
    /** The daemon accepted a change and answered with the review's decisions. */
    onupdate: (decisions: ReviewDecisions) => void;
    /** The review changed under the page: load it again. */
    onreload: () => void;
  } = $props();

  const submitted = $derived(review.decisions.state === "submitted");
  const decidedCount = $derived(review.decisions.decisions.length);
  const plan = $derived(restPlan(review));
  const skipped = $derived([...plan.stale, ...plan.needComment]);

  let confirmRest = $state(false);
  let confirmSubmit = $state(false);
  let busy = $state(false);
  let error = $state<string | null>(null);
  let restButton: HTMLButtonElement | undefined = $state();
  let submitButton: HTMLButtonElement | undefined = $state();
  let popover: HTMLElement | undefined = $state();

  // A plan with nothing left to accept, for example after a new revision, closes the confirmation.
  $effect(() => {
    if (confirmRest && !plan.itemIds.length) confirmRest = false;
  });
  $effect(() => {
    if (submitted) {
      confirmRest = false;
      confirmSubmit = false;
    }
  });

  async function send(change: ReviewChange): Promise<boolean> {
    if (!client || busy) return false;
    const { reviewId, revision } = review.request;
    busy = true;
    error = null;
    try {
      onupdate(await client.applyDecision(reviewId, revision, change));
      return true;
    } catch (failure) {
      const { conflict, message } = changeFailure(failure);
      error = message;
      if (conflict) onreload();
      return false;
    } finally {
      busy = false;
    }
  }

  async function openRest() {
    confirmSubmit = false;
    confirmRest = !confirmRest;
    error = null;
    if (!confirmRest) return;
    await tick();
    popover?.querySelector<HTMLButtonElement>("button.primary")?.focus();
  }

  /** Closes the confirmation. Focus goes back to its button, or to Submit once nothing is left to accept. */
  async function closeRest() {
    confirmRest = false;
    await tick();
    (restButton?.disabled ? submitButton : restButton)?.focus();
  }

  async function acceptRest() {
    if (await send({ type: "accept-rest" })) await closeRest();
  }

  async function closeSubmit() {
    confirmSubmit = false;
    await tick();
    submitButton?.focus();
  }

  async function submit() {
    if (await send({ type: "submit" })) confirmSubmit = false;
  }

  function onwindowclick(event: MouseEvent) {
    if (confirmRest && event.target instanceof Node && !popover?.contains(event.target) && !restButton?.contains(event.target)) confirmRest = false;
  }
</script>

<svelte:window onclick={onwindowclick} />

<div class="actions">
  <button type="button" class="btn ghost sm" aria-pressed={json} onclick={onjson} title="The request and the current decisions as JSON">
    <Icon name="braces" size={14} /> JSON
  </button>
  {#if client}
    {#if submitted}
      <button type="button" class="btn sm" aria-disabled={busy || undefined} onclick={() => send({ type: "reopen" })}>
        <Icon name="refresh" size={13} /> Reopen
      </button>
    {:else}
      <div class="pop">
        <button
          type="button"
          class="btn"
          bind:this={restButton}
          disabled={!plan.itemIds.length}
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
            onkeydown={(event) => { if (event.key === "Escape") { event.preventDefault(); void closeRest(); } }}
          >
            <strong class="sm">Decide {plan.itemIds.length} open {plan.itemIds.length === 1 ? "item" : "items"} as recommended</strong>
            <ul class="plan">
              {#each plan.groups as group (`${group.kind}:${group.label}`)}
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
        aria-haspopup="dialog"
        onclick={() => { confirmRest = false; error = null; confirmSubmit = true; }}
      >
        <Icon name="send" size={15} /> Submit{review.decisions.open.length && decidedCount ? ` ${decidedCount}` : ""}
      </button>
    {/if}
  {/if}
</div>
{#if error && !confirmRest && !confirmSubmit}<p class="warn xs failure" role="alert"><Icon name="warning" size={12} /> {error}</p>{/if}
{#if confirmSubmit && !submitted}
  <SubmitSheet {review} {busy} {error} onsubmit={submit} oncancel={closeSubmit} />
{/if}

<style>
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .pop { position: relative; }
  .n { display: inline-grid; place-items: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px; background: var(--dp-accent-soft); color: var(--dp-accent); font-size: 11px; }
  .btn[aria-disabled="true"] { cursor: progress; }
  .btn[aria-pressed="true"] { background: var(--dp-hover); color: var(--dp-strong); }
  .popover {
    position: absolute; z-index: 30; top: calc(100% + 6px); right: 0; width: min(380px, 90vw); display: grid; gap: 10px;
    padding: 14px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); box-shadow: var(--dp-shadow);
  }
  .popover:focus { outline: none; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  .plan li { display: flex; align-items: center; gap: 6px; font-size: var(--dp-text-sm); }
  .sw { width: 9px; height: 9px; border-radius: 3px; background: var(--k); flex: none; }
  b { font-weight: 500; }
  .skip { display: grid; gap: 4px; padding: 8px 10px; border-radius: 7px; background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .skip p { display: flex; gap: 5px; align-items: center; }
  .skip ul { padding-left: 17px; list-style: disc; color: var(--dp-strong); }
  .end { justify-content: flex-end; }
  .warn { display: flex; gap: 5px; align-items: center; color: var(--dp-warn-text); }
  .failure { flex-basis: 100%; justify-content: flex-end; }
</style>
