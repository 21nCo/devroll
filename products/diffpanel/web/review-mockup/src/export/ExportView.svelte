<script lang="ts">
  // A whole review as one static page: the same block renderer as the app, with links as in-page anchors.
  import type { Review } from "../lib/review.svelte";
  import { anchorId, reportIcon, runLabel, setRender, trail, when } from "../lib/report";
  import Blocks from "../components/blocks/Blocks.svelte";
  import A from "../components/blocks/A.svelte";
  import Evidence from "../components/Evidence.svelte";
  import Icon from "../components/Icon.svelte";
  let { review, exportedAt, files }: { review: Review; exportedAt: string; files: { html: string; json: string } } = $props();

  // svelte-ignore state_referenced_locally
  setRender({ mode: "export", review, href: (l) => (l.url && !l.to ? l.url : `#${anchorId(l.to!, l.at)}`), actions: "read-only" });
  const req = $derived(review.request);
  const reports = $derived(review.reportItems);
  const decisions = $derived(review.decisionItems);
  const depth = (id: string) => trail(review, id).length - 1;
</script>

<div class="export">
  <aside class="toc">
    <div class="brand xs"><Icon name="report" size={13} /> Diffpanel export</div>
    <nav>
      <div class="eyebrow">Reports</div>
      {#each reports as r}
        <a href="#{anchorId(r.id)}" class="sm" style="padding-left:{8 + depth(r.id) * 14}px">{r.title}</a>
      {/each}
      {#if decisions.length}
        <div class="eyebrow">Decisions</div>
        {#each decisions as d}
          {@const dd = review.decisions[d.id]}
          <a href="#{anchorId(d.id)}" class="sm"><span class="k-{dd?.kind ?? 'open'} dot"></span>{d.title}</a>
        {/each}
      {/if}
    </nav>
    <p class="xs muted foot">Exported {when(exportedAt)} (India time). Source: <code>{files.json}</code>. Opens without Diffpanel; links between reports stay inside this file.</p>
  </aside>

  <main>
    <header class="top">
      <div class="xs muted">{req.bundle ? "Bundle" : "Report"} · from {req.requestedBy.agent} · {req.bundle?.period ?? ""}</div>
      <h1>{req.title}</h1>
      <p class="sm">{req.ask}</p>
      {#if decisions.length}<p class="xs muted">Decisions at export: {review.summaryLine()}</p>{/if}
    </header>

    {#each reports as item (item.id)}
      {@const r = item.report!}
      {@const crumbs = trail(review, item.id)}
      <section class="report" id={anchorId(item.id)}>
        {#if req.bundle}
          <nav class="crumbs xs" aria-label="Breadcrumb">
            <a href="#{anchorId(req.bundle.main)}">{req.bundle.title}</a>
            {#each crumbs as c, i}<span class="sep">›</span>{#if i < crumbs.length - 1}<a href="#{anchorId(c)}">{review.item(c).title}</a>{:else}<span>{review.item(c).title}</span>{/if}{/each}
          </nav>
        {/if}
        <h2><span class="ricon"><Icon name={reportIcon(r.icon)} size={16} /></span>{item.title}{#if r.run}<span class="chip run-{r.run.status}">{runLabel(r.run)}</span>{/if}</h2>
        <div class="xs muted meta">{[r.source, r.run ? `${r.run.status === "held" ? "was due" : "ran"} ${when(r.run.at)}` : "", r.run?.previous ? `compared with ${when(r.run.previous)}` : "", r.run?.note ?? ""].filter(Boolean).join(" · ")}</div>
        <Blocks blocks={r.blocks} rid={item.id} />
      </section>
    {/each}

    {#if decisions.length}
      <section class="report">
        <h2>Decisions</h2>
        {#each decisions as d (d.id)}
          {@const dd = review.decisions[d.id]}
          {@const rec = d.actions.find((a) => a.id === d.recommended)}
          <article class="decision k-{dd?.kind ?? 'open'}" id={anchorId(d.id)}>
            <div class="xs muted">{#if d.fromReport}From <A link={{ to: d.fromReport }}>{review.item(d.fromReport).title}</A>{/if}</div>
            <h3>{d.title}</h3>
            <p class="sm">{d.summary}</p>
            <p class="sm">{#if dd}<b>Decided: {dd.label}.</b> {dd.outcome}{:else}<b>Open.</b> Recommended: {rec?.label}. {d.recommendationReason ?? ""}{/if}</p>
            <ul class="xs muted">{#each d.actions as a}<li><b>{a.label}</b>: {a.outcome}</li>{/each}</ul>
            {#if d.evidence.length}<Evidence evidence={d.evidence} />{/if}
          </article>
        {/each}
      </section>
    {/if}
  </main>
</div>

<style>
  .export { display: grid; grid-template-columns: 250px minmax(0, 1fr); min-height: 100vh; }
  .toc { position: sticky; top: 0; height: 100vh; overflow: auto; padding: 16px 12px; border-right: 1px solid var(--dp-border); background: var(--dp-surface); display: flex; flex-direction: column; gap: 12px; }
  .brand { display: flex; gap: 6px; align-items: center; color: var(--dp-strong); font-weight: 500; }
  nav { display: grid; gap: 2px; }
  nav .eyebrow { margin: 10px 0 4px 8px; }
  nav a { display: flex; gap: 6px; align-items: center; padding: 4px 8px; border-radius: 6px; color: var(--dp-fg); }
  nav a:hover { background: var(--dp-hover); text-decoration: none; }
  .dot { width: 8px; height: 8px; border-radius: 50%; border: 1.5px solid var(--k); flex: none; }
  .foot { margin-top: auto; }
  main { padding: 22px 32px 60px; display: grid; gap: 28px; align-content: start; max-width: 1100px; }
  .top { display: grid; gap: 6px; }
  h1 { font-size: 22px; }
  .report { display: grid; gap: 12px; padding-top: 18px; border-top: 1px solid var(--dp-border); scroll-margin-top: 12px; }
  .crumbs { display: flex; gap: 6px; align-items: center; color: var(--dp-muted); }
  .crumbs .sep { color: var(--dp-faint); }
  h2 { display: flex; align-items: center; gap: 8px; font-size: 19px; }
  .ricon { display: grid; place-items: center; width: 26px; height: 26px; border-radius: 8px; background: var(--dp-info-soft); color: var(--dp-info-text); }
  .chip.run-success { background: var(--dp-ok-soft); color: var(--dp-ok-text); }
  .chip.run-partial { background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .chip.run-held { background: var(--dp-later-soft); color: var(--dp-later); }
  .decision { display: grid; gap: 6px; padding: 12px 14px; border: 1px solid var(--dp-border); border-left: 3px solid var(--k); border-radius: 10px; background: var(--dp-card); scroll-margin-top: 12px; }
  h3 { font-size: 15px; font-weight: 500; }
  .decision b { font-weight: 500; }
  ul { margin: 0; padding-left: 16px; }
</style>
