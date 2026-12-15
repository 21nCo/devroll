<script lang="ts">
  import type { TableBlock } from "../../lib/schema";
  import { render, anchorId } from "../../lib/report";
  import Icon from "../Icon.svelte";
  import A from "./A.svelte";
  let { b, rid }: { b: TableBlock; rid: string } = $props();
  const ctx = render();

  let sortBy = $state<number | null>(null);
  let dir = $state<1 | -1>(1);
  let q = $state("");
  const key = (r: TableBlock["rows"][number], i: number) => r.sort?.[i] ?? r.cells[i] ?? "";
  const rows = $derived.by(() => {
    const t = q.trim().toLowerCase();
    let out = t ? b.rows.filter((r) => r.cells.join(" ").toLowerCase().includes(t)) : [...b.rows];
    if (sortBy !== null) {
      const i = sortBy;
      out.sort((x, y) => {
        const a = key(x, i), c = key(y, i);
        if (a === null || a === "") return 1;
        if (c === null || c === "") return -1;
        return (typeof a === "number" && typeof c === "number" ? a - c : String(a).localeCompare(String(c))) * dir;
      });
    }
    return out;
  });
  function sort(i: number) {
    if (sortBy === i) dir = dir === 1 ? -1 : 1;
    else { sortBy = i; dir = b.columns[i]?.sort === "number" ? -1 : 1; }
  }
</script>

<section class="block" id={b.id ? anchorId(rid, b.id) : undefined}>
  <div class="label">
    <Icon name="rows" size={14} /> <span>{b.title}</span>
    <span class="grow"></span>
    {#if b.filter}
      <label class="filter xs"><Icon name="search" size={12} /><input placeholder="Filter {b.rows.length} rows" bind:value={q} data-filter /></label>
    {/if}
  </div>
  <div class="tablewrap">
    <table data-table>
      <thead>
        <tr>
          {#each b.columns as c, i}
            <th class:r={c.align === "right"} aria-sort={sortBy === i ? (dir === 1 ? "ascending" : "descending") : undefined}>
              {#if c.sort}
                <button class="sortbtn" data-sort-col={i} data-sort-kind={c.sort} onclick={() => sort(i)}>{c.label}<span class="arr">{sortBy === i ? (dir === 1 ? "↑" : "↓") : "↕"}</span></button>
              {:else}{c.label}{/if}
            </th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#each rows as row (row)}
          <tr
            class="t-{row.tone ?? ''}"
            class:linked={!!row.link}
            id={row.id ? anchorId(rid, row.id) : undefined}
            onclick={(e) => { if (row.link && ctx.mode === "app" && !(e.target as HTMLElement).closest("a")) { if (row.link.url && !row.link.to) window.open(row.link.url, "_blank", "noopener"); else ctx.go?.(row.link, e, rid); } }}
          >
            {#each row.cells as cell, ci}
              <td class:r={b.columns[ci]?.align === "right"} class:first={ci === 0} data-v={row.sort?.[ci] ?? cell}>
                {#if ci === 0 && row.link}<A link={row.link} from={rid}>{cell}</A>{#if row.link.to}<span class="go"><Icon name="arrowRight" size={11} /></span>{/if}{:else}{cell}{/if}
              </td>
            {/each}
          </tr>
        {:else}
          <tr><td colspan={b.columns.length} class="muted">No rows match “{q}”.</td></tr>
        {/each}
      </tbody>
    </table>
  </div>
  {#if b.note}<p class="xs muted">{b.note}</p>{/if}
</section>

<style>
  .block { display: grid; gap: 6px; min-width: 0; }
  .label { display: flex; align-items: center; gap: 6px; font-size: var(--dp-text-xs); font-weight: 500; color: var(--dp-strong); }
  .filter { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 7px; border: 1px solid var(--dp-border); border-radius: 6px; background: var(--dp-card); color: var(--dp-faint); font-weight: 400; }
  .filter input { width: 150px; border: 0; outline: 0; background: transparent; font: inherit; color: var(--dp-fg); }
  .tablewrap { overflow-x: auto; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); }
  table { width: 100%; border-collapse: collapse; font-size: var(--dp-text-xs); }
  th { text-align: left; font-weight: 500; color: var(--dp-muted); padding: 7px 10px; border-bottom: 1px solid var(--dp-border); background: var(--dp-surface); white-space: nowrap; }
  .sortbtn { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; }
  .sortbtn:hover { color: var(--dp-strong); }
  .arr { color: var(--dp-faint); font-size: 10px; }
  td { padding: 6px 10px; border-bottom: 1px solid var(--dp-border); color: var(--dp-fg); vertical-align: top; }
  tr:last-child td { border-bottom: 0; }
  .r { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  td.first { color: var(--dp-strong); white-space: nowrap; }
  tr.linked { cursor: pointer; }
  tr.linked:hover td { background: var(--dp-hover); }
  .go { display: inline-flex; margin-left: 4px; color: var(--dp-accent); vertical-align: -1px; }
  tr.t-danger td.first { box-shadow: inset 3px 0 0 var(--dp-danger); }
  tr.t-warn td.first { box-shadow: inset 3px 0 0 var(--dp-warn); }
</style>
