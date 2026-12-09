<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import Icon from "./Icon.svelte";
  let { review }: { review: Review } = $props();

  let filter = $state<"all" | "open" | "decided" | "stale">("all");
  const visible = (id: string) =>
    filter === "all" || (filter === "open" && !review.decisions[id]) || (filter === "decided" && !!review.decisions[id]) || (filter === "stale" && review.isStale(id));
  const groups = $derived(
    (review.request.groups ?? [{ id: "", title: "Items" }]).map((g) => ({ ...g, items: review.items.filter((i) => (i.group ?? "") === g.id) })),
  );
  const kindOf = (id: string) => (review.isStale(id) && !review.decisions[id] ? "stale" : review.decisions[id]?.kind ?? "open");
  const icon = { accept: "check", reject: "x", later: "later", custom: "custom" } as const;
</script>

<nav class="list" aria-label="Items">
  <div class="tabs" role="tablist">
    {#each [["all", "All", review.items.length], ["open", "Open", review.openIds.length], ["decided", "Decided", review.decidedCount], ["stale", "Stale", review.staleIds.length]] as [k, label, n]}
      <button role="tab" aria-selected={filter === k} class:on={filter === k} onclick={() => (filter = k as typeof filter)}>{label} <span class="n">{n}</span></button>
    {/each}
  </div>
  <div class="scroll">
    {#each groups as g (g.id)}
      {@const shown = g.items.filter((i) => visible(i.id))}
      {#if shown.length}
        <div class="group">
          <div class="ghead xs"><span>{g.title}</span><span class="faint">{g.items.filter((i) => review.decisions[i.id]).length}/{g.items.length}</span></div>
          {#each shown as it (it.id)}
            {@const d = review.decisions[it.id]}
            {@const k = kindOf(it.id)}
            <button class="item k-{k}" class:sel={review.selected === it.id} onclick={() => (review.selected = it.id)} aria-current={review.selected === it.id}>
              <span class="mark">{#if d}<Icon name={icon[d.kind]} size={11} />{:else if k === "stale"}<Icon name="warning" size={11} />{/if}</span>
              <span class="txt">
                <span class="t">{it.title}</span>
                <span class="sub xs">
                  {#each (it.badges ?? []).slice(0, 1) as b}<span class="chip {b.tone}">{b.label}</span>{/each}
                  {#if it.move}<span class="muted">{it.move.issues} issue{it.move.issues > 1 ? "s" : ""}</span>{/if}
                  {#if review.isStale(it.id)}<span class="chip warn">stale</span>{/if}
                  {#if d}<span class="dl">{d.label}{d.via === "accept-rest" ? " · as recommended" : ""}</span>{:else}<span class="faint">Recommended: {it.actions.find((a) => a.id === it.recommended)?.label}</span>{/if}
                  {#if d?.comment}<Icon name="chat" size={11} />{/if}
                  {#if review.agentStatus[it.id]}<Icon name="robot" size={11} />{/if}
                </span>
              </span>
            </button>
          {/each}
        </div>
      {/if}
    {/each}
  </div>
</nav>

<style>
  .list { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--dp-border); background: var(--dp-surface); }
  .tabs { display: flex; gap: 2px; padding: 8px 8px 6px; border-bottom: 1px solid var(--dp-border); }
  .tabs button { flex: 1; height: 26px; white-space: nowrap; padding: 0 4px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .tabs button.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .n { color: var(--dp-faint); margin-left: 2px; }
  .scroll { overflow: auto; padding: 4px 6px 16px; }
  .ghead { display: flex; justify-content: space-between; padding: 10px 8px 4px; font-weight: 500; color: var(--dp-muted); }
  .item { display: flex; gap: 9px; width: 100%; padding: 8px; border: 0; border-radius: 7px; background: transparent; text-align: left; cursor: pointer; align-items: flex-start; }
  .item:hover { background: var(--dp-hover); }
  .item.sel { background: var(--dp-card); box-shadow: inset 0 0 0 1px var(--dp-border-strong), var(--dp-shadow-sm); }
  .mark { flex: none; display: grid; place-items: center; width: 16px; height: 16px; margin-top: 1px; border-radius: 50%; border: 1.5px solid var(--k); background: var(--k-soft); color: var(--k-text); }
  .k-accept .mark, .k-reject .mark, .k-later .mark, .k-custom .mark { background: var(--k); color: #fff; }
  .k-open .mark { border-style: dashed; }
  .txt { display: grid; gap: 3px; min-width: 0; }
  .t { font-size: var(--dp-text-sm); color: var(--dp-strong); line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .sub { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; color: var(--dp-muted); }
  .dl { color: var(--k-text); font-weight: 500; }
</style>
