<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import { attention, glance } from "../lib/report";
  import Icon from "./Icon.svelte";
  let { review, scope, onscope, onclose }: { review: Review; scope: "report" | "bundle"; onscope: (s: "report" | "bundle") => void; onclose: () => void } = $props();

  const bundle = $derived(review.request.bundle);
  const reportId = $derived(review.current.type === "report" ? review.current.id : (review.current.fromReport ?? review.reportItems[0]!.id));
  const key = $derived(scope === "bundle" ? "bundle" : reportId);
  const status = $derived(review.exports[key] ?? {});
  const base = $derived(review.request.reviewId);
  const stem = $derived(scope === "bundle" ? base : `${base}--${reportId}`);
  // The bundle's HTML in this mockup is a real export made by the same renderer (scripts/export-report.mjs).
  const realHtml = $derived(scope === "bundle" || !bundle ? `/exports/${base}.html` : null);
  const reports = $derived(scope === "bundle" ? review.reportItems : review.reportItems.filter((i) => i.id === reportId));
  const decisions = $derived(scope === "bundle" ? review.decisionItems : review.decisionItems.filter((d) => d.fromReport === reportId));
  let auto = $state(true);
  const STEPS = ["Export HTML and JSON", "Upload both to the Artifacts row (Files)", "Write the summary on the Notion page"];
  const now = () => new Date().toISOString();
  const t = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : "");

  function set(patch: Partial<(typeof review.exports)[string]>) {
    review.exports = { ...review.exports, [key]: { ...(review.exports[key] ?? {}), ...patch } };
  }
  function exportNow() {
    set({ exportedAt: now(), step: Math.max(status.step ?? 0, 1) });
  }
  function backupNow() {
    if (!status.exportedAt) exportNow();
    set({ backup: "running", step: 1 });
    setTimeout(() => set({ step: 2 }), 900);
    setTimeout(() => set({ step: 3, backup: "done", backedUpAt: now() }), 1900);
  }
  function downloadJson() {
    const body = JSON.stringify({ request: review.request, decisions: review.decisionsJson() }, null, 2);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([body], { type: "application/json" }));
    a.download = `${stem}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  const summary = $derived(
    reports.map((r) => {
      const g = glance(r.report!);
      const att = attention(r.report!).n;
      return `${r.title}: ${r.report!.run?.status === "held" ? "didn't run" : g ? `${g.value} ${g.label.toLowerCase()}` : "ran"}${att ? `, ${att} to look at` : ""}`;
    }),
  );
</script>

<div class="scrim" role="presentation" onclick={onclose}></div>
<div class="sheet" role="dialog" aria-modal="true" aria-label="Export and back up">
  <div class="row">
    <h2>Export and back up</h2>
    <span class="grow"></span>
    <button class="btn ghost sm" onclick={onclose} aria-label="Close"><Icon name="x" size={14} /></button>
  </div>

  {#if bundle}
    <div class="seg" role="radiogroup" aria-label="What to export">
      <button role="radio" aria-checked={scope === "bundle"} class:on={scope === "bundle"} onclick={() => onscope("bundle")}>Whole bundle <span class="faint">{review.reportItems.length} reports, {review.decisionItems.length} decisions</span></button>
      <button role="radio" aria-checked={scope === "report"} class:on={scope === "report"} onclick={() => onscope("report")}>This report <span class="faint">{review.item(reportId).title}</span></button>
    </div>
  {/if}

  <section class="card">
    <div class="eyebrow">Files</div>
    <div class="file">
      <span class="fi"><Icon name="code" size={15} /></span>
      <div class="grow">
        <div class="sm mono">{stem}.html</div>
        <div class="xs muted">Self-contained: the same report renderer, styles and fonts inlined. Opens in any browser without Diffpanel; {scope === "bundle" ? "links between the reports become in-page anchors, so they work offline" : "links to other reports of the bundle point to the bundle's export"}.</div>
      </div>
      {#if realHtml}<a class="btn sm" href={realHtml} target="_blank" rel="noopener">Open</a>{:else}<span class="xs faint">made on export</span>{/if}
    </div>
    <div class="file">
      <span class="fi"><Icon name="braces" size={15} /></span>
      <div class="grow">
        <div class="sm mono">{stem}.json</div>
        <div class="xs muted">The source: the request as published{scope === "report" ? " (this report and its decisions)" : ""}, plus decisions and report receipts so far.</div>
      </div>
      <button class="btn sm" onclick={downloadJson}>Download</button>
    </div>
    <p class="xs muted">{reports.length} report{reports.length > 1 ? "s" : ""}{decisions.length ? `, ${decisions.length} decision${decisions.length > 1 ? "s" : ""} (shown with their state at export)` : ""}.</p>
  </section>

  <section class="card">
    <div class="row"><div class="eyebrow">Backup to Notion</div><span class="grow"></span><span class="xs muted">tron · Agent Knowledge · Artifacts</span></div>
    <div class="dest sm">
      <Icon name="folder" size={15} />
      <span><b>{scope === "bundle" ? review.request.title : review.item(reportId).title}</b> <span class="muted">· Artifacts row, {review.request.createdAt.slice(0, 10)}</span></span>
    </div>
    <ol class="steps">
      {#each STEPS as label, i}
        {@const done = (status.step ?? 0) > i || (i === 0 && !!status.exportedAt)}
        {@const running = status.backup === "running" && (status.step ?? 0) === i}
        <li class:done class:running>
          <span class="mk">{#if done}<Icon name="check" size={10} />{:else if running}<span class="spin"></span>{:else}{i + 1}{/if}</span>
          <span class="sm">{label}</span>
          <span class="grow"></span>
          {#if i === 0 && status.exportedAt}<span class="xs muted">{t(status.exportedAt)}</span>{/if}
          {#if i === 2 && status.backedUpAt}<span class="xs muted">{t(status.backedUpAt)}</span>{/if}
        </li>
      {/each}
    </ol>
    <details class="xs">
      <summary class="muted">Summary written on the page</summary>
      <div class="sum">
        <p><b>{scope === "bundle" ? review.request.title : review.item(reportId).title}</b>{bundle?.period ? ` (${bundle.period})` : ""}. Exported from Diffpanel; files: {stem}.html, {stem}.json.</p>
        <ul>{#each summary as l}<li>{l}</li>{/each}</ul>
        {#if decisions.length}<p>Decisions: {review.summaryLine()}</p>{/if}
      </div>
    </details>
    <label class="auto sm"><input type="checkbox" bind:checked={auto} /> Back up when the review is submitted</label>
    <p class="xs muted">The agent that sent this review does the upload over MCP (it gets an <code>export_ready</code> event with both files) and reports each step back. Diffpanel itself never writes to Notion.</p>
  </section>

  <div class="row end">
    <span class="xs faint grow">Mockup: nothing is uploaded.</span>
    <button class="btn" onclick={exportNow}><Icon name="send" size={14} /> Export</button>
    <button class="btn primary" disabled={status.backup === "running"} onclick={backupNow}><Icon name="refresh" size={14} /> {status.backup === "done" ? "Back up again" : "Back up to Notion"}</button>
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; background: rgb(15 20 30 / .28); z-index: 40; }
  .sheet { position: fixed; z-index: 41; top: 7vh; left: 50%; transform: translateX(-50%); width: min(620px, 94vw); max-height: 86vh; overflow: auto; display: grid; gap: 12px; padding: 18px 20px; border-radius: 12px; background: var(--dp-card); box-shadow: var(--dp-shadow); }
  h2 { font-size: 17px; }
  .seg { display: flex; gap: 2px; padding: 2px; border-radius: 8px; background: var(--dp-sunken); }
  .seg button { flex: 1; display: grid; gap: 1px; padding: 6px 10px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-sm); text-align: left; cursor: pointer; }
  .seg button span { font-size: var(--dp-text-xs); }
  .seg button.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .card { display: grid; gap: 9px; padding: 12px 14px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-surface); }
  .file { display: flex; gap: 10px; align-items: center; }
  .fi { display: grid; place-items: center; width: 30px; height: 30px; border-radius: 8px; background: var(--dp-card); border: 1px solid var(--dp-border); color: var(--dp-muted); flex: none; }
  .mono { font-family: var(--dp-mono); color: var(--dp-strong); }
  .dest { display: flex; gap: 8px; align-items: center; }
  .dest b { font-weight: 500; }
  .steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .steps li { display: flex; align-items: center; gap: 8px; color: var(--dp-muted); }
  .steps li.done, .steps li.running { color: var(--dp-strong); }
  .mk { display: grid; place-items: center; width: 18px; height: 18px; border-radius: 50%; border: 1px solid var(--dp-border-strong); font-size: 10px; background: var(--dp-card); }
  .done .mk { background: var(--dp-ok); border-color: var(--dp-ok); color: #fff; }
  .spin { width: 10px; height: 10px; border-radius: 50%; border: 2px solid var(--dp-accent-soft); border-top-color: var(--dp-accent); animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .sum { margin-top: 6px; padding: 8px 10px; border-radius: 7px; background: var(--dp-card); border: 1px solid var(--dp-border); color: var(--dp-fg); }
  .sum ul { margin: 4px 0; padding-left: 16px; }
  .sum b { font-weight: 500; }
  .auto { display: flex; gap: 7px; align-items: center; }
  .end { justify-content: flex-end; }
</style>
