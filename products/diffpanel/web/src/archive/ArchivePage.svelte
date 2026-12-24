<!-- The Archive page: every archived review, report and report set in one searchable table, with the auto-archive
     rule and the series beside it. Archived items stay readable; Restore puts one back in its list. -->
<script lang="ts">
  import { onMount, tick } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import type { ArchiveClient, ReviewClient, ReviewSummary, SeriesClient, StoredReview } from "../lib/api";
  import { formatDay } from "../lib/review";
  import Icon from "../shell/Icon.svelte";
  import {
    archivedRows, autoArchiveLine, BY_FILTERS, filterRows, KIND_FILTERS, KIND_LABEL, needsDetail, seriesCards,
    type ByFilter, type KindFilter,
  } from "./model";

  /** How many review details load at once to tell reviews, reports and report sets apart. */
  const DETAIL_LOADS = 4;

  let { client, refresh = 0, autoArchive, loadSettings, onopen, onchange }: {
    client: Pick<ReviewClient, "listReviews" | "getReview">
      & Partial<Pick<ArchiveClient, "unarchiveReview" | "unarchiveSeries"> & Pick<SeriesClient, "getSeries">>;
    /** Incremented by the host shell when another Archive instance completes a restore. */
    refresh?: number;
    /** The auto-archive setting when the shell keeps it, so a change in Settings shows here at once. */
    autoArchive?: number | null;
    /** The host settings, for the auto-archive rule. Without them the card describes the rule in general. */
    loadSettings?: () => Promise<{ autoArchiveDays?: number | null }>;
    onopen: (reviewId: string) => void;
    /** Called after a restore, so the working lists can refresh. */
    onchange?: () => void;
  } = $props();

  let summaries = $state<ReviewSummary[]>([]);
  /** The host's auto-archive setting in days, null for Never, or undefined when not known. */
  let loadedDays = $state<number | null | undefined>();
  const autoArchiveDays = $derived(autoArchive === undefined ? loadedDays : autoArchive);
  let loaded = $state(false);
  let loadError = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  /** Review or series IDs with a restore in flight. */
  let restoring = $state<string[]>([]);
  const details = new SvelteMap<string, StoredReview>();
  const pendingDetails = new SvelteSet<string>();
  const failedDetails = new SvelteSet<string>();
  const seriesMembers = new SvelteMap<string, Set<string>>();
  const pendingSeries = new SvelteSet<string>();
  const failedSeries = new SvelteSet<string>();

  let query = $state("");
  let kind = $state<KindFilter>("all");
  let by = $state<ByFilter>("all");

  let searchInput: HTMLInputElement | undefined;
  let tableEl: HTMLDivElement | undefined;
  let seriesEl: HTMLElement | undefined;

  const unresolvedIds = $derived(new Set([...pendingDetails, ...failedDetails]));
  const rows = $derived(archivedRows(summaries, details, unresolvedIds));
  const shown = $derived(filterRows(rows, { query, kind, by }));
  const series = $derived(seriesCards(summaries, details).map((card) => {
    const resolved = client.getSeries ? seriesMembers.get(card.id) : undefined;
    const archived = resolved ? resolved.size : card.archived;
    const ready = client.getSeries
      ? resolved !== undefined && !pendingSeries.has(card.id) && !failedSeries.has(card.id)
      : pendingDetails.size === 0 && failedDetails.size === 0;
    return { ...card, archived, ready };
  }));
  const autoCount = $derived(rows.filter((row) => row.by === "auto").length);
  const autoArchiveHeading = $derived.by(() => {
    if (autoArchiveDays === undefined) return "";
    if (autoArchiveDays === null) return "Never";
    return `After ${autoArchiveDays} days`;
  });
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

  let alive = true;
  let loadGeneration = 0;
  let loading: Promise<void> | null = null;
  let loadAgain = false;
  let seenRefresh: number | undefined;
  let ownChanges = 0;

  $effect(() => {
    const current = refresh;
    if (seenRefresh === undefined) {
      seenRefresh = current;
      return;
    }
    if (current === seenRefresh) return;
    const delta = current - seenRefresh;
    seenRefresh = current;
    if (ownChanges > 0 && delta > 0) {
      const consume = Math.min(ownChanges, delta);
      ownChanges -= consume;
      if (delta === consume) return;
    }
    void load();
  });

  async function loadSeries(ids: readonly string[], generation: number, retry = false) {
    const getSeries = client.getSeries;
    if (!getSeries) return;
    const queue = ids.filter((id) => !seriesMembers.has(id) && !pendingSeries.has(id) && (retry || !failedSeries.has(id)));
    if (!queue.length) return;
    for (const id of queue) {
      pendingSeries.add(id);
      failedSeries.delete(id);
    }
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        if (!alive || generation !== loadGeneration) return;
        try {
          const list = await getSeries(id);
          if (!alive || generation !== loadGeneration) return;
          const archivedIds = new Set(summaries.filter(needsDetail).map((entry) => entry.reviewId));
          const members = new Set(
            list.instances
              .filter((instance) => typeof instance.archivedAt === "string" || archivedIds.has(instance.reviewId))
              .map((instance) => instance.reviewId),
          );
          seriesMembers.set(id, members);
        } catch {
          if (alive && generation === loadGeneration) failedSeries.add(id);
        } finally {
          if (alive && generation === loadGeneration) pendingSeries.delete(id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DETAIL_LOADS, queue.length) }, worker));
  }

  function syncDetails(list: readonly ReviewSummary[], generation: number) {
    const archived = new Map<string, ReviewSummary>();
    for (const summary of list) {
      if (needsDetail(summary)) archived.set(summary.reviewId, summary);
    }
    for (const [id, detail] of [...details]) {
      const current = archived.get(id);
      if (!current || detail.request.revision !== current.revision) details.delete(id);
    }
    pendingDetails.clear();
    failedDetails.clear();
    seriesMembers.clear();
    pendingSeries.clear();
    failedSeries.clear();
    void loadSeries(seriesCards(list, details).map((card) => card.id), generation);
    void loadDetails([...archived.values()], generation);
  }

  async function loadDetails(list: readonly ReviewSummary[], generation: number) {
    const queue = list.filter((summary) => {
      const cached = details.get(summary.reviewId);
      const hasReports = cached?.request.items.some((item) => item.type === "report") ?? false;
      // Reports, report sets and mixed reviews can record report reads in another tab without bumping revision.
      return !cached || cached.request.revision !== summary.revision || summary.decisionItems === 0 || hasReports;
    });
    for (const summary of queue) {
      pendingDetails.add(summary.reviewId);
      failedDetails.delete(summary.reviewId);
    }
    const worker = async () => {
      for (let summary = queue.shift(); summary !== undefined; summary = queue.shift()) {
        if (!alive || generation !== loadGeneration) return;
        try {
          const detail = await client.getReview(summary.reviewId);
          if (!alive || generation !== loadGeneration) return;
          if (detail?.request.revision === summary.revision &&
            summaries.some((entry) => entry.reviewId === summary.reviewId && needsDetail(entry) && entry.revision === summary.revision)) {
            details.set(summary.reviewId, detail);
            void loadSeries(seriesCards(summaries, details).map((card) => card.id), generation);
          }
        } catch {
          if (alive && generation === loadGeneration) failedDetails.add(summary.reviewId);
        } finally {
          if (alive && generation === loadGeneration) pendingDetails.delete(summary.reviewId);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DETAIL_LOADS, queue.length) }, worker));
  }

  function retryDetails() {
    const retryIds = new Set(failedDetails);
    if (!retryIds.size) return;
    const toRetry = summaries.filter((summary) => needsDetail(summary) && retryIds.has(summary.reviewId));
    void loadDetails(toRetry, loadGeneration);
  }

  function retrySeries() {
    const retryIds = [...failedSeries];
    if (!retryIds.length) return;
    void loadSeries(retryIds, loadGeneration, true);
  }

  function load(): Promise<void> {
    if (loading) {
      loadAgain = true;
      return loading;
    }
    loading = (async () => {
      do {
        loadAgain = false;
        try {
          const next = await client.listReviews({ includeArchived: true });
          if (!alive) return;
          if (loadAgain) continue;
          summaries = next;
          loadError = null;
          loaded = true;
          const generation = ++loadGeneration;
          syncDetails(next, generation);
        } catch (error) {
          if (!alive) return;
          if (loadAgain) continue;
          loadError = message(error);
        }
      } while (loadAgain && alive);
    })().finally(() => (loading = null));
    return loading;
  }

  async function restoreFocus(target: { scope: "row" | "series"; index: number }, trigger: HTMLElement) {
    await tick();
    if (!alive) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== trigger) return;
    const container = target.scope === "row" ? tableEl : seriesEl;
    const selector = target.scope === "row" ? "button[data-restore-row]:not(:disabled)" : "button[data-restore-series]:not(:disabled)";
    const buttons = container ? [...container.querySelectorAll<HTMLButtonElement>(selector)] : [];
    const next = buttons[Math.min(target.index, buttons.length - 1)] ?? searchInput;
    next?.focus();
  }

  async function restore(
    key: string,
    run: () => Promise<readonly string[]>,
    focusTarget: { scope: "row" | "series"; index: number },
    trigger: EventTarget | null,
  ) {
    const triggerEl = trigger instanceof HTMLElement ? trigger : null;
    const hadFocus = triggerEl !== null && document.activeElement === triggerEl;
    restoring = [...restoring, key];
    actionError = null;
    try {
      const reviewIds = new Set(await run());
      if (alive && reviewIds.size) {
        summaries = summaries.map((entry) =>
          reviewIds.has(entry.reviewId) ? { ...entry, archivedAt: undefined, archivedBy: undefined } : entry,
        );
        for (const reviewId of reviewIds) {
          details.delete(reviewId);
          pendingDetails.delete(reviewId);
          failedDetails.delete(reviewId);
        }
        for (const [seriesId, members] of [...seriesMembers]) {
          let changed = false;
          for (const reviewId of reviewIds) {
            if (members.has(reviewId)) changed = true;
          }
          if (changed) {
            seriesMembers.set(seriesId, new Set([...members].filter((entry) => !reviewIds.has(entry))));
          }
        }
      }
      if (alive && hadFocus && triggerEl) {
        await restoreFocus(focusTarget, triggerEl);
      }
      if (alive) ownChanges += 1;
      onchange?.();
      if (!alive) return;
      await load();
    } catch (error) {
      if (alive) actionError = `Could not restore it: ${message(error)}`;
    } finally {
      if (alive) restoring = restoring.filter((entry) => entry !== key);
    }
  }

  onMount(() => {
    void load();
    loadSettings?.().then((settings) => {
      if (alive) loadedDays = settings.autoArchiveDays;
    }, () => {});
    return () => {
      alive = false;
    };
  });
</script>

<div class="page">
  <header>
    <div class="row xs muted"><span class="eyebrow">Archive</span><span class="faint">·</span><span>{rows.length} {rows.length === 1 ? "item" : "items"}</span></div>
    <h1>Archived reviews and reports</h1>
    <p class="sm muted">Archived items leave the working lists but stay readable, searchable and exportable. Agents still read their decisions over MCP. Restore puts one back.</p>
  </header>
  {#if loadError}
    <div class="notice xs" role="alert">
      <span>Could not load the archive: {loadError}</span>
      <button type="button" class="btn ghost sm" onclick={() => void load()}>Retry</button>
    </div>
  {/if}
  {#if actionError}<p class="notice xs" role="alert">{actionError}</p>{/if}
  {#if failedDetails.size > 0}
    <div class="notice xs" role="alert">
      <span>Could not load details for {failedDetails.size} archived {failedDetails.size === 1 ? "item" : "items"}.</span>
      <button type="button" class="btn ghost sm" onclick={retryDetails}>Retry details</button>
    </div>
  {/if}
  {#if failedSeries.size > 0}
    <div class="notice xs" role="alert">
      <span>Could not verify archived counts for {failedSeries.size} series.</span>
      <button type="button" class="btn ghost sm" onclick={retrySeries}>Retry series</button>
    </div>
  {/if}
  <div class="cols">
    <section class="main">
      <div class="filters">
        <label class="search">
          <Icon name="search" size={14} />
          <input bind:this={searchInput} placeholder="Search the archive" bind:value={query} aria-label="Search the archive" />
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
      <div class="table" role="table" aria-label="Archived items" bind:this={tableEl}>
        <div class="tr th xs" role="row">
          <span role="columnheader">Title</span><span role="columnheader">Kind</span><span role="columnheader">Done</span><span role="columnheader">Archived</span><span role="columnheader"><span class="sr">Actions</span></span>
        </div>
        {#each shown as row, index (row.reviewId)}
          <div class="tr" role="row">
            <span role="cell" class="ttl">
              <button type="button" class="link" onclick={() => onopen(row.reviewId)}>{row.title}</button>
              {#if row.series}<span class="xs muted">{row.series.title} series</span>{/if}
            </span>
            <span role="cell" class="xs kind"><span class="chip">{KIND_LABEL[row.kind]}</span></span>
            <span role="cell" class="xs muted done" data-label="Done">{row.detailed && row.doneAt ? formatDay(row.doneAt) : "—"}</span>
            <span role="cell" class="xs muted arch" data-label="Archived">{formatDay(row.archivedAt)} {#if row.by === "auto"}<span class="chip info">auto</span>{/if}</span>
            <span role="cell" class="act">
              {#if client.unarchiveReview}
                <button type="button" class="btn sm" data-restore-row aria-label="Restore {row.title}" disabled={restoring.includes(`review:${row.reviewId}`)}
                  onclick={(event) => restore(`review:${row.reviewId}`, async () => { await client.unarchiveReview!(row.reviewId); return [row.reviewId]; }, { scope: "row", index }, event.currentTarget)}><Icon name="restore" size={12} /> Restore</button>
              {/if}
            </span>
          </div>
        {:else}
          <p class="empty sm muted">
            {#if !loaded}{loadError ? "The archive is not available yet." : "Loading…"}
            {:else if kind === "chapters"}Chapter review runs are not listed in the archive yet.
            {:else if rows.length === 0}Nothing is archived.
            {:else if kind !== "all" && pendingDetails.size > 0}Loading…
            {:else if kind !== "all" && failedDetails.size > 0}Some item details could not be loaded.
            {:else}No archived item matches.{/if}
          </p>
        {/each}
      </div>
    </section>
    <aside class="side">
      <section class="card" aria-labelledby="archive-auto">
        <h2 class="sm" id="archive-auto"><Icon name="clock" size={14} /> Auto-archive</h2>
        <p class="xs">{autoArchiveHeading}</p>
        <p class="xs muted">{autoArchiveLine(autoArchiveDays)}</p>
        {#if loaded}<p class="xs faint">{autoCount} archived automatically.</p>{/if}
      </section>
      <section class="card" aria-labelledby="archive-series" bind:this={seriesEl}>
        <h2 class="sm" id="archive-series"><Icon name="loop" size={14} /> Series</h2>
        {#each series as card, index (card.id)}
          <div class="srow xs">
            <span class="grow">{card.title}</span><span class="faint">{card.archived} archived</span>
            {#if card.archived && client.unarchiveSeries}
              <button type="button" class="btn ghost sm" data-restore-series aria-label="Restore all of {card.title}" disabled={!card.ready || restoring.includes(`series:${card.id}`)}
                onclick={(event) => restore(`series:${card.id}`, async () => (await client.unarchiveSeries!(card.id)).reviewIds, { scope: "series", index }, event.currentTarget)}>Restore all</button>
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
  .notice { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 0; padding: 6px 10px; border-radius: 7px; background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .cols { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 20px; align-items: start; }
  .main { display: grid; gap: 10px; min-width: 0; }
  .filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .search { display: flex; align-items: center; gap: 6px; padding: 0 8px; height: 30px; border: 1px solid var(--dp-border); border-radius: 7px; background: var(--dp-card); color: var(--dp-faint); flex: 1 1 220px; }
  .search:focus-within { outline: 2px solid var(--dp-accent); outline-offset: 1px; }
  .search input { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; font-size: var(--dp-text-sm); color: var(--dp-fg); }
  .seg { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px; border: 1px solid var(--dp-border); border-radius: 8px; background: var(--dp-sunken); }
  .seg button { height: 24px; padding: 0 9px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .seg button:hover { color: var(--dp-strong); }
  .seg button[aria-pressed="true"] { background: var(--dp-card); color: var(--dp-strong); box-shadow: 0 0 0 1px var(--dp-border); }
  .table { position: relative; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); overflow: hidden; }
  .tr { display: grid; grid-template-columns: minmax(0, 1fr) 120px 70px 110px 96px; gap: 10px; align-items: center; padding: 9px 12px; border-top: 1px solid var(--dp-border); }
  .tr.th { border-top: 0; background: var(--dp-sunken); color: var(--dp-muted); font-weight: 500; padding: 6px 12px; }
  .ttl { display: grid; gap: 2px; min-width: 0; }
  .done, .arch { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; }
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
    .tr { grid-template-columns: minmax(0, 1fr) 104px 66px 112px 92px; }
  }
  @container (max-width: 620px) {
    .tr.th {
      position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0);
      clip-path: inset(50%); white-space: nowrap; padding: 0; border: 0;
    }
    .tr:not(.th) {
      grid-template-columns: auto auto minmax(0, 1fr) auto;
      gap: 6px 10px;
      padding: 10px 12px;
    }
    .tr.th + .tr, .tr.th + .empty { border-top: 0; }
    .ttl { grid-column: 1 / 4; grid-row: 1; }
    .act { grid-column: 4; grid-row: 1; align-self: start; }
    .kind { grid-column: 1; grid-row: 2; }
    .done { grid-column: 2; grid-row: 2; }
    .arch { grid-column: 3 / 5; grid-row: 2; }
    .done::before, .arch::before { content: attr(data-label); color: var(--dp-faint); }
  }
  @container (max-width: 400px) {
    .done { grid-column: 2 / 5; }
    .arch { grid-column: 1 / 5; grid-row: 3; }
  }
</style>
