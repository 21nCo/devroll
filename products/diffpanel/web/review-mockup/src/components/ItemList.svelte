<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import type { ReviewItem } from "../lib/schema";
  import Icon from "./Icon.svelte";
  import { afterNumber, attention, glance, reportIcon, runLabel } from "../lib/report";
  let { review, onpick }: { review: Review; onpick?: (id: string) => void } = $props();

  const hasReports = $derived(review.reportItems.length > 0);
  let filter = $state<"all" | "open" | "decided" | "stale" | "reports">("all");
  const visible = (id: string) =>
    filter === "all" ||
    (filter === "open" && !review.isReport(id) && !review.decisions[id]) ||
    (filter === "decided" && !!review.decisions[id]) ||
    (filter === "stale" && review.isStale(id)) ||
    (filter === "reports" && review.isReport(id));
  type Group = { id: string; title: string; items: ReviewItem[] };
  // Reports come first, as a briefing, then the decisions (the owner's pick, Dec 16).
  const groups = $derived.by((): Group[] => {
    const base = (review.request.groups ?? [{ id: "", title: "Items" }]).map((g) => ({ ...g, items: review.items.filter((i) => (i.group ?? "") === g.id) }));
    return hasReports ? [...base].sort((a, b) => Number(b.items[0]?.type === "report") - Number(a.items[0]?.type === "report")) : base;
  });
  const kindOf = (id: string) => (review.isStale(id) && !review.decisions[id] ? "stale" : review.decisions[id]?.kind ?? "open");
  const icon = { accept: "check", reject: "x", later: "later", custom: "custom" } as const;
  const tabs = $derived([
    ["all", "All", review.items.length],
    ["open", hasReports ? "To decide" : "Open", review.openIds.length],
    ["decided", "Decided", review.decidedCount],
    hasReports ? ["reports", "Reports", review.reportItems.length] : ["stale", "Stale", review.staleIds.length],
  ] as const);
  const pick = (id: string) => (onpick ? onpick(id) : (review.selected = id));
  const ghead = (g: Group) => {
    if (!g.title) return "";
    const reports = g.items.every((i) => i.type === "report");
    return reports ? `${g.items.filter((i) => review.readAt[i.id]).length}/${g.items.length} read` : `${g.items.filter((i) => review.decisions[i.id]).length}/${g.items.length}`;
  };
</script>

<nav class="list" aria-label="Items">
  <div class="tabs" role="tablist">
    {#each tabs as [k, label, n]}
      <button role="tab" aria-selected={filter === k} class:on={filter === k} onclick={() => (filter = k as typeof filter)}>{label} <span class="n">{n}</span></button>
    {/each}
  </div>
  <div class="scroll">
    {#each groups as g (g.id)}
      {@const shown = g.items.filter((i) => visible(i.id))}
      {#if shown.length}
        <div class="group">
          {#if g.title}<div class="ghead xs"><span>{g.title}</span><span class="faint">{ghead(g)}</span></div>{/if}
          {#each shown as it (it.id)}
            {#if it.type === "report"}
              {@const r = it.report!}
              {@const att = attention(r)}
              {@const m = glance(r)}
              <button class="item report" class:sel={review.selected === it.id} class:unread={!review.readAt[it.id]} onclick={() => pick(it.id)} aria-current={review.selected === it.id}>
                <span class="rmark"><Icon name={reportIcon(r.icon)} size={11} /></span>
                <span class="txt">
                  <span class="t">{it.title}{#if !review.readAt[it.id]}<span class="udot" title="Not opened yet"></span>{/if}</span>
                  <span class="sub xs">
                    {#if r.run?.status === "held"}<span class="held">{runLabel(r.run)}</span>{:else if m}<span class="muted"><b class="v">{m.value}</b> {afterNumber(m.label)}</span>{/if}
                    {#if att.n}<span class="att {att.tone}"><Icon name="warning" size={10} /> {att.n} to look at</span>{/if}
                    {#if review.ackAt[it.id]}<span class="faint"><Icon name="check" size={10} /> acknowledged</span>{/if}
                    {#if review.askedOn(it.id)}<span class="asked"><Icon name="question" size={10} /> {review.askedOn(it.id)} asked</span>{/if}
                  </span>
                </span>
              </button>
            {:else}
              {@const d = review.decisions[it.id]}
              {@const k = kindOf(it.id)}
              <button class="item k-{k}" class:sel={review.selected === it.id} onclick={() => pick(it.id)} aria-current={review.selected === it.id}>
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
            {/if}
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
  .rmark { flex: none; display: grid; place-items: center; width: 16px; height: 16px; margin-top: 1px; border-radius: 4px; background: var(--dp-info-soft); color: var(--dp-info-text); }
  .txt { display: grid; gap: 3px; min-width: 0; }
  .t { font-size: var(--dp-text-sm); color: var(--dp-strong); line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .report:not(.unread) .t { color: var(--dp-fg); }
  .unread .t { font-weight: 500; }
  .udot { display: inline-block; width: 6px; height: 6px; margin-left: 6px; border-radius: 50%; background: var(--dp-accent); vertical-align: middle; }
  .sub { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; color: var(--dp-muted); }
  .sub span { display: inline-flex; align-items: center; gap: 3px; }
  .v { font-weight: 500; color: var(--dp-strong); }
  .held { color: var(--dp-later); }
  .att { color: var(--dp-info-text); }
  .att.warn { color: var(--dp-warn-text); }
  .att.danger { color: var(--dp-danger-text); }
  .asked { color: var(--dp-accent); }
  .dl { color: var(--k-text); font-weight: 500; }
</style>
