<script lang="ts">
  import type { StoredReview } from "../lib/api";
  import { formatDateTime } from "../lib/review";
  import Icon from "../shell/Icon.svelte";
  import { progressLabel, submittedGroups } from "./model";

  let { review, onjson }: { review: StoredReview; onjson: () => void } = $props();

  const groups = $derived(submittedGroups(review));
  const submittedAt = $derived(review.decisions.submittedAt);
</script>

<section class="done" aria-labelledby="submitted-title" data-testid="submitted-view">
  <div class="row top">
    <span class="tick"><Icon name="check" size={16} /></span>
    <div class="grow">
      <h2 id="submitted-title">Submitted{#if submittedAt}{" "}<time class="xs muted" datetime={submittedAt}>{formatDateTime(submittedAt)}</time>{/if}</h2>
      <p class="xs muted">The agent has your decisions. Decisions are read-only until you reopen the review.</p>
      <p class="sm" data-testid="submitted-summary">{review.decisions.summary}</p>
    </div>
    <button type="button" class="btn sm" onclick={onjson}><Icon name="braces" size={13} /> What the agent got</button>
  </div>
  {#if groups.length}
    <ul class="groups">
      {#each groups as group (JSON.stringify([group.kind, group.label, group.outcome]))}
        <li class="k-{group.kind}">
          <div class="row head"><span class="sw"></span><b>{group.items.length} {group.label}</b><span class="muted xs trunc">{group.outcome}</span></div>
          <ul class="items">
            {#each group.items as entry (entry.id)}
              <li data-submitted-item={entry.id}>
                <span class="title">{entry.title}{#if entry.viaRest}<span class="muted xs">{" · as recommended"}</span>{/if}</span>
                {#if entry.progress}
                  <span class="chip {entry.progress.status === 'applied' ? 'ok' : 'info'}" data-testid="progress-{entry.id}">
                    <Icon name="robot" size={11} /> {progressLabel(entry.progress)}
                  </span>
                  {#if entry.progress.note}<span class="note xs muted">{entry.progress.note}</span>{/if}
                {/if}
              </li>
            {/each}
          </ul>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .done { display: grid; gap: 10px; margin: 14px 20px; padding: 12px 14px; border: 1px solid var(--dp-ok-border); border-radius: var(--dp-radius); background: var(--dp-ok-soft); }
  .top { align-items: flex-start; flex-wrap: wrap; }
  .grow { display: grid; gap: 3px; }
  h2 { font-size: var(--dp-text); color: var(--dp-ok-text); }
  .tick { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 50%; background: var(--dp-ok); color: var(--dp-on-fill); flex: none; }
  ul { list-style: none; margin: 0; padding: 0; }
  .groups { display: grid; gap: 8px; }
  .head { font-size: var(--dp-text-sm); }
  b { font-weight: 500; white-space: nowrap; }
  .sw { width: 9px; height: 9px; border-radius: 3px; background: var(--k); flex: none; }
  .items { display: grid; gap: 3px; margin-top: 3px; padding-left: 17px; }
  .items li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: var(--dp-text-sm); color: var(--dp-strong); }
  .note { flex-basis: 100%; padding-left: 2px; }
</style>
