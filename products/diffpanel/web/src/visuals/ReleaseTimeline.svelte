<script lang="ts">
  import type { ReviewDecision, ReviewRequest } from "diffpanel";
  import type { TimelineVisual } from "./graph";

  let { request, visual, decided, selected, onpick }: {
    request: ReviewRequest;
    visual: TimelineVisual;
    decided: ReadonlyMap<string, ReviewDecision>;
    selected: string | null;
    onpick: (id: string) => void;
  } = $props();

  // The request accepts forecast prose too. Only calendar dates have a position on the date axis.
  function day(forecast: string | null): number | null {
    if (forecast === null || !/^\d{4}-\d{2}-\d{2}$/.test(forecast)) return null;
    const stamp = Date.parse(forecast);
    return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === forecast ? stamp : null;
  }

  const rows = $derived.by(() => {
    const itemIds = new Map<string, Set<string>>();
    for (const { releaseId, items } of visual.entries) {
      const ids = itemIds.get(releaseId) ?? new Set<string>();
      for (const id of items) ids.add(id);
      itemIds.set(releaseId, ids);
    }
    const items = new Map(request.items.map((item) => [item.id, item]));
    return (request.releases ?? []).map((release) => ({
      release,
      at: day(release.forecast),
      items: [...(itemIds.get(release.id) ?? [])].flatMap((id) => {
        const item = items.get(id);
        return item ? [item] : [];
      }),
    }));
  });

  const scale = $derived.by(() => {
    const dates = rows.flatMap(({ at }) => at === null ? [] : [at]);
    return dates.length ? { first: Math.min(...dates), last: Math.max(...dates) } : null;
  });
  const shortDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
</script>

{#if rows.length}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (the timeline scrolls with the keyboard) -->
  <div class="timeline" role="region" aria-label="Release forecasts" tabindex="0">
    <div class="rows" class:dated={scale !== null}>
      {#if scale && scale.first !== scale.last}
        <div class="axis xs muted" aria-hidden="true">
          <span>{shortDate.format(scale.first)}</span>
          <span>{shortDate.format(scale.last)}</span>
        </div>
      {/if}
      {#each rows as { release, at, items } (release.id)}
        <section class="release" aria-label={release.title}>
          <div class="label">
            <h3 class="sm">{release.title}</h3>
            <span class="chip" class:ok={release.done}>{release.done ? "Done" : "Not done"}</span>
            {#if release.doneLine}<p class="xs muted">{release.doneLine}</p>{/if}
          </div>
          {#if scale}
            <div class="track" aria-hidden="true">
              {#if at !== null}
                {@const fraction = scale.first === scale.last ? 0.5 : (at - scale.first) / (scale.last - scale.first)}
                <span class="marker" class:done={release.done} style:left="{fraction * 100}%"></span>
              {/if}
            </div>
          {/if}
          <div class="forecast">
            {#if at !== null}
              <time datetime={release.forecast} class="sm">{release.forecast}</time>
            {:else}
              <span class="sm">{release.forecast ?? "No forecast yet"}</span>
            {/if}
            {#if release.forecastSource}<p class="xs muted">Source: {release.forecastSource}</p>{/if}
            {#if items.length}
              <div class="items">
                {#each items as item (item.id)}
                  {@const decision = decided.get(item.id)}
                  <button
                    type="button"
                    class="chip k-{decision?.kind ?? 'open'}"
                    aria-current={selected === item.id ? "true" : undefined}
                    onclick={() => onpick(item.id)}
                  >{decision ? `${item.title} · ${decision.label}` : item.title}</button>
                {/each}
              </div>
            {/if}
          </div>
        </section>
      {/each}
    </div>
  </div>
{:else}
  <p class="empty sm muted">No release forecasts.</p>
{/if}

<style>
  .timeline { overflow: auto; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); }
  .rows { display: grid; grid-template-columns: minmax(10rem, 2fr) minmax(13rem, 3fr); min-width: 23rem; }
  .rows.dated { grid-template-columns: minmax(10rem, 2fr) minmax(12rem, 3fr) minmax(13rem, 3fr); min-width: 35rem; }
  .release { grid-column: 1 / -1; display: grid; grid-template-columns: subgrid; border-top: 1px solid var(--dp-border); }
  .release:first-child { border-top: 0; }
  .label, .forecast { padding: 10px 12px; min-width: 0; overflow-wrap: anywhere; }
  .label h3 { display: inline; margin-inline-end: 4px; }
  .label p, .forecast p { margin-top: 4px; }
  .axis { grid-column: 2; display: flex; justify-content: space-between; gap: 8px; padding: 6px 14px; }
  .track {
    position: relative; margin: 0 14px;
    background: linear-gradient(var(--dp-border), var(--dp-border)) center / 100% 1px no-repeat;
  }
  .marker {
    position: absolute; top: 50%; width: 10px; height: 10px; border-radius: 2px;
    transform: translate(-50%, -50%) rotate(45deg); background: var(--dp-accent);
  }
  .marker.done { background: var(--dp-ok); }
  .items { display: flex; gap: 4px; flex-wrap: wrap; margin-top: 5px; }
  .items button {
    height: auto; max-width: 100%; padding-block: 1px; white-space: normal;
    border: 1px solid var(--k); background: var(--k-soft); color: var(--k-text); cursor: pointer;
  }
  .items button:hover, .items button[aria-current="true"] { border-color: var(--dp-accent); color: var(--dp-strong); }
  .empty { padding: 10px 12px; }
</style>
