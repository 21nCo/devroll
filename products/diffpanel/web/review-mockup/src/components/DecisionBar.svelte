<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import type { ReviewItem } from "../lib/schema";
  import Icon from "./Icon.svelte";
  let { review, item, compact = false }: { review: Review; item: ReviewItem; compact?: boolean } = $props();

  let hover = $state<string | null>(null);
  let focused = $state(false);
  const decision = $derived(review.decisions[item.id]);
  const shown = $derived(hover ?? decision?.actionId ?? item.recommended);
  const shownAction = $derived(item.actions.find((a) => a.id === shown)!);
  const comment = $derived(review.comments[item.id] ?? decision?.comment ?? "");
  const missingComment = $derived(!!decision && review.needsComment(item, decision.actionId) && !comment.trim());
  const icon = { accept: "check", reject: "x", later: "later", custom: "custom" } as const;
</script>

<div class="decide" class:compact>
  <div class="buttons" role="group" aria-label="Decision for {item.title}">
    {#each item.actions as a (a.id)}
      {@const chosen = decision?.actionId === a.id}
      <button
        type="button"
        class="act k-{a.kind}"
        class:chosen
        class:rec={a.id === item.recommended}
        aria-pressed={chosen}
        disabled={review.submitted}
        onmouseenter={() => (hover = a.id)}
        onmouseleave={() => (hover = null)}
        onfocus={() => (hover = a.id)}
        onblur={() => (hover = null)}
        onclick={() => review.decide(item.id, a.id)}
      >
        <Icon name={icon[a.kind]} size={14} />
        {a.label}
        {#if a.id === item.recommended}<span class="recmark" title="Recommended by {review.request.requestedBy.agent}"><Icon name="star" size={11} /> Recommended</span>{/if}
      </button>
    {/each}
  </div>
  <p class="outcome xs">
    <span class="muted">{decision?.actionId === shown ? "Decided" : shown === item.recommended && !hover ? "Recommended" : "If chosen"}:</span>
    {shownAction.outcome}
  </p>
  <label class="comment">
    <span class="sr">{item.comment?.prompt ?? "Comment"}</span>
    <textarea
      rows={focused || comment ? 2 : 1}
      onfocus={() => (focused = true)}
      onblur={() => (focused = false)}
      placeholder={`${item.comment?.prompt ?? "Comment"} (optional${item.comment?.requiredFor?.length ? `; needed for ${item.comment.requiredFor.map((id) => item.actions.find((a) => a.id === id)?.label).join(", ")}` : ""})`}
      value={comment}
      disabled={review.submitted}
      oninput={(e) => review.setComment(item.id, (e.currentTarget as HTMLTextAreaElement).value)}
    ></textarea>
  </label>
  {#if missingComment}<p class="warn xs"><Icon name="warning" size={12} /> Add a comment so the agent knows what to change.</p>{/if}
</div>

<style>
  .decide { display: grid; gap: 7px; }
  .buttons { display: flex; flex-wrap: wrap; gap: 6px; }
  .act {
    position: relative; display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 12px;
    border-radius: 7px; border: 1px solid var(--dp-border-strong); background: var(--dp-card); color: var(--dp-strong);
    font-size: var(--dp-text-sm); font-weight: 500; cursor: pointer; box-shadow: var(--dp-shadow-sm);
  }
  .act:hover:not(:disabled) { border-color: var(--k); background: var(--k-soft); }
  .act.rec { border-color: var(--k); }
  .act.chosen, .act.chosen:hover:not(:disabled) { background: var(--k); border-color: var(--k); color: #fff; }
  .act:disabled { cursor: default; opacity: .75; }
  .act:disabled.chosen { opacity: 1; }
  .recmark { display: inline-flex; align-items: center; gap: 3px; margin-left: 2px; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; background: var(--k-soft); color: var(--k-text); }
  .chosen .recmark { background: rgb(255 255 255 / .22); color: #fff; }
  .outcome { color: var(--dp-fg); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .comment { display: grid; gap: 4px; }
  textarea { resize: vertical; width: 100%; min-height: 34px; padding: 7px 9px; border: 1px solid var(--dp-border-strong); border-radius: 7px; background: var(--dp-card); font-size: var(--dp-text-sm); line-height: 1.4; }
  textarea:focus { outline: none; border-color: var(--dp-accent); box-shadow: 0 0 0 3px var(--dp-accent-soft); }
  .warn { display: flex; gap: 5px; align-items: center; color: var(--dp-warn-text); }
  .compact .act { height: 28px; padding: 0 10px; font-size: var(--dp-text-xs); }
</style>
