<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import type { ReviewItem } from "../lib/schema";
  import Icon from "./Icon.svelte";
  import { afterNumber, attention, glance, reportIcon, runLabel, stats } from "../lib/report";
  type Order = "decisions-first" | "reports-first" | "beside-source";
  let { review, order = "decisions-first", rich = false, onpick }: { review: Review; order?: Order; rich?: boolean; onpick?: (id: string) => void } = $props();

  const hasReports = $derived(review.reportItems.length > 0);
  let filter = $state<"all" | "open" | "decided" | "stale" | "reports">("all");
  const visible = (id: string) =>
    filter === "all" ||
    (filter === "open" && !review.isReport(id) && !review.decisions[id]) ||
    (filter === "decided" && !!review.decisions[id]) ||
    (filter === "stale" && review.isStale(id)) ||
    (filter === "reports" && review.isReport(id));
  type Group = { id: string; title: string; items: ReviewItem[]; nested?: Set<string> };
  const groups = $derived.by((): Group[] => {
    const base = (review.request.groups ?? [{ id: "", title: "Items" }]).map((g) => ({ ...g, items: review.items.filter((i) => (i.group ?? "") === g.id) }));
    if (!hasReports || order === "decisions-first") return base;
    if (order === "reports-first") return [...base].sort((a, b) => Number(b.items[0]?.type === "report") - Number(a.items[0]?.type === "report"));
    // Beside the source: each report followed by the decisions it raised; anything else after.
    const out: Group[] = review.reportItems.map((r) => {
      const ds = review.decisionsFrom(r.id);
      return { id: r.id, title: "", items: [r, ...ds], nested: new Set(ds.map((d) => d.id)) };
    });
    const rest = review.decisionItems.filter((d) => !d.fromReport);
    if (rest.length) out.push({ id: "other", title: "Other decisions", items: rest });
    return out;
  });
  const kindOf = (id: string) => (review.isStale(id) && !review.decisions[id] ? "stale" : review.decisions[id]?.kind ?? "open");
  const icon = { accept: "check", reject: "x", later: "later", custom: "custom" } as const;
  const arrow = { up: "arrowUp", down: "arrowDown", flat: "arrowRight" } as const;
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
        <div class="group" class:src={!g.title}>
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
                  {#if rich}
                    <span class="metrics xs">
                      {#if r.run?.status === "held"}<span class="held">{runLabel(r.run)}: {r.run.note?.toLowerCase()}</span>
                      {:else}
                        {#each stats(r).slice(0, 2) as mm}
                          <span class="mm"><b>{mm.value}</b> <span class="muted">{afterNumber(mm.label)}</span>{#if mm.delta}<span class="d {mm.delta.good === true ? 'good' : mm.delta.good === false ? 'bad' : ''}"><Icon name={arrow[mm.delta.dir]} size={9} />{mm.delta.text}</span>{/if}</span>
                        {/each}
                      {/if}
                    </span>
                  {/if}
                  <span class="sub xs">
                    {#if !rich}
                      {#if r.run?.status === "held"}<span class="held">{runLabel(r.run)}</span>{:else if m}<span class="muted"><b class="v">{m.value}</b> {afterNumber(m.label)}</span>{/if}
                    {/if}
                    {#if att.n}<span class="att {att.tone}"><Icon name="warning" size={10} /> {att.n} to look at</span>{/if}
                    {#if review.ackAt[it.id]}<span class="faint"><Icon name="check" size={10} /> acknowledged</span>{/if}
                    {#if review.askedOn(it.id)}<span class="asked"><Icon name="question" size={10} /> {review.askedOn(it.id)} asked</span>{/if}
                  </span>
                </span>
              </button>
            {:else}
              {@const d = review.decisions[it.id]}
              {@const k = kindOf(it.id)}
              <button class="item k-{k}" class:nested={g.nested?.has(it.id)} class:sel={review.selected === it.id} onclick={() => pick(it.id)} aria-current={review.selected === it.id}>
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
  .group.src { margin-top: 6px; padding-top: 4px; border-top: 1px solid var(--dp-border); }
  .group.src:first-child { border-top: 0; margin-top: 0; }
  .item { display: flex; gap: 9px; width: 100%; padding: 8px; border: 0; border-radius: 7px; background: transparent; text-align: left; cursor: pointer; align-items: flex-start; }
  .item:hover { background: var(--dp-hover); }
  .item.sel { background: var(--dp-card); box-shadow: inset 0 0 0 1px var(--dp-border-strong), var(--dp-shadow-sm); }
  .item.nested { padding-left: 22px; }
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
  .metrics { display: grid; gap: 1px; }
  .mm { display: flex; gap: 4px; align-items: baseline; flex-wrap: wrap; }
  .mm b { font-weight: 500; color: var(--dp-strong); }
  .d { display: inline-flex; align-items: center; gap: 2px; color: var(--dp-muted); }
  .d.good { color: var(--dp-ok-text); }
  .d.bad { color: var(--dp-danger-text); }
  .held { color: var(--dp-later); }
  .att { color: var(--dp-info-text); }
  .att.warn { color: var(--dp-warn-text); }
  .att.danger { color: var(--dp-danger-text); }
  .asked { color: var(--dp-accent); }
  .dl { color: var(--k-text); font-weight: 500; }
</style>
