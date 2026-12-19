<script lang="ts">
  import type { ReviewDecision, ReviewDecisionItem } from "diffpanel";
  import type { DecisionChange } from "../lib/api";
  import Icon from "../shell/Icon.svelte";
  import { actionLabel } from "./model";

  let { item, decision, stale = false, locked, busy, error, draft, ondraft, onchange }: {
    item: ReviewDecisionItem;
    decision: ReviewDecision | undefined;
    stale?: boolean;
    /** The review is submitted, or decisions cannot be sent from this page. */
    locked: boolean;
    busy: boolean;
    error: string | null;
    /** The owner's unsaved comment for this item; null while the box shows the stored comment. */
    draft: string | null;
    ondraft: (text: string | null) => void;
    onchange: (change: DecisionChange) => void;
  } = $props();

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
  const commentChanged = $derived(!!decision && comment.trim() !== stored.trim());
  const commentMissing = $derived(!!decision && required.includes(decision.actionId) && !comment.trim());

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
    onchange({ type: decision ? "change" : "decide", itemId: item.id, actionId, ...(text && { comment }) });
  }

  function saveComment() {
    if (!decision || locked || busy || commentMissing) return;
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
        {action.label}
        {#if action.id === item.recommended}<span class="recmark" title="Recommended by the agent"><Icon name="star" size={11} /> Recommended</span>{/if}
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
        {placeholder}
        value={comment}
        disabled={locked}
        aria-invalid={refused !== null || commentMissing}
        oninput={(event) => {
          const text = event.currentTarget.value;
          ondraft(text);
          if (text.trim()) refused = null;
        }}
      ></textarea>
    </label>
    {#if commentChanged && !locked}
      <button type="button" class="btn sm" disabled={commentMissing} aria-disabled={busy || undefined} onclick={saveComment}>Save comment</button>
    {/if}
  </div>
  {#if refused !== null}
    <p class="warn xs" role="alert"><Icon name="warning" size={12} /> Add a comment to choose {actionLabel(item, refused)}, so the agent knows what to change.</p>
  {:else if commentMissing}
    <p class="warn xs" role="alert"><Icon name="warning" size={12} /> {decision ? actionLabel(item, decision.actionId) : ""} needs a comment.</p>
  {/if}
  {#if error}<p class="warn xs" role="alert"><Icon name="warning" size={12} /> {error}</p>{/if}
</div>

<style>
  .decide { display: grid; gap: 7px; }
  .buttons { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .act {
    position: relative; display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 12px;
    border-radius: 7px; border: 1px solid var(--dp-border-strong); background: var(--dp-card); color: var(--dp-strong);
    font-size: var(--dp-text-sm); font-weight: 500; cursor: pointer; box-shadow: var(--dp-shadow-sm);
  }
  .act:hover:not(:disabled) { border-color: var(--k); background: var(--k-soft); }
  .act.rec { border-color: var(--k); }
  /* The text tone of each kind keeps white labels at 4.5:1 or better. */
  .act.chosen, .act.chosen:hover:not(:disabled) { background: var(--k-text); border-color: var(--k-text); color: #fff; }
  .act[aria-disabled="true"] { cursor: progress; }
  .act:disabled { cursor: default; opacity: .75; }
  .act:disabled.chosen { opacity: 1; }
  .recmark { display: inline-flex; align-items: center; gap: 3px; margin-left: 2px; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; background: var(--k-soft); color: var(--k-text); }
  .chosen .recmark { background: rgb(0 0 0 / .2); color: #fff; }
  .clear { margin-left: auto; }
  .outcome { color: var(--dp-fg); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .commentrow { display: flex; gap: 8px; align-items: flex-start; }
  .comment { flex: 1; display: grid; }
  textarea { resize: vertical; width: 100%; min-height: 34px; padding: 7px 9px; border: 1px solid var(--dp-border-strong); border-radius: 7px; background: var(--dp-card); font-size: var(--dp-text-sm); line-height: 1.4; }
  textarea:focus { outline: none; border-color: var(--dp-accent); box-shadow: 0 0 0 3px var(--dp-accent-soft); }
  textarea[aria-invalid="true"] { border-color: var(--dp-warn); }
  .warn { display: flex; gap: 5px; align-items: center; color: var(--dp-warn-text); }
</style>
