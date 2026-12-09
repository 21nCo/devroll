<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import type { ReviewItem } from "../lib/schema";
  let { review, onpick }: { review: Review; onpick?: (id: string) => void } = $props();

  const releases = $derived(review.request.releases ?? []);
  const start = Date.parse("2026-12-07");
  const end = Date.parse("2027-02-08");
  const today = Date.parse("2026-12-09");
  const AXIS_W = 640;
  const xOf = (t: number) => ((t - start) / (end - start)) * AXIS_W;
  const weeks = Array.from({ length: 8 }, (_, i) => start + (i + 1) * 7 * 86400000);
  const fmt = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const kindOf = (id: string) => review.decisions[id]?.kind ?? "open";
  const itemsIn = (rid: string) => review.items.filter((i) => i.move?.release === rid);
  const label = (it: ReviewItem) =>
    it.kind === "project" ? it.move!.to.replace(/ t1$/, "") : it.kind === "move" ? it.title.replace(/^Move /, "").replace(/ into .*/, "") : it.kind === "close" ? "Close TIDY-417" : it.title.split(":")[0]!;
  const scheduled = $derived(releases.filter((r) => r.forecast));
  const unscheduled = $derived(releases.filter((r) => !r.forecast));
</script>

<div class="tl">
  <div class="axis-wrap">
    <div class="labels"></div>
    <div class="axis" style="width:{AXIS_W}px">
      {#each weeks as w}<span class="tick xs" style="left:{xOf(w)}px">{fmt(w)}</span>{/each}
      <span class="today xs" style="left:{xOf(today)}px">Today</span>
    </div>
    <div class="unsched-h xs muted">No forecast yet</div>
  </div>
  {#each scheduled as r (r.id)}
    {@const its = itemsIn(r.id)}
    {@const acc = its.filter((i) => kindOf(i.id) === "accept").reduce((s, i) => s + i.move!.issues, 0)}
    {@const tot = its.reduce((s, i) => s + i.move!.issues, 0)}
    {@const fx = xOf(Date.parse(r.forecast!))}
    <div class="lane">
      <div class="labels"><strong class="sm">{r.title}</strong><span class="xs muted">{fmt(Date.parse(r.forecast!))} · {acc}/{tot} issues accepted</span></div>
      <div class="track" style="width:{AXIS_W}px">
        <span class="todayline" style="left:{xOf(today)}px"></span>
        <span class="span" style="left:{xOf(today)}px; width:{xOf(Date.parse(r.forecast!)) - xOf(today)}px"></span>
        <span class="diamond" style="left:{xOf(Date.parse(r.forecast!))}px" title="Forecast: {r.forecastSource}"></span>
        <div class="chips" class:before={fx > AXIS_W - 270} style={fx > AXIS_W - 270 ? `right:${AXIS_W - fx + 14}px` : `left:${fx + 14}px`}>
          {#each its as it (it.id)}
            <button class="chip k-{kindOf(it.id)}" class:sel={review.selected === it.id} onclick={() => onpick?.(it.id)} title={it.title}>{label(it)}</button>
          {/each}
        </div>
      </div>
      <div class="unsched"></div>
    </div>
  {/each}
  {#each unscheduled as r (r.id)}
    {@const its = itemsIn(r.id)}
    {#if its.length}
      {@const acc = its.filter((i) => kindOf(i.id) === "accept").reduce((s, i) => s + i.move!.issues, 0)}
      {@const tot = its.reduce((s, i) => s + i.move!.issues, 0)}
      <div class="lane">
        <div class="labels"><strong class="sm">{r.title}</strong><span class="xs muted">{acc}/{tot} issues accepted</span></div>
        <div class="track dim" style="width:{AXIS_W}px"><span class="todayline" style="left:{xOf(today)}px"></span></div>
        <div class="unsched">
          {#each its as it (it.id)}
            <button class="chip k-{kindOf(it.id)}" class:sel={review.selected === it.id} onclick={() => onpick?.(it.id)} title={it.title}>{label(it)}</button>
          {/each}
        </div>
      </div>
    {/if}
  {/each}
  <p class="foot xs muted">Forecasts are the Dec 7 roadmap's: Superfunctions upstream (Dec 21), Iterbar v0 (Jan 5), Nucleum files (Jan 25). The release lanes are a draft until Orca 0's fourth version.</p>
</div>

<style>
  .tl { border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); overflow: auto; padding-bottom: 6px; }
  .axis-wrap, .lane { display: grid; grid-template-columns: 170px auto minmax(260px, 1fr); align-items: stretch; }
  .axis-wrap { position: sticky; top: 0; background: var(--dp-surface); border-bottom: 1px solid var(--dp-border); z-index: 1; }
  .axis { position: relative; height: 28px; }
  .tick { position: absolute; top: 7px; transform: translateX(-50%); color: var(--dp-muted); white-space: nowrap; }
  .today { position: absolute; top: 7px; transform: translateX(-50%); color: var(--dp-accent); font-weight: 600; background: var(--dp-surface); padding: 0 3px; }
  .unsched-h { padding: 7px 12px; border-left: 1px solid var(--dp-border); }
  .lane { border-bottom: 1px solid var(--dp-border); min-height: 56px; }
  .labels { display: grid; align-content: center; gap: 1px; padding: 8px 12px; border-right: 1px solid var(--dp-border); }
  .track { position: relative; min-height: 56px; background-image: repeating-linear-gradient(90deg, transparent 0 calc(640px / 9 - 1px), var(--dp-border) calc(640px / 9 - 1px) calc(640px / 9)); }
  .track.dim { opacity: .5; }
  .todayline { position: absolute; top: 0; bottom: 0; width: 1.5px; background: var(--dp-accent); opacity: .6; }
  .span { position: absolute; top: 26px; height: 4px; border-radius: 2px; background: var(--dp-accent-soft); }
  .diamond { position: absolute; top: 21px; width: 13px; height: 13px; margin-left: -6px; transform: rotate(45deg); background: var(--dp-accent); border-radius: 2px; }
  .chips { position: absolute; top: 6px; display: flex; flex-wrap: wrap; gap: 4px; max-width: 260px; }
  .chips.before { justify-content: flex-end; }
  .unsched { display: flex; flex-wrap: wrap; gap: 4px; align-content: center; padding: 6px 12px; border-left: 1px solid var(--dp-border); }
  .chip { border: 1px solid var(--k); background: var(--k-soft); color: var(--k-text); cursor: pointer; }
  .chip.k-open { border-style: dashed; color: var(--dp-fg); }
  .chip.sel { box-shadow: 0 0 0 2px var(--dp-accent); }
  .foot { padding: 8px 12px 2px; }
</style>
