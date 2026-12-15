<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import type { ReviewItem } from "../lib/schema";
  import ReportBlocks from "./ReportBlocks.svelte";
  import Icon from "./Icon.svelte";
  import { reportIcon, runLabel, when } from "../lib/report";
  let { review, item, actions = "light", onpick }: { review: Review; item: ReviewItem; actions?: "light" | "read-only"; onpick?: (id: string) => void } = $props();

  const r = $derived(item.report!);
  const raised = $derived(review.decisionsFrom(item.id));
  const reportIdx = $derived(review.reportItems.findIndex((i) => i.id === item.id));
  const nextReport = $derived(review.reportItems.slice(reportIdx + 1).find((i) => !review.readAt[i.id]) ?? review.reportItems.find((i) => !review.readAt[i.id] && i.id !== item.id));
  const nextOpen = $derived(review.next(item.id));
  const arrow = { up: "arrowUp", down: "arrowDown", flat: "arrowRight", new: "sparkle" } as const;
  const goodness = (g?: boolean) => (g === true ? "good" : g === false ? "bad" : "neutral");
  $effect(() => review.markRead(item.id));
  const go = (id: string) => (onpick ? onpick(id) : (review.selected = id));
</script>

<article class="detail">
  <header>
    <div class="row xs muted">
      <span class="eyebrow">Report</span>
      <span class="faint">·</span>
      <span>{reportIdx + 1} of {review.reportItems.length}</span>
      <span class="grow"></span>
      <span class="chip run-{r.run.status}" title={r.run.note ?? ""}><Icon name={r.run.status === "held" ? "pause" : r.run.status === "success" ? "check" : "warning"} size={11} /> {runLabel(r.run)}</span>
    </div>
    <h2><span class="ricon"><Icon name={reportIcon(r.icon)} size={17} /></span>{item.title}</h2>
    <div class="row xs muted wrap">
      <span>{r.routine}</span>
      <span class="faint">·</span>
      <span>{r.run.status === "held" ? "Was due" : "Ran"} {when(r.run.at)}</span>
      {#if r.run.previous}<span class="faint">·</span><span>compared with {when(r.run.previous)}</span>{/if}
      {#if r.run.note}<span class="faint">·</span><span>{r.run.note}</span>{/if}
    </div>
  </header>

  <p class="summary">{item.summary}</p>

  <div class="tiles">
    {#each r.metrics as m}
      <div class="tile t-{m.tone ?? ''}">
        <span class="xs muted ml">{m.label}</span>
        <span class="mv">{m.value}</span>
        {#if m.delta}
          <span class="delta xs {goodness(m.delta.good)}"><Icon name={arrow[m.delta.dir]} size={11} /> {m.delta.text}</span>
        {:else if m.note}
          <span class="xs faint">{m.note}</span>
        {/if}
      </div>
    {/each}
  </div>

  <div class="two">
    {#if r.changes.length}
      <section class="panel">
        <div class="eyebrow">Since last week</div>
        <ul class="changes">
          {#each r.changes as c}
            <li class="sm"><span class="ci {goodness(c.good)}"><Icon name={arrow[c.dir]} size={12} /></span><span>{c.text}</span></li>
          {/each}
        </ul>
      </section>
    {/if}
    <section class="panel attn" class:none={!r.attention.length}>
      <div class="eyebrow">Needs attention <span class="faint">{r.attention.length || ""}</span></div>
      {#if r.attention.length}
        <ul class="lines">
          {#each r.attention as a (a.id)}
            {@const asked = !!review.asked[`${item.id}/${a.id}`]}
            <li class="sm tone-{a.tone}">
              <span class="bar"></span>
              <span class="txt">{a.text}</span>
              {#if actions === "light"}
                <button class="mini" class:on={asked} disabled={review.submitted} onclick={() => review.askDecision(item.id, a.id, a.text)} title={asked ? "Asked: the agent adds this as a decision item in the next revision. Click to undo." : "Ask the agent to send this back as a decision"}>
                  {#if asked}<Icon name="check" size={11} /> Decision asked{:else}<Icon name="question" size={12} /> Ask for a decision{/if}
                </button>
              {/if}
            </li>
          {/each}
        </ul>
      {:else}
        <p class="sm muted">Nothing this week.</p>
      {/if}
      {#if raised.length}
        <div class="raised">
          <span class="xs muted">Decisions from this report</span>
          {#each raised as d}
            {@const dd = review.decisions[d.id]}
            <button class="raisedbtn k-{dd?.kind ?? 'open'}" onclick={() => go(d.id)}>
              <span class="mk">{#if dd}<Icon name="check" size={10} />{/if}</span>
              <span class="sm">{d.title}</span>
              <span class="xs muted">{dd ? dd.label : "to decide"}</span>
              <Icon name="arrowRight" size={12} />
            </button>
          {/each}
        </div>
      {/if}
    </section>
  </div>

  <ReportBlocks blocks={r.blocks} onpick={go} />

  <footer>
    <div class="row">
      <span class="note xs"><Icon name="info" size={13} /> No decision needed. {review.readAt[item.id] ? "Marked read." : ""}</span>
      <span class="grow"></span>
      {#if actions === "light"}
        <button class="btn sm" class:acked={!!review.ackAt[item.id]} disabled={review.submitted} onclick={() => review.acknowledge(item.id)} title="Optional. Tells the agent you've seen this week's report.">
          <Icon name="check" size={13} /> {review.ackAt[item.id] ? "Acknowledged" : "Acknowledge"}
        </button>
      {/if}
      {#if nextReport}<button class="btn sm" onclick={() => go(nextReport.id)}>Next report <Icon name="arrowRight" size={12} /></button>{/if}
      {#if nextOpen && !review.submitted}<button class="btn sm primary" onclick={() => go(nextOpen)}>Next decision <Icon name="arrowRight" size={12} /></button>{/if}
    </div>
  </footer>
</article>

<style>
  .detail { display: flex; flex-direction: column; gap: 14px; min-width: 0; padding-bottom: 4px; }
  header { display: grid; gap: 6px; }
  h2 { display: flex; align-items: center; gap: 8px; font-size: 19px; line-height: 1.3; }
  .ricon { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 8px; background: var(--dp-info-soft); color: var(--dp-info-text); }
  .wrap { flex-wrap: wrap; }
  .summary { color: var(--dp-fg); max-width: 860px; }
  .chip.run-success { background: var(--dp-ok-soft); color: var(--dp-ok-text); }
  .chip.run-partial { background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .chip.run-held, .chip.run-failed { background: var(--dp-later-soft); color: var(--dp-later); }
  .chip.run-failed { background: var(--dp-danger-soft); color: var(--dp-danger-text); }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); overflow: hidden; }
  .tile { display: grid; gap: 3px; align-content: start; padding: 11px 14px; border-left: 1px solid var(--dp-border); }
  .tile:first-child { border-left: 0; }
  .tile.t-warn { box-shadow: inset 0 3px 0 var(--dp-warn); }
  .tile.t-danger { box-shadow: inset 0 3px 0 var(--dp-danger); }
  .ml { text-transform: none; }
  .mv { font-size: 22px; line-height: 1.15; color: var(--dp-strong); font-variant-numeric: tabular-nums; letter-spacing: -.01em; }
  .delta { display: inline-flex; align-items: center; gap: 3px; }
  .good { color: var(--dp-ok-text); }
  .bad { color: var(--dp-danger-text); }
  .neutral { color: var(--dp-muted); }
  .two { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; }
  .panel { display: grid; gap: 7px; align-content: start; padding: 11px 13px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-surface); }
  .panel.attn:not(.none) { background: var(--dp-card); }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .changes li { display: flex; gap: 8px; align-items: flex-start; color: var(--dp-fg); }
  .ci { flex: none; display: grid; place-items: center; width: 18px; height: 18px; border-radius: 5px; background: var(--dp-sunken); margin-top: 1px; }
  .ci.good { background: var(--dp-ok-soft); }
  .ci.bad { background: var(--dp-danger-soft); }
  .lines li { display: grid; grid-template-columns: 3px minmax(0, 1fr) auto; gap: 9px; align-items: start; color: var(--dp-fg); }
  .lines .bar { align-self: stretch; border-radius: 2px; background: var(--dp-accent); }
  .tone-danger .bar { background: var(--dp-danger); }
  .tone-warn .bar { background: var(--dp-warn); }
  .mini { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 7px; border: 1px solid var(--dp-border-strong); border-radius: 6px; background: var(--dp-card); color: var(--dp-muted); font-size: 11.5px; white-space: nowrap; cursor: pointer; }
  .mini:hover:not(:disabled) { color: var(--dp-strong); border-color: var(--dp-accent); }
  .mini.on { background: var(--dp-accent-soft); border-color: var(--dp-accent); color: var(--dp-accent); }
  .raised { display: grid; gap: 4px; padding-top: 6px; border-top: 1px dashed var(--dp-border); }
  .raisedbtn { display: grid; grid-template-columns: 16px minmax(0, 1fr) auto 12px; gap: 8px; align-items: center; padding: 6px 8px; border: 1px solid var(--dp-border); border-radius: 7px; background: var(--dp-card); text-align: left; cursor: pointer; color: var(--dp-strong); }
  .raisedbtn:hover { border-color: var(--k); }
  .mk { display: grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; border: 1.5px dashed var(--k); color: #fff; }
  .raisedbtn:not(.k-open) .mk { border-style: solid; background: var(--k); }
  footer { position: sticky; bottom: 0; z-index: 2; padding: 10px 0; border-top: 1px solid var(--dp-border); background: var(--dp-bg); box-shadow: 0 -10px 16px -12px rgba(15, 20, 30, .12); }
  .note { display: inline-flex; align-items: center; gap: 6px; color: var(--dp-muted); }
  .btn.acked { background: var(--dp-ok-soft); border-color: hsl(151 40% 70%); color: var(--dp-ok-text); }
</style>
