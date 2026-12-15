<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import type { ReviewItem } from "../lib/schema";
  import Blocks from "./blocks/Blocks.svelte";
  import A from "./blocks/A.svelte";
  import Icon from "./Icon.svelte";
  import { anchorId, render, reportIcon, runLabel, trail, when } from "../lib/report";
  let { review, item, onexport }: { review: Review; item: ReviewItem; onexport?: (scope: "report" | "bundle") => void } = $props();
  const ctx = render();

  const r = $derived(item.report!);
  const crumbs = $derived(trail(review, item.id));
  const back = $derived(review.cameFrom && review.cameFrom !== item.id && review.cameFrom !== crumbs.at(-2) ? review.item(review.cameFrom) : undefined);
  const reportIdx = $derived(review.reportItems.findIndex((i) => i.id === item.id));
  const nextReport = $derived(review.reportItems.slice(reportIdx + 1).find((i) => !review.readAt[i.id]) ?? review.reportItems.find((i) => !review.readAt[i.id] && i.id !== item.id));
  const nextOpen = $derived(review.next(item.id));
  const standalone = $derived(!review.request.bundle && review.items.length === 1);
  $effect(() => review.markRead(item.id));
</script>

<article class="detail" id={anchorId(item.id)}>
  <header>
    <div class="row xs muted">
      {#if review.request.bundle}
        <nav class="crumbs" aria-label="Breadcrumb">
          <A link={{ to: review.request.bundle.main }} from={item.id} cls="crumb">{review.request.bundle.title}</A>
          {#each crumbs as c, i}
            <Icon name="caret" size={10} />
            {#if i < crumbs.length - 1}<A link={{ to: c }} from={item.id} cls="crumb">{review.item(c).title}</A>{:else}<span class="here">{review.item(c).title}</span>{/if}
          {/each}
        </nav>
      {:else}
        <span class="eyebrow">{standalone ? "Standalone report" : "Report"}</span>
      {/if}
      {#if back}<A link={{ to: back.id }} from={item.id} cls="backlink"><Icon name="arrowRight" size={11} /> Back to {back.title}</A>{/if}
      <span class="grow"></span>
      {#if r.run}<span class="chip run-{r.run.status}" title={r.run.note ?? ""}><Icon name={r.run.status === "held" ? "pause" : r.run.status === "success" ? "check" : "warning"} size={11} /> {runLabel(r.run)}</span>{/if}
    </div>
    <h2><span class="ricon"><Icon name={reportIcon(r.icon)} size={17} /></span>{item.title}</h2>
    <div class="row xs muted wrap">
      <span>{r.source}</span>
      {#if r.run}
        <span class="faint">·</span><span>{r.run.status === "held" ? "Was due" : "Ran"} {when(r.run.at)}</span>
        {#if r.run.previous}<span class="faint">·</span><span>compared with {when(r.run.previous)}</span>{/if}
        {#if r.run.note}<span class="faint">·</span><span>{r.run.note}</span>{/if}
      {/if}
    </div>
  </header>

  <Blocks blocks={r.blocks} rid={item.id} />

  <footer>
    <div class="row">
      <span class="note xs"><Icon name="info" size={13} /> No decision needed{review.readAt[item.id] ? ". Marked read." : "."}</span>
      <span class="grow"></span>
      {#if onexport}<button class="btn sm ghost" onclick={() => onexport("report")}><Icon name="send" size={13} /> Export this report</button>{/if}
      {#if ctx.actions === "light"}
        <button class="btn sm" class:acked={!!review.ackAt[item.id]} disabled={review.submitted} onclick={() => review.acknowledge(item.id)} title="Optional. Tells the agent you've seen this report.">
          <Icon name="check" size={13} /> {review.ackAt[item.id] ? "Acknowledged" : "Acknowledge"}
        </button>
      {/if}
      {#if nextReport}<button class="btn sm" onclick={(e) => ctx.go?.({ to: nextReport.id }, e)}>Next report <Icon name="arrowRight" size={12} /></button>{/if}
      {#if nextOpen && !review.submitted}<button class="btn sm primary" onclick={(e) => ctx.go?.({ to: nextOpen }, e)}>Next decision <Icon name="arrowRight" size={12} /></button>{/if}
    </div>
  </footer>
</article>

<style>
  .detail { display: flex; flex-direction: column; gap: 14px; min-width: 0; padding-bottom: 4px; }
  header { display: grid; gap: 6px; }
  .crumbs { display: inline-flex; align-items: center; gap: 5px; flex-wrap: wrap; min-width: 0; }
  .crumbs :global(.crumb) { color: var(--dp-muted); }
  .crumbs :global(.crumb:hover) { color: var(--dp-accent); }
  .crumbs :global(svg) { transform: rotate(-90deg); color: var(--dp-faint); }
  .here { color: var(--dp-strong); }
  :global(.backlink) { display: inline-flex; align-items: center; gap: 4px; margin-left: 10px; padding: 1px 8px; border-radius: 999px; background: var(--dp-accent-soft); color: var(--dp-accent); }
  :global(.backlink svg) { transform: rotate(180deg); }
  h2 { display: flex; align-items: center; gap: 8px; font-size: 19px; line-height: 1.3; }
  .ricon { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 8px; background: var(--dp-info-soft); color: var(--dp-info-text); }
  .wrap { flex-wrap: wrap; }
  .chip.run-success { background: var(--dp-ok-soft); color: var(--dp-ok-text); }
  .chip.run-partial { background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .chip.run-held { background: var(--dp-later-soft); color: var(--dp-later); }
  .chip.run-failed { background: var(--dp-danger-soft); color: var(--dp-danger-text); }
  footer { position: sticky; bottom: 0; z-index: 2; padding: 10px 0; border-top: 1px solid var(--dp-border); background: var(--dp-bg); box-shadow: 0 -10px 16px -12px rgba(15, 20, 30, .12); }
  .note { display: inline-flex; align-items: center; gap: 6px; color: var(--dp-muted); }
  .btn.acked { background: var(--dp-ok-soft); border-color: hsl(151 40% 70%); color: var(--dp-ok-text); }
</style>
