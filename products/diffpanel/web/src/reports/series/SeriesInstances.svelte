<script lang="ts">
  import { reviewPath } from "../../lib/route";
  import type { SeriesClient, SeriesInstance, SeriesList } from "../../lib/api";
  import { earlierInstances, formatInstanceDate, SERIES_PREVIEW } from "./model";

  let { series, date, revision, load, onopen }: {
    series: { id: string; title: string };
    /** This instance's date, YYYY-MM-DD. */
    date?: string;
    /** The review revision on screen; a new one can move the instance, so the list loads again. */
    revision: number;
    /** Absent when this page cannot read the series: the title and date show, with no list. */
    load?: SeriesClient["getSeries"];
    onopen?: (instance: SeriesInstance) => void;
  } = $props();

  type Listing = { status: "none" } | { status: "loading" } | { status: "error"; message: string } | { status: "ready"; list: SeriesList };
  let listing = $state<Listing>({ status: "none" });
  let attempt = $state(0);
  let showAll = $state(false);

  // A reload gives the report a new `series` object; only a different series ID, or a new revision, loads again.
  const seriesId = $derived(series.id);
  const dated = $derived(date !== undefined);

  $effect(() => {
    void revision;
    void attempt;
    const id = seriesId;
    let current = true;
    // A report with no date has no earlier instances to list.
    if (!load || !dated) {
      listing = { status: "none" };
      return;
    }
    listing = { status: "loading" };
    load(id).then(
      (list) => { if (current) listing = { status: "ready", list }; },
      (failure: unknown) => { if (current) listing = { status: "error", message: failure instanceof Error ? failure.message : String(failure) }; },
    );
    return () => { current = false; };
  });

  /** Opens the instance in place; a modified click or a page with no handler keeps the link's own navigation. */
  function follow(event: MouseEvent, instance: SeriesInstance) {
    if (!onopen || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onopen(instance);
  }

  const earlier = $derived(listing.status === "ready" ? earlierInstances(listing.list, date) : []);
  const shown = $derived(showAll ? earlier : earlier.slice(0, SERIES_PREVIEW));
</script>

<section class="series" aria-label="Report series" data-testid="series">
  <div class="row xs">
    <span class="eyebrow">Series</span>
    <strong data-testid="series-title">{series.title}</strong>
    {#if date}<span class="faint">·</span><time datetime={date}>{formatInstanceDate(date)}</time>{/if}
  </div>
  {#if listing.status === "none"}
    <!-- Nothing to list. -->
  {:else if listing.status === "loading"}
    <p class="xs muted" role="status">Loading earlier reports…</p>
  {:else if listing.status === "error"}
    <p class="xs" role="alert">
      Could not load earlier reports: {listing.message}
      <button type="button" class="btn sm" onclick={() => attempt++}>Retry</button>
    </p>
  {:else if earlier.length === 0}
    <p class="xs muted" data-testid="series-empty">No earlier reports in this series yet.</p>
  {:else}
    <ul role="list" aria-label="Earlier reports">
      {#each shown as instance (instance.date)}
        <li>
          <time class="xs muted" datetime={instance.date}>{formatInstanceDate(instance.date)}</time>
          <a href={reviewPath(instance.reviewId, { itemId: instance.itemId })} aria-label="{instance.title}, {formatInstanceDate(instance.date)}" onclick={(event) => follow(event, instance)}>{instance.title}</a>
        </li>
      {/each}
    </ul>
    {#if earlier.length > shown.length}
      <button type="button" class="btn sm ghost" onclick={() => (showAll = true)}>Show all {earlier.length} earlier reports</button>
    {/if}
  {/if}
</section>

<style>
  .series { display: grid; gap: 6px; padding: 10px 12px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); }
  .series .row { flex-wrap: wrap; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  li { display: flex; gap: 10px; align-items: baseline; min-width: 0; }
  li time { flex: none; min-width: 84px; }
  li a { overflow-wrap: anywhere; }
</style>
