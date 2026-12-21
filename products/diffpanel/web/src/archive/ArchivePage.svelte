<!-- The Archive page: every archived review, report and report set in one searchable table, with the auto-archive
     rule and the series beside it. Archived items stay readable; Restore puts one back in its list. -->
<script lang="ts">
  import { onMount } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import type { ArchiveClient, ReviewClient, ReviewSummary, StoredReview } from "../lib/api";
  import Icon from "../shell/Icon.svelte";
  import {
    archivedRows, autoArchiveLine, BY_FILTERS, dayMonth, filterRows, KIND_FILTERS, KIND_LABEL, needsDetail, seriesCards,
    type ByFilter, type KindFilter,
  } from "./model";

  /** How many review details load at once to tell reviews, reports and report sets apart. */
  const DETAIL_LOADS = 4;

  let { client, loadSettings, onopen, onchange }: {
    client: Pick<ReviewClient, "listReviews" | "getReview"> & Partial<Pick<ArchiveClient, "unarchiveReview" | "unarchiveSeries">>;
    /** The host settings, for the auto-archive rule. Without them the card describes the rule in general. */
    loadSettings?: () => Promise<{ autoArchiveDays?: number | null }>;
    onopen: (reviewId: string) => void;
    /** Called after a restore, so the working lists can refresh. */
    onchange?: () => void;
  } = $props();

  let summaries = $state<ReviewSummary[]>([]);
  /** The host's auto-archive setting in days, null for Never, or undefined when not known. */
  let autoArchiveDays = $state<number | null | undefined>();
  let loaded = $state(false);
  let loadError = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  /** Review or series IDs with a restore in flight. */
  let restoring = $state<string[]>([]);
  const details = new SvelteMap<string, StoredReview>();

  let query = $state("");
  let kind = $state<KindFilter>("all");
  let by = $state<ByFilter>("all");

  const rows = $derived(archivedRows(summaries, details));
  const shown = $derived(filterRows(rows, { query, kind, by }));
  const series = $derived(seriesCards(summaries));
  const autoCount = $derived(rows.filter((row) => row.by === "auto").length);
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

  async function loadDetails(list: readonly ReviewSummary[]) {
    const queue = list.filter((summary) => needsDetail(summary) && details.get(summary.reviewId)?.request.revision !== summary.revision).map((summary) => summary.reviewId);
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        try {
          const detail = await client.getReview(id);
          if (detail) details.set(id, detail);
        } catch {
          // The row keeps its summary kind and no done date.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DETAIL_LOADS, queue.length) }, worker));
  }

  async function load() {
    try {
      summaries = await client.listReviews({ includeArchived: true });
      loadError = null;
      loaded = true;
      void loadDetails(summaries);
    } catch (error) {
      loadError = message(error);
    }
  }

  async function restore(id: string, run: () => Promise<unknown>) {
    restoring = [...restoring, id];
    actionError = null;
    try {
      await run();
      onchange?.();
      await load();
    } catch (error) {
      actionError = `Could not restore it: ${message(error)}`;
    } finally {
      restoring = restoring.filter((entry) => entry !== id);
    }
  }

  onMount(() => {
    void load();
    loadSettings?.().then((settings) => (autoArchiveDays = settings.autoArchiveDays), () => {});
  });
</script>

<div class="page">
  <header>
    <div class="row xs muted"><span class="eyebrow">Archive</span><span class="faint">·</span><span>{rows.length} {rows.length === 1 ? "item" : "items"}</span></div>
    <h1>Archived reviews and reports</h1>
    <p class="sm muted">Archived items leave the working lists but stay readable, searchable and exportable. Agents still read their decisions over MCP. Restore puts one back.</p>
  </header>
  {#if loadError}<p class="notice xs" role="alert">Could not load the archive: {loadError}</p>{/if}
  {#if actionError}<p class="notice xs" role="alert">{actionError}</p>{/if}
  <div class="cols">
    <section class="main">
      <div class="filters">
        <label class="search">
          <Icon name="search" size={14} />
          <input placeholder="Search the archive" bind:value={query} aria-label="Search the archive" />
        </label>
        <div class="seg" role="group" aria-label="Kind">
          {#each KIND_FILTERS as option (option.id)}
            <button type="button" aria-pressed={kind === option.id} onclick={() => (kind = option.id)}>{option.label}</button>
          {/each}
        </div>
        <div class="seg" role="group" aria-label="Archived by">
          {#each BY_FILTERS as option (option.id)}
            <button type="button" aria-pressed={by === option.id} onclick={() => (by = option.id)}>{option.label}</button>
          {/each}
        </div>
      </div>
      <div class="table" role="table" aria-label="Archived items">
        <div class="tr th xs" role="row">
          <span role="columnheader">Title</span><span role="columnheader">Kind</span><span role="columnheader">Done</span><span role="columnheader">Archived</span><span role="columnheader"><span class="sr">Actions</span></span>
        </div>
        {#each shown as row (row.reviewId)}
          <div class="tr" role="row">
            <span role="cell" class="ttl">
              <button type="button" class="link" onclick={() => onopen(row.reviewId)}>{row.title}</button>
              {#if row.series}<span class="xs muted">{row.series.title} series</span>{/if}
            </span>
            <span role="cell" class="xs"><span class="chip">{KIND_LABEL[row.kind]}</span></span>
            <span role="cell" class="xs muted">{row.doneAt ? dayMonth(row.doneAt) : "—"}</span>
            <span role="cell" class="xs muted">{dayMonth(row.archivedAt)} {#if row.by === "auto"}<span class="chip info">auto</span>{/if}</span>
            <span role="cell" class="act">
              {#if client.unarchiveReview}
                <button type="button" class="btn sm" aria-label="Restore {row.title}" disabled={restoring.includes(row.reviewId)}
                  onclick={() => restore(row.reviewId, () => client.unarchiveReview!(row.reviewId))}><Icon name="restore" size={12} /> Restore</button>
              {/if}
            </span>
          </div>
        {:else}
          <p class="empty sm muted">
            {#if !loaded}{loadError ? "The archive is not available yet." : "Loading…"}
            {:else if kind === "chapters"}Chapter review runs are not listed in the archive yet.
            {:else if rows.length === 0}Nothing is archived.
            {:else}No archived item matches.{/if}
          </p>
        {/each}
      </div>
    </section>
    <aside class="side">
      <section class="card" aria-labelledby="archive-auto">
        <h2 class="sm" id="archive-auto"><Icon name="clock" size={14} /> Auto-archive</h2>
        <p class="xs">{autoArchiveDays === undefined ? "" : autoArchiveDays === null ? "Never" : `After ${autoArchiveDays} days`}</p>
        <p class="xs muted">{autoArchiveLine(autoArchiveDays)}</p>
        {#if loaded}<p class="xs faint">{autoCount} archived automatically.</p>{/if}
      </section>
      <section class="card" aria-labelledby="archive-series">
        <h2 class="sm" id="archive-series"><Icon name="loop" size={14} /> Series</h2>
        {#each series as card (card.id)}
          <div class="srow xs">
            <span class="grow">{card.title}</span><span class="faint">{card.archived} archived</span>
            {#if card.archived && client.unarchiveSeries}
              <button type="button" class="btn ghost sm" aria-label="Restore all of {card.title}" disabled={restoring.includes(card.id)}
                onclick={() => restore(card.id, () => client.unarchiveSeries!(card.id))}>Restore all</button>
            {/if}
          </div>
        {:else}
          <p class="xs muted">{loaded ? "No report series yet." : "Loading…"}</p>
        {/each}
      </section>
    </aside>
  </div>
</div>

<style>
  .page { padding: 18px 24px 40px; display: grid; gap: 16px; max-width: 1180px; container-type: inline-size; }
  header { display: grid; gap: 4px; }
  h1 { font-size: 19px; }
  .notice { margin: 0; padding: 6px 10px; border-radius: 7px; background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .cols { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 20px; align-items: start; }
  .main { display: grid; gap: 10px; min-width: 0; }
  .filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .search { display: flex; align-items: center; gap: 6px; padding: 0 8px; height: 30px; border: 1px solid var(--dp-border); border-radius: 7px; background: var(--dp-card); color: var(--dp-faint); flex: 1 1 220px; }
  .search input { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; font-size: var(--dp-text-sm); color: var(--dp-fg); }
  .seg { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px; border: 1px solid var(--dp-border); border-radius: 8px; background: var(--dp-sunken); }
  .seg button { height: 24px; padding: 0 9px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .seg button:hover { color: var(--dp-strong); }
  .seg button[aria-pressed="true"] { background: var(--dp-card); color: var(--dp-strong); box-shadow: 0 0 0 1px var(--dp-border); }
  .table { border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); overflow: hidden; }
  .tr { display: grid; grid-template-columns: minmax(0, 1fr) 120px 70px 110px 96px; gap: 10px; align-items: center; padding: 9px 12px; border-top: 1px solid var(--dp-border); }
  .tr.th { border-top: 0; background: var(--dp-sunken); color: var(--dp-muted); font-weight: 500; padding: 6px 12px; }
  .ttl { display: grid; gap: 2px; min-width: 0; }
  .link { padding: 0; border: 0; background: none; color: var(--dp-accent); font-size: var(--dp-text-sm); text-align: left; cursor: pointer; overflow-wrap: anywhere; }
  .link:hover { text-decoration: underline; }
  .act { justify-self: end; }
  .empty { padding: 14px 12px; margin: 0; border-top: 1px solid var(--dp-border); }
  .side { display: grid; gap: 12px; }
  .card { display: grid; gap: 8px; padding: 12px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); }
  .card h2 { display: flex; gap: 6px; align-items: center; margin: 0; }
  .card p { margin: 0; }
  .card p:empty { display: none; }
  .srow { display: flex; align-items: center; gap: 8px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  @container (max-width: 860px) {
    .cols { grid-template-columns: minmax(0, 1fr); }
    .tr { grid-template-columns: minmax(0, 1fr) 96px; }
    .tr > :nth-child(2), .tr > :nth-child(3), .tr > :nth-child(4) { display: none; }
  }
</style>
