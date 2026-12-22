<script lang="ts">
  import type { ReportReceipt, ReviewReportItem } from "diffpanel";
  import type { StoredReview } from "../lib/api";
  import ReportList from "../reports/list/ReportList.svelte";
  import Icon from "../shell/Icon.svelte";
  import {
    actionLabel, decisionsByItem, FILTERS, filterCounts, groupItems, itemStatus, matchesFilter, type ItemFilter,
  } from "./model";

  let { review, reports, receipts, selected, filter = $bindable(), onpick, onreportpick }: {
    review: StoredReview;
    reports: readonly ReviewReportItem[];
    receipts: ReadonlyMap<string, ReportReceipt>;
    selected: string | null;
    filter: ItemFilter;
    onpick: (itemId: string) => void;
    onreportpick: (itemId: string) => void;
  } = $props();

  const decided = $derived(decisionsByItem(review));
  const stale = $derived(new Set(review.decisions.stale));
  const counts = $derived(filterCounts(review));
  const groups = $derived(groupItems(review));
  const selectedIsReport = $derived(reports.some((report) => report.id === selected));
  const icon = { accept: "check", reject: "x", later: "later", custom: "custom", stale: "warning" } as const;

  // Whether the selected row is in the list at all: it leaves under a filter its status no longer matches and
  // re-enters, off-screen, when its status matches again (clearing a decided item under Open).
  const selectedShown = $derived(selected !== null && groups.some((group) => group.items.some((item) => item.id === selected && matchesFilter(filter, item.id, decided, stale))));

  let decisionScroller: HTMLElement | undefined = $state();
  let reportScroller: HTMLElement | undefined = $state();
  // Whenever the selection changes, its row scrolls into view inside the list. Only the list scrolls, never
  // the page around it, so opening a review leaves the owner at its header.
  // A filter change counts too: the selected row may have been hidden when it was picked. So does the row
  // mounting again with no change of selection or filter.
  $effect(() => {
    const id = selected;
    void filter;
    void selectedShown;
    const scroller = selectedIsReport ? reportScroller : decisionScroller;
    if (!scroller || id === null) return;
    const row = [...scroller.querySelectorAll<HTMLElement>("[data-item]")].find((element) => element.dataset.item === id);
    if (!row) return;
    const box = scroller.getBoundingClientRect();
    const at = row.getBoundingClientRect();
    if (at.top < box.top) scroller.scrollTop -= box.top - at.top;
    else if (at.bottom > box.bottom) scroller.scrollTop += Math.min(at.bottom - box.bottom, at.top - box.top);
  });
</script>

<div class="list">
  {#if reports.length}
    <div class="report-scroll" class:with-decisions={groups.length > 0} bind:this={reportScroller}>
      <ReportList {reports} {receipts} {selected} onpick={onreportpick} />
    </div>
  {/if}
  {#if groups.length || !reports.length}
  <nav aria-label="Items">
  <div class="tabs" role="group" aria-label="Show items">
    {#each FILTERS as { id, label } (id)}
      <button type="button" aria-pressed={filter === id} class:on={filter === id} onclick={() => (filter = id)}>
        {label} <span class="n" data-testid="count-{id}">{counts[id]}</span>
      </button>
    {/each}
  </div>
  <div class="scroll" bind:this={decisionScroller}>
    {#each groups as group (group.id)}
      {@const shown = group.items.filter((item) => matchesFilter(filter, item.id, decided, stale))}
      {#if shown.length}
        <section class="group" aria-label={group.title}>
          <div class="ghead xs">
            <span class="gtitle">{group.title}</span>
            <span class="faint count">{group.items.filter((item) => decided.has(item.id)).length}/{group.items.length}</span>
          </div>
          {#each shown as item (item.id)}
            {@const decision = decided.get(item.id)}
            {@const status = itemStatus(item.id, decided, stale)}
            <button
              type="button"
              class="item k-{status}"
              class:sel={selected === item.id}
              aria-current={selected === item.id ? "true" : undefined}
              data-item={item.id}
              onclick={() => onpick(item.id)}
            >
              <span class="mark" title={status === "open" ? "Open" : status === "stale" ? "Stale" : decision?.label}>
                {#if status !== "open"}<Icon name={icon[status]} size={11} />{/if}
              </span>
              <span class="txt">
                <span class="t">{item.title}</span>
                <span class="sub xs">
                  {#each item.badges ?? [] as badge, index (index)}<span class="chip">{badge}</span>{/each}
                  {#if stale.has(item.id)}<span class="chip warn">stale</span>{/if}
                  {#if decision}
                    <span class="dl">{decision.label}{decision.via === "accept-rest" ? " · as recommended" : ""}</span>
                    {#if decision.comment?.trim()}<Icon name="chat" size={11} label="Has a comment" />{/if}
                  {:else}
                    <span class="faint">Recommended: {actionLabel(item, item.recommended)}</span>
                  {/if}
                </span>
              </span>
            </button>
          {/each}
        </section>
      {/if}
    {:else}
      <p class="xs muted none">This review has no items.</p>
    {/each}
    {#if groups.length && !counts[filter]}
      <p class="xs muted none">No {filter} items.</p>
    {/if}
  </div>
  </nav>
  {/if}
</div>

<style>
  .list, nav { display: flex; flex-direction: column; min-height: 0; background: var(--dp-surface); }
  nav { flex: 1; }
  .tabs { display: flex; gap: 2px; padding: 8px 8px 6px; border-bottom: 1px solid var(--dp-border); }
  .tabs button { flex: 1; height: 26px; white-space: nowrap; padding: 0 4px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .tabs button.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .n { color: var(--dp-faint); margin-left: 2px; }
  .scroll { flex: 1; min-height: 0; overflow: auto; padding: 4px 6px 16px; }
  .report-scroll { overflow: auto; padding: 4px 6px; }
  .report-scroll.with-decisions { max-height: 48%; border-bottom: 1px solid var(--dp-border); }
  .ghead { display: flex; justify-content: space-between; gap: 8px; padding: 10px 8px 4px; font-weight: 500; color: var(--dp-muted); }
  /* A long unbroken title wraps inside the list, and the decided count stays at the end of the row. */
  .gtitle { min-width: 0; overflow-wrap: anywhere; }
  .count { flex: none; }
  .item { display: flex; gap: 9px; width: 100%; padding: 8px; border: 0; border-radius: 7px; background: transparent; text-align: left; cursor: pointer; align-items: flex-start; }
  .item:hover { background: var(--dp-hover); }
  .item.sel { background: var(--dp-card); box-shadow: inset 0 0 0 1px var(--dp-border-strong), var(--dp-shadow-sm); }
  .mark { flex: none; display: grid; place-items: center; width: 16px; height: 16px; margin-top: 1px; border-radius: 50%; border: 1.5px solid var(--k); background: var(--k-soft); color: var(--k-text); }
  .k-accept .mark, .k-reject .mark, .k-later .mark, .k-custom .mark { background: var(--k); color: var(--dp-on-fill); }
  .k-open .mark { border-style: dashed; }
  .txt { display: grid; gap: 3px; min-width: 0; }
  .t { font-size: var(--dp-text-sm); color: var(--dp-strong); line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .sub { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; color: var(--dp-muted); }
  .dl { color: var(--k-text); font-weight: 500; }
  .none { padding: 12px 8px; }
  @container (max-width: 720px) {
    .report-scroll.with-decisions { max-height: 18vh; }
  }
</style>
