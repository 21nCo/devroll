<script lang="ts">
  import { flushSync } from "svelte";
  import Icon from "../../../shell/Icon.svelte";
  import { anchorId, getRenderContext, opens, REVEAL_EVENT } from "../../model";
  import ReportLink from "../ReportLink.svelte";
  import { activeSort, exportValue, matchesFilter, nextSort, sortableColumnKey, sortRows, tableKey, type TableBlock, type TableSort } from "./model";

  // A table block: columns that sort, an optional filter, tones and links per row, and each row id as an anchor.
  // Rows the filter hides stay in the page (hidden), so a link to one still finds it and clears the filter.
  let { block, from }: { block: TableBlock; from: string } = $props();
  const context = getRenderContext();
  const uid = $props.id();

  // A revision may put another column in the sorted position, even under the same label.
  let sort = $state<(TableSort & { readonly columnKey: string | undefined }) | undefined>(undefined);
  let query = $state("");
  let section = $state<HTMLElement>();
  // A live revision may drop the table's filter; a query typed before then no longer applies.
  const active = $derived(block.filter ? query : "");
  const current = $derived(sort && sortableColumnKey(block, sort.column) === sort.columnKey ? activeSort(block, sort) : undefined);
  const rows = $derived(sortRows(block, current));
  const shown = $derived(block.rows.filter((row) => matchesFilter(row, active)).length);
  const filtering = $derived(active.trim() !== "");
  const ariaSort = (column: number) =>
    current?.column === column ? (current.dir === "asc" ? "ascending" : "descending") : undefined;
  const arrow = (column: number) => (current?.column === column ? (current.dir === "asc" ? "↑" : "↓") : "↕");

  // The filter text and the sort belong to one table: another table in its place starts without them.
  const key = $derived(tableKey(block));
  $effect.pre(() => {
    void key;
    query = "";
    sort = undefined;
  });
  // A sort that a revision ended is dropped, so a later revision cannot bring it back.
  $effect.pre(() => {
    if (sort && !current) sort = undefined;
  });

  // A link to a row the filter hides clears the filter first, so the row can scroll into view.
  $effect(() => {
    const element = section;
    if (!element) return;
    const reveal = (event: Event) => {
      if (event.target instanceof HTMLTableRowElement && event.target.hidden) {
        query = "";
        flushSync();
      }
    };
    element.addEventListener(REVEAL_EVENT, reveal);
    return () => element.removeEventListener(REVEAL_EVENT, reveal);
  });

  // In the app a click anywhere on a linked row follows the row's link, as a click on its first cell would.
  // With Ctrl or Command held a report opens in a new tab; an outside link already does so on a plain click.
  function followRow(event: MouseEvent) {
    if (context.mode !== "app" || !(event.target instanceof Element)) return;
    if (event.target.closest("a, button, input") || window.getSelection()?.toString()) return;
    if (!(event.currentTarget instanceof HTMLElement)) return;
    const anchor = event.currentTarget.querySelector<HTMLAnchorElement>("a.rlink");
    if (anchor && (event.ctrlKey || event.metaKey) && anchor.target !== "_blank") window.open(anchor.href, "_blank", "noopener");
    else anchor?.click();
  }
</script>

<section
  class="table-block"
  bind:this={section}
  id={block.id === undefined ? undefined : anchorId(from, block.id)}
  data-block="table"
  aria-labelledby="{uid}-title"
>
  <div class="label xs">
    <Icon name="report" size={14} />
    <span id="{uid}-title" class="title">{block.title}</span>
    <span class="grow"></span>
    {#if block.filter}
      <span class="muted count" data-count aria-live="polite">{filtering ? `${shown} of ${block.rows.length} rows` : ""}</span>
      <label class="filter">
        <Icon name="search" size={12} />
        <input type="search" placeholder="Filter {block.rows.length} rows" aria-label="Filter {block.title}" bind:value={query} data-filter />
      </label>
    {/if}
  </div>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling table takes focus so keyboard users can scroll it) -->
  <div class="frame" tabindex="0" role="region" aria-labelledby="{uid}-title">
    <table data-table>
      <thead>
        <tr>
          {#each block.columns as column, index (index)}
            <th scope="col" class:right={column.align === "right"} aria-sort={ariaSort(index)}>
              {#if column.sort}
                <button type="button" class="sort" data-sort-col={index} data-sort-kind={column.sort} onclick={() => (sort = { ...nextSort(block, current, index), columnKey: sortableColumnKey(block, index) })}>
                  {column.label}<span class="arr" aria-hidden="true">{arrow(index)}</span>
                </button>
              {:else}{column.label}{/if}
            </th>
          {/each}
        </tr>
      </thead>
      <tbody>
        <!-- Row ids are unique in a report. Keying by id keeps a linked row, and the focus on it, through a reload. -->
        {#each rows as row (row.id ?? row)}
          <tr
            class="tone-{row.tone ?? 'none'}"
            class:linked={opens(context, row.link)}
            id={row.id === undefined ? undefined : anchorId(from, row.id)}
            hidden={!matchesFilter(row, active)}
            onclick={row.link ? followRow : undefined}
          >
            {#each row.cells as cell, index (index)}
              <td class:right={block.columns[index]?.align === "right"} class:first={index === 0} data-v={exportValue(row, index, block.columns[index]?.sort)}>
                {#if index === 0 && row.link}
                  <!-- A label made up for a blank cell is marked, so an export's filter searches only what the agent wrote. -->
                  <ReportLink link={row.link} {from}>{#if cell.trim() !== ""}{cell}{:else if opens(context, row.link)}<span data-generated>{row.link.url === undefined ? "Open" : "Link"}</span>{/if}</ReportLink>{#if row.link.url === undefined && opens(context, row.link)}<span class="go" aria-hidden="true"><Icon name="arrowRight" size={11} /></span>{/if}
                {:else}{cell}{/if}
              </td>
            {/each}
          </tr>
        {/each}
        {#if block.rows.length === 0}
          <tr><td colspan={block.columns.length} class="muted">No rows.</td></tr>
        {:else if shown === 0}
          <tr data-empty><td colspan={block.columns.length} class="muted">No rows match “{active.trim()}”.</td></tr>
        {/if}
      </tbody>
    </table>
  </div>
  {#if block.note}<p class="xs muted note">{block.note}</p>{/if}
</section>

<style>
  .table-block { display: grid; gap: 6px; min-width: 0; scroll-margin-top: 80px; }
  .label { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-weight: 500; color: var(--dp-strong); min-width: 0; }
  .label :global(svg) { flex: none; color: var(--dp-muted); }
  .title { overflow-wrap: anywhere; }
  .grow { flex: 1; }
  .count { font-weight: 400; }
  .filter { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 7px; border: 1px solid var(--dp-border); border-radius: 6px; background: var(--dp-card); color: var(--dp-faint); font-weight: 400; }
  .filter:focus-within { border-color: var(--dp-accent); }
  .filter input { width: 150px; max-width: 40vw; border: 0; outline: 0; background: transparent; font: inherit; color: var(--dp-fg); }
  .frame { overflow-x: auto; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); }
  .frame:focus-visible { outline: 2px solid var(--dp-accent); outline-offset: 2px; }
  table { width: 100%; border-collapse: collapse; font-size: var(--dp-text-xs); }
  th { text-align: left; font-weight: 500; color: var(--dp-muted); padding: 7px 10px; border-bottom: 1px solid var(--dp-border); background: var(--dp-surface); white-space: nowrap; }
  .sort { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; }
  .sort:hover, th[aria-sort] .sort { color: var(--dp-strong); }
  .arr { color: var(--dp-faint); font-size: 10px; }
  td { padding: 6px 10px; border-bottom: 1px solid var(--dp-border); color: var(--dp-fg); vertical-align: top; overflow-wrap: anywhere; }
  tbody tr:last-child td { border-bottom: 0; }
  tr { scroll-margin-top: 80px; }
  .right { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  td.first { color: var(--dp-strong); }
  tr.linked { cursor: pointer; }
  tr.linked:hover td { background: var(--dp-hover); }
  .go { display: inline-flex; margin-left: 4px; color: var(--dp-accent); vertical-align: -1px; }
  tr.tone-danger td.first { box-shadow: inset 3px 0 0 var(--dp-danger); }
  tr.tone-warn td.first { box-shadow: inset 3px 0 0 var(--dp-warn); }
  tr.tone-ok td.first { box-shadow: inset 3px 0 0 var(--dp-ok); }
  tr.tone-info td.first { box-shadow: inset 3px 0 0 var(--dp-info-text); }
  tr:target td, tr:focus td { background: var(--dp-accent-soft); }
  tr:focus { outline: none; }
  .note { margin: 0; overflow-wrap: anywhere; }
</style>
