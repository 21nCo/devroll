<script lang="ts">
  import type { ReviewDecisionItem } from "diffpanel";
  import Icon from "../shell/Icon.svelte";
  import { actionLabel, sameComment, type DecisionControls } from "./model";

  let { item, decision, stale = false, locked, busy, error, draft, draftAction, ondraft, onchange }: DecisionControls & { item: ReviewDecisionItem } = $props();

  const icon = { accept: "check", reject: "x", later: "later", custom: "custom" } as const;

  let hover = $state<string | null>(null);
  let refused = $state<string | null>(null);
  const stored = $derived(decision?.comment ?? "");
  const comment = $derived(draft ?? stored);
  const shown = $derived(hover ?? decision?.actionId ?? item.recommended);
  const shownAction = $derived(item.actions.find((action) => action.id === shown));
  const prefix = $derived(
    decision?.actionId === shown ? "Decided" : hover === null ? "Recommended" : "If chosen",
  );
  const required = $derived(item.comment.requiredFor);
  const placeholder = $derived(
    required.length
      ? `Comment for the agent (needed for ${required.map((id) => actionLabel(item, id)).join(", ")})`
      : "Comment for the agent (optional)",
  );
  // Indentation counts: a nonblank comment that differs only in leading or trailing whitespace is an edit.
  const commentChanged = $derived(!!decision && !sameComment(comment, stored));
  // The draft began under another action than the decision now shows (another tab changed it): saving would
  // attach words written for one action to a different one, so the owner confirms first.
  const movedUnder = $derived(!!decision && draft !== null && draftAction !== undefined && draftAction !== decision.actionId ? decision : null);
  // The action the owner was asked about. Another change of the action while the prompt is open asks again.
  let confirmed = $state<string | null>(null);
  const confirmingSave = $derived(confirmed !== null && confirmed === movedUnder?.actionId);
  const commentMissing = $derived(!locked && !!decision && required.includes(decision.actionId) && !comment.trim());

  // Hidden rather than cleared while locked: a failed Submit unlocks the bar, and the comment is still missing.
  const refusal = $derived(locked ? null : refused);

  // Another bar for this item may update the shared draft or save its comment.
  $effect(() => {
    if (refused !== null && comment.trim()) refused = null;
  });
  $effect(() => {
    if (!movedUnder || !commentChanged) confirmed = null;
  });

  function choose(actionId: string) {
    if (locked || busy) return;
    const text = comment.trim();
    if (!text && required.includes(actionId)) {
      refused = actionId;
      return;
    }
    refused = null;
    const confirmsStale = stale && decision?.basis === "current";
    if (decision?.actionId === actionId && !commentChanged && !confirmsStale) return;
    // Pressing the chosen action saves the comment too, so it asks the same question as Save comment.
    if (decision?.actionId === actionId && commentChanged && movedUnder && !confirmingSave) {
      confirmed = movedUnder.actionId;
      return;
    }
    confirmed = null;
    onchange({ type: decision ? "change" : "decide", itemId: item.id, actionId, ...(text && { comment }) });
  }

  function saveComment() {
    if (!decision || locked || busy || commentMissing) return;
    if (movedUnder && !confirmingSave) {
      confirmed = movedUnder.actionId;
      return;
    }
    confirmed = null;
    refocusText = true;
    const text = comment.trim();
    onchange({ type: "change", itemId: item.id, actionId: decision.actionId, ...(text && { comment }) });
  }

  function clear() {
    if (!decision || locked || busy) return;
    refused = null;
    refocus = true;
    // The draft stays: a refused clear keeps the decision, and after a clear the text is ready for the next choice.
    onchange({ type: "clear", itemId: item.id });
  }

  // Saving removes the focused Save button: return focus to the comment box.
  let textarea: HTMLTextAreaElement | undefined = $state();
  let refocusText = false;
  $effect(() => {
    if (commentChanged || !refocusText) return;
    refocusText = false;
    if (!document.activeElement || document.activeElement === document.body) textarea?.focus();
  });

  // Clearing removes the focused Clear button: keep keyboard focus in the bar.
  let group: HTMLElement | undefined = $state();
  let refocus = false;
  $effect(() => {
    if (decision || !refocus) return;
    refocus = false;
    // Only when focus was lost with the button: the owner may already be typing the next comment.
    if (!document.activeElement || document.activeElement === document.body) group?.querySelector<HTMLButtonElement>("button.act")?.focus();
  });
</script>

<div class="decide">
  <!-- The actions exclude each other, but this is a set of toggle buttons rather than a radio group on purpose: the
       chosen action stays a button, so pressing it again still saves the comment or confirms a stale basis, and Clear
       decision is its own control. The pressed state tells a screen reader which one is chosen. -->
  <div class="buttons" role="group" aria-label="Decision for {item.title}" bind:this={group}>
    {#each item.actions as action (action.id)}
      {@const chosen = decision?.actionId === action.id}
      <button
        type="button"
        class="act k-{action.kind}"
        class:chosen
        class:rec={action.id === item.recommended}
        aria-pressed={chosen}
        disabled={locked}
        aria-disabled={busy || undefined}
        onmouseenter={() => (hover = action.id)}
        onmouseleave={() => (hover = null)}
        onfocus={() => (hover = action.id)}
        onblur={() => (hover = null)}
        onclick={() => choose(action.id)}
      >
        <Icon name={icon[action.kind]} size={14} />
        <span class="label">
          {action.label}
          {#if action.id === item.recommended}<span class="recmark" title="Recommended by the agent"><Icon name="star" size={11} /> Recommended</span>{/if}
        </span>
      </button>
    {/each}
    {#if decision && !locked}
      <button type="button" class="btn ghost sm clear" aria-disabled={busy || undefined} onclick={clear}>Clear decision</button>
    {/if}
  </div>
  {#if shownAction}
    <p class="outcome xs" data-testid="outcome"><span class="muted">{prefix}:</span> {shownAction.outcome}</p>
  {/if}
  <div class="commentrow">
    <label class="comment">
      <span class="sr">Comment for the agent</span>
      <textarea
        bind:this={textarea}
        rows={comment ? 2 : 1}
        placeholder={locked ? undefined : placeholder}
        value={comment}
        disabled={locked}
        aria-invalid={refusal !== null || commentMissing}
        oninput={(event) => ondraft(event.currentTarget.value)}
      ></textarea>
    </label>
    {#if commentChanged && !locked}
      <button type="button" class="btn sm" disabled={commentMissing} aria-disabled={busy || undefined} onclick={saveComment}>{confirmingSave && movedUnder ? `Save with ${actionLabel(item, movedUnder.actionId)}` : "Save comment"}</button>
      {#if confirmingSave}
        <button type="button" class="btn ghost sm" onclick={() => { confirmed = null; textarea?.focus(); }}>Keep editing</button>
      {/if}
    {/if}
  </div>
  {#if confirmingSave && movedUnder}
    <p class="warn xs" role="alert"><Icon name="warning" size={12} /> This comment was started while the decision was {draftAction ? actionLabel(item, draftAction) : "not made"}. It is now {actionLabel(item, movedUnder.actionId)}. Save it with {actionLabel(item, movedUnder.actionId)}?</p>
  {/if}
  {#if refusal !== null}
    <p class="warn xs" role="alert"><Icon name="warning" size={12} /> Add a comment to choose {actionLabel(item, refusal)}, so the agent knows what to change.</p>
  {:else if commentMissing}
    <p class="warn xs" role="alert"><Icon name="warning" size={12} /> {decision ? actionLabel(item, decision.actionId) : ""} needs a comment.</p>
  {/if}
  {#if error}<p class="warn xs" role="alert"><Icon name="warning" size={12} /> {error}</p>{/if}
</div>

<style>
  .decide { display: grid; gap: 7px; }
  .buttons { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .act {
    position: relative; display: inline-flex; align-items: center; gap: 6px; min-height: var(--uifn-control-size-sm, 32px); max-width: 100%; padding: var(--uifn-space-1, 4px) var(--uifn-space-3, 12px);
    border-radius: 7px; border: 1px solid var(--dp-border-strong); background: var(--dp-card); color: var(--dp-strong);
    font-size: var(--dp-text-sm); font-weight: 500; text-align: left; cursor: pointer; box-shadow: var(--dp-shadow-sm);
  }
  .act:hover:not(:disabled) { border-color: var(--k); background: var(--k-soft); }
  .act.rec { border-color: var(--k); }
  /* The text tone of each kind fills the button, so the on-fill label keeps 4.5:1 or better. */
  .act.chosen, .act.chosen:hover:not(:disabled) { background: var(--k-text); border-color: var(--k-text); color: var(--dp-on-fill); }
  .act[aria-disabled="true"] { cursor: progress; }
  .act:disabled { cursor: default; opacity: .75; }
  .act:disabled.chosen { opacity: 1; }
  /* The marker moves below a label that leaves it no room. */
  .label { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 3px var(--uifn-space-2, 8px); min-width: 0; overflow-wrap: anywhere; }
  .recmark { display: inline-flex; align-items: center; gap: 3px; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; background: var(--k-soft); color: var(--k-text); }
  .chosen .recmark { background: var(--k-wash); color: var(--dp-on-fill); }
  .clear { margin-left: auto; }
  .outcome { color: var(--dp-fg); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .commentrow { display: flex; gap: 8px; align-items: flex-start; }
  .comment { flex: 1; display: grid; min-width: 0; }
  textarea { resize: vertical; width: 100%; min-height: 34px; padding: 7px 9px; border: 1px solid var(--dp-border-strong); border-radius: 7px; background: var(--dp-card); font-size: var(--dp-text-sm); line-height: 1.4; }
  textarea:focus { outline: none; border-color: var(--dp-accent); box-shadow: 0 0 0 3px var(--dp-accent-soft); }
  textarea[aria-invalid="true"] { border-color: var(--dp-warn); }
  @media (max-width: 480px) {
    textarea:placeholder-shown { min-height: calc(2lh + 16px); }
  }
  .warn { display: flex; gap: 5px; align-items: center; color: var(--dp-warn-text); }
</style>
