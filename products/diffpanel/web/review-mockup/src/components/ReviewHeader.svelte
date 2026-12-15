<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import Icon from "./Icon.svelte";
  let { review, onjson, onexport }: { review: Review; onjson: () => void; onexport?: () => void } = $props();
  const backup = $derived(review.exports[review.request.bundle ? "bundle" : review.items[0]!.id]);

  const total = $derived(review.decisionItems.length);
  const reports = $derived(review.reportItems.length);
  const segs = $derived.by(() => {
    const by: Record<string, number> = { accept: 0, custom: 0, later: 0, reject: 0 };
    for (const d of Object.values(review.decisions)) by[d.kind] = (by[d.kind] ?? 0) + 1;
    return by;
  });
  const restPlan = $derived.by(() => {
    const m = new Map<string, { label: string; kind: string; ids: string[] }>();
    for (const id of review.restIds) {
      const it = review.item(id);
      const a = it.actions.find((x) => x.id === it.recommended)!;
      const e = m.get(a.label) ?? { label: a.label, kind: a.kind, ids: [] };
      e.ids.push(id);
      m.set(a.label, e);
    }
    return [...m.values()];
  });
  const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  let askOpen = $state(false);
  let titleEl: HTMLElement | undefined = $state();
  let stuck = $state(false);
  // The bar shows the title once the intro has scrolled away under it.
  $effect(() => {
    if (!titleEl) return;
    const io = new IntersectionObserver(([e]) => (stuck = !e!.isIntersecting), { rootMargin: "-56px 0px 0px 0px" });
    io.observe(titleEl);
    return () => io.disconnect();
  });
</script>

<header class="rh">
  <div class="top">
    <div class="title">
      <div class="row xs muted">
        <span class="chip" title="requestedBy.agent: any agent, in any harness or editor"><Icon name="robot" size={12} /> From {review.request.requestedBy.agent}</span>
        {#if review.request.origin}
          <a class="xs origin" href={review.request.origin.url ?? `#origin-${review.request.reviewId}`} title="Where the ask lives: {review.request.origin.title ?? review.request.origin.label}"><Icon name="link" size={11} /> {review.request.origin.label}</a>
        {/if}
        <span class="faint">·</span>
        <span>revision {review.request.revision}</span>
        <span class="faint">·</span>
        <span>{new Date(review.request.createdAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
      </div>
      <h1 bind:this={titleEl}>{review.request.title}</h1>
    </div>
  </div>

  <p class="ask sm" class:clamp={!askOpen}>{review.request.ask}</p>
  {#if review.request.context?.length}
    <details class="ctx xs" bind:open={askOpen}>
      <summary class="muted">Scope and sources</summary>
      <dl>{#each review.request.context as c}<dt>{c.label}</dt><dd>{c.text}</dd>{/each}</dl>
    </details>
  {/if}
</header>

<div class="bar" class:stuck>
  <div class="stucktitle trunc sm" aria-hidden={!stuck}>{review.request.title}</div>
  {#if total === 0}
    <div class="progress solo">
      <div class="row xs">
        <strong>Report</strong><span class="muted">· nothing to decide · {review.readCount ? "read" : "not opened yet"}</span>
        {#if review.ackAt[review.items[0]!.id]}<span class="muted">· acknowledged</span>{/if}
      </div>
    </div>
  {:else}
  <div class="progress">
    <div class="meter" role="progressbar" aria-valuemin="0" aria-valuemax={total} aria-valuenow={review.decidedCount} aria-label="Items decided">
      {#each ["accept", "custom", "later", "reject"] as k}
        {#if segs[k]}<span class="seg k-{k}" style="width:{(segs[k]! / total) * 100}%"></span>{/if}
      {/each}
    </div>
    <div class="row xs">
      <strong>{review.decidedCount} of {total} decided</strong>
      {#each Object.entries(review.counts()) as [label, n]}<span class="muted">· {n} {label.toLowerCase()}</span>{/each}
      {#if reports}<span class="reports" title="Reports need no decision and never count as open"><Icon name="report" size={12} /> {review.readCount} of {reports} reports read</span>{/if}
      {#if review.staleIds.length}<span class="chip warn"><Icon name="warning" size={11} /> {review.staleIds.length} stale</span>{/if}
      <span class="grow"></span>
      {#if review.submitted}
        <span class="chip ok"><Icon name="check" size={11} /> Submitted {fmtTime(review.submittedAt!)}</span>
      {:else if review.decidedCount}
        <span class="live xs"><span class="dot"></span>The agent gets each decision as you make it</span>
      {:else}
        <span class="xs faint">Nothing decided yet</span>
      {/if}
    </div>
  </div>
  {/if}
  <div class="actions">
      <button class="btn ghost sm" onclick={onjson} title="Request and decision JSON"><Icon name="braces" size={14} /> JSON</button>
      {#if onexport}
        <button class="btn ghost sm" onclick={onexport} title="Export to a self-contained HTML file and back it up to Notion">
          <Icon name="send" size={13} /> Export{#if backup?.backup === "done"}<span class="bk ok" title="Backed up to Notion"><Icon name="check" size={10} /></span>{:else if backup?.backup === "running"}<span class="bk run"></span>{/if}
        </button>
      {/if}
      {#if total === 0}
        <!-- A standalone report has nothing to submit. -->
      {:else if review.submitted}
        <button class="btn sm" onclick={() => review.reopen()}><Icon name="refresh" size={13} /> Reopen</button>
      {:else}
        <div class="pop">
          <button class="btn" disabled={!review.restIds.length} onclick={() => { review.confirmRest = !review.confirmRest; review.confirmSubmit = false; }} aria-expanded={review.confirmRest}>
            <Icon name="checks" size={15} /> Accept the rest as recommended{#if review.restIds.length} <span class="n">{review.restIds.length}</span>{/if}
          </button>
          {#if review.confirmRest}
            <div class="popover" role="dialog" aria-label="Accept the rest as recommended">
              <strong class="sm">Decide {review.restIds.length} open item{review.restIds.length > 1 ? "s" : ""} as recommended</strong>
              <ul>
                {#each restPlan as p}
                  <li class="k-{p.kind}"><span class="sw"></span><b>{p.ids.length}</b> × {p.label}
                    {#if p.kind === "custom"}<span class="xs muted"> · the agent's note becomes the comment</span>{/if}
                  </li>
                {/each}
              </ul>
              {#if review.staleIds.filter((id) => !review.decisions[id]).length}
                <p class="xs warn"><Icon name="warning" size={12} /> Leaves {review.staleIds.filter((id) => !review.decisions[id]).length} stale item for you to decide.</p>
              {/if}
              <p class="xs muted">Items you already decided keep your decision. You can change any of these before you submit.</p>
              <div class="row end">
                <button class="btn sm ghost" onclick={() => (review.confirmRest = false)}>Cancel</button>
                <button class="btn sm primary" onclick={() => review.acceptRest()}>Accept {review.restIds.length}</button>
              </div>
            </div>
          {/if}
        </div>
        <button class="btn primary" disabled={!review.decidedCount} onclick={() => { review.confirmSubmit = true; review.confirmRest = false; }}>
          <Icon name="send" size={15} /> Submit{review.openIds.length && review.decidedCount ? ` ${review.decidedCount}` : ""}
        </button>
      {/if}
    </div>
</div>

<style>
  .rh { display: grid; gap: 10px; padding: 16px 20px 10px; background: var(--dp-bg); }
  .bar { position: sticky; top: 0; z-index: 15; display: flex; align-items: center; gap: 16px; height: var(--bar-h, 56px); padding: 0 20px; border-bottom: 1px solid var(--dp-border); background: color-mix(in srgb, var(--dp-bg) 92%, transparent); backdrop-filter: blur(8px); }
  .bar.stuck { box-shadow: 0 6px 14px -12px rgb(15 20 30 / .35); }
  .stucktitle { flex: 0 1 0; max-width: 0; opacity: 0; color: var(--dp-strong); font-weight: 500; transition: max-width .2s, opacity .2s, flex-basis .2s; }
  .stuck .stucktitle { flex-basis: 320px; max-width: 320px; opacity: 1; }
  .top { display: flex; gap: 16px; align-items: flex-start; }
  .title { flex: 1; min-width: 0; display: grid; gap: 4px; }
  h1 { font-size: 21px; line-height: 1.25; }
  .actions { display: flex; gap: 8px; align-items: center; flex: none; }
  .n { display: inline-grid; place-items: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: var(--dp-accent-soft); color: var(--dp-accent); font-size: 11px; }
  .pop { position: relative; }
  .popover { position: absolute; right: 0; top: 38px; z-index: 20; width: 340px; display: grid; gap: 8px; padding: 14px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); box-shadow: var(--dp-shadow); }
  .popover strong { font-weight: 500; color: var(--dp-strong); }
  .popover ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 5px; font-size: var(--dp-text-sm); }
  .popover li { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .sw { width: 10px; height: 10px; border-radius: 3px; background: var(--k); }
  .warn { color: var(--dp-warn-text); display: flex; gap: 5px; align-items: center; }
  .end { justify-content: flex-end; }
  .ask { max-width: 980px; color: var(--dp-fg); }
  .ask.clamp { display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .ctx summary { cursor: pointer; }
  dl { display: grid; grid-template-columns: 110px 1fr; gap: 4px 12px; margin: 6px 0 0; max-width: 980px; }
  dt { color: var(--dp-muted); }
  dd { margin: 0; }
  .progress { flex: 1; min-width: 0; display: grid; gap: 6px; }
  .progress .row { flex-wrap: nowrap; overflow: hidden; white-space: nowrap; }
  .progress .row > * { flex: none; }
  .progress .row > .muted { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .meter { display: flex; height: 6px; border-radius: 3px; background: var(--dp-sunken); overflow: hidden; }
  .seg { background: var(--k); transition: width .35s; }
  .bk { display: inline-grid; place-items: center; width: 14px; height: 14px; margin-left: 2px; border-radius: 50%; }
  .bk.ok { background: var(--dp-ok); color: #fff; }
  .bk.run { border: 2px solid var(--dp-accent-soft); border-top-color: var(--dp-accent); animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .reports { display: inline-flex; align-items: center; gap: 4px; margin-left: 6px; padding-left: 10px; border-left: 1px solid var(--dp-border); color: var(--dp-muted); }
  .origin { display: inline-flex; align-items: center; gap: 3px; }
  .live { display: inline-flex; align-items: center; gap: 6px; color: var(--dp-ok-text); }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dp-ok); box-shadow: 0 0 0 3px var(--dp-ok-soft); }
</style>
