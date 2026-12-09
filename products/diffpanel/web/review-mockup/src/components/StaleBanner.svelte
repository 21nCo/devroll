<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import Icon from "./Icon.svelte";
  let { review, id }: { review: Review; id: string } = $props();
  const info = $derived(review.request.stale![id]!);
  const asked = $derived(!!review.refreshAsked[id]);
</script>

<div class="stale" role="status">
  <div class="top">
    <Icon name="warning" size={18} />
    <div class="grow">
      <strong>Stale: the code moved after this was written</strong>
      <p class="sm">{info.summary}</p>
    </div>
  </div>
  <div class="basis xs mono">
    <span>Written against <b>{info.writtenAgainst.repo}@{info.writtenAgainst.ref}</b> {info.writtenAgainst.commit.slice(0, 9)}</span>
    <Icon name="arrowRight" size={12} />
    <span>now {info.now.commit.slice(0, 9)}</span>
  </div>
  <ul class="changes xs">
    {#each info.changes as c}
      <li><span class="chip {c.status === 'added' ? 'ok' : 'info'}">{c.status}</span> <span class="mono trunc">{c.path}</span> <span class="add">+{c.additions}</span> <span class="faint">{c.by}</span></li>
    {/each}
  </ul>
  <div class="row">
    <button class="btn sm" disabled={asked || review.submitted} onclick={() => (review.refreshAsked = { ...review.refreshAsked, [id]: true })}>
      <Icon name="refresh" size={13} /> {asked ? "Refresh requested" : "Ask the agent to re-check"}
    </button>
    <span class="xs muted">{asked ? "The agent gets a refresh request for this item; decide the others meanwhile." : "Or decide anyway below: the decision is marked as made on stale evidence."}</span>
  </div>
</div>

<style>
  .stale { display: grid; gap: 8px; padding: 12px 14px; border: 1px solid hsl(38 70% 75%); border-radius: var(--dp-radius); background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .top { display: flex; gap: 10px; align-items: flex-start; }
  strong { font-weight: 500; color: hsl(30 70% 26%); }
  .sm { color: hsl(30 50% 28%); }
  .basis { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .changes { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  .changes li { display: flex; gap: 6px; align-items: center; min-width: 0; color: hsl(30 50% 28%); }
  .add { color: var(--dp-ok-text); }
</style>
