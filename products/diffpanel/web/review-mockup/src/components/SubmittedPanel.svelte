<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import Icon from "./Icon.svelte";
  let { review, onjson }: { review: Review; onjson: () => void } = $props();
  const byAction = $derived.by(() => {
    const m = new Map<string, { label: string; kind: string; outcome: string; ids: string[] }>();
    for (const d of Object.values(review.decisions)) {
      const e = m.get(d.label) ?? { label: d.label, kind: d.kind, outcome: d.outcome, ids: [] };
      e.ids.push(d.itemId);
      m.set(d.label, e);
    }
    return [...m.values()];
  });
</script>

<section class="done">
  <div class="row">
    <span class="tick"><Icon name="check" size={16} /></span>
    <div class="grow">
      <strong>Submitted</strong>
      <p class="xs muted">The agent has your decisions{review.request.origin ? ` and posts this to ${review.request.origin.label}` : ""}: “Owner submitted in Diffpanel: {review.summaryLine()}”</p>
    </div>
    <button class="btn sm" onclick={onjson}><Icon name="braces" size={13} /> What the agent got</button>
  </div>
  <ul>
    {#each byAction as a}
      <li class="k-{a.kind}"><span class="sw"></span><b>{a.ids.length} {a.label}</b><span class="muted xs">{a.outcome}</span></li>
    {/each}
  </ul>
</section>

<style>
  .done { display: grid; gap: 10px; margin: 14px 20px 0; padding: 12px 14px; border: 1px solid hsl(151 40% 80%); border-radius: var(--dp-radius); background: var(--dp-ok-soft); }
  strong { font-weight: 500; color: var(--dp-ok-text); }
  .tick { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 50%; background: var(--dp-ok); color: #fff; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  li { display: flex; gap: 8px; align-items: baseline; font-size: var(--dp-text-sm); }
  b { font-weight: 500; white-space: nowrap; }
  .sw { width: 9px; height: 9px; border-radius: 3px; background: var(--k); flex: none; align-self: center; }
</style>
