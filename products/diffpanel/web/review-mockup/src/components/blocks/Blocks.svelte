<script lang="ts">
  import type { Block, Evidence as Ev } from "../../lib/schema";
  import { anchorId, attention, glance, render, runLabel } from "../../lib/report";
  import Evidence from "../Evidence.svelte";
  import Icon from "../Icon.svelte";
  import { reportIcon } from "../../lib/report";
  import A from "./A.svelte";
  import Rich from "./Rich.svelte";
  import Chart from "./Chart.svelte";
  import Table from "./Table.svelte";
  import InlineDecision from "./InlineDecision.svelte";
  import Self from "./Blocks.svelte";
  let { blocks, rid, nested = false }: { blocks: Block[]; rid: string; nested?: boolean } = $props();
  const ctx = render();
  const review = ctx.review;

  const isEvidence = (b: Block): b is Ev => ["code", "diff", "link", "diagram", "issues"].includes(b.type);
  const arrow = { up: "arrowUp", down: "arrowDown", flat: "arrowRight", new: "sparkle" } as const;
  const goodness = (g?: boolean) => (g === true ? "good" : g === false ? "bad" : "neutral");
  const aid = (id?: string) => (id ? anchorId(rid, id) : undefined);
</script>

<div class="blocks" class:nested>
  {#each blocks as b, i (i)}
    {#if b.type === "text"}
      <p class="text" id={aid(b.id)}><Rich text={b.text} from={rid} /></p>
    {:else if b.type === "stats"}
      <div class="tiles" id={aid(b.id)}>
        {#each b.items as m}
          <A link={m.link} from={rid} cls="tile t-{m.tone ?? ''}">
            <span class="xs muted">{m.label}</span>
            <span class="mv">{m.value}</span>
            {#if m.delta}<span class="delta xs {goodness(m.delta.good)}"><Icon name={arrow[m.delta.dir]} size={11} /> {m.delta.text}</span>
            {:else if m.note}<span class="xs faint">{m.note}</span>{/if}
          </A>
        {/each}
      </div>
    {:else if b.type === "list"}
      <section class="panel l-{b.style}" id={aid(b.id)}>
        {#if b.title}<div class="eyebrow">{b.title} {#if b.style === "attention" && b.items.length}<span class="faint">{b.items.length}</span>{/if}</div>{/if}
        {#if b.items.length}
          <ul>
            {#each b.items as li}
              {@const asked = !!li.id && !!review.asked[`${rid}/${li.id}`]}
              <li class="sm tone-{li.tone ?? ''}" id={aid(li.id)}>
                {#if b.style === "changes"}<span class="ci {goodness(li.good)}"><Icon name={arrow[li.dir ?? "flat"]} size={12} /></span>
                {:else if b.style === "attention"}<span class="bar"></span>
                {:else}<span class="dot"></span>{/if}
                <span class="txt"><Rich text={li.text} from={rid} />{#if li.link} <A link={li.link} from={rid} cls="more xs">{li.link.to ? "Open" : "Link"} <Icon name="arrowRight" size={10} /></A>{/if}</span>
                {#if b.style === "attention" && li.id && ctx.mode === "app" && ctx.actions === "light"}
                  <button class="mini" class:on={asked} disabled={review.submitted} onclick={() => review.askDecision(rid, li.id!, li.text)} title={asked ? "Asked: the agent adds this as a decision item in the next revision. Click to undo." : "Ask the agent to send this back as a decision"}>
                    {#if asked}<Icon name="check" size={11} /> Decision asked{:else}<Icon name="question" size={12} /> Ask for a decision{/if}
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        {:else}<p class="sm muted">{b.empty ?? "Nothing here."}</p>{/if}
      </section>
    {:else if b.type === "chart"}
      <Chart {b} {rid} />
    {:else if b.type === "table"}
      <Table {b} {rid} />
    {:else if b.type === "checklist"}
      {@const done = b.items.filter((x) => x.done).length}
      <section class="panel" id={aid(b.id)}>
        <div class="eyebrow">{b.title} <span class="faint">{done}/{b.items.length}</span></div>
        <ul class="check">
          {#each b.items as c}
            <li class="sm" class:done={c.done}>
              <span class="box">{#if c.done}<Icon name="check" size={11} />{/if}</span>
              <span class="txt"><Rich text={c.text} from={rid} />{#if c.note}<span class="xs muted cnote">· {c.note}</span>{/if}{#if c.link} <A link={c.link} from={rid} cls="more xs">Open <Icon name="arrowRight" size={10} /></A>{/if}</span>
            </li>
          {/each}
        </ul>
      </section>
    {:else if b.type === "section"}
      <details class="section" id={aid(b.id)} open={!b.collapsed}>
        <summary><Icon name="caret" size={13} /><span class="st">{b.title}</span>{#if b.note}<span class="xs muted sn">{b.note}</span>{/if}</summary>
        <Self blocks={b.blocks} {rid} nested />
      </details>
    {:else if b.type === "columns"}
      <div class="columns" id={aid(b.id)}><Self blocks={b.blocks} {rid} nested /></div>
    {:else if b.type === "report"}
      {@const it = review.items.find((x) => x.id === b.to)}
      {#if it?.report}
        {@const r = it.report}
        {@const g = glance(r)}
        {@const att = attention(r)}
        <A link={{ to: b.to }} from={rid} cls="rcard">
          <span class="rtop xs"><span class="ric"><Icon name={reportIcon(r.icon)} size={12} /></span><b class="trunc">{it.title}</b>{#if ctx.mode === "app" && !review.readAt[b.to]}<span class="udot"></span>{/if}</span>
          {#if r.run && (r.run.status === "held" || r.run.status === "failed")}<span class="rbig held">{runLabel(r.run)}</span>
          {:else if g}<span class="rbig">{g.value} <span class="xs muted">{g.label}</span></span>{/if}
          <span class="xs {att.tone ?? 'faint'}">{att.n ? `${att.n} to look at` : "All clear"}{#if b.note} · {b.note}{/if}</span>
        </A>
      {/if}
    {:else if b.type === "decision"}
      <InlineDecision item={b.item} {rid} />
    {:else if isEvidence(b)}
      <Evidence evidence={[b]} />
    {/if}
  {/each}
</div>

<style>
  .blocks { display: grid; gap: 16px; min-width: 0; }
  .blocks.nested { gap: 12px; }
  .columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
  .columns > :global(.blocks) { display: contents; }
  .text { color: var(--dp-fg); max-width: 880px; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); overflow: hidden; }
  .tiles :global(.tile) { display: grid; gap: 3px; align-content: start; padding: 11px 14px; border-left: 1px solid var(--dp-border); color: inherit; text-decoration: none; }
  .tiles :global(.tile:first-child) { border-left: 0; }
  .tiles :global(a.tile:hover) { background: var(--dp-hover); }
  .tiles :global(.t-warn) { box-shadow: inset 0 3px 0 var(--dp-warn); }
  .tiles :global(.t-danger) { box-shadow: inset 0 3px 0 var(--dp-danger); }
  .mv { font-size: 22px; line-height: 1.15; color: var(--dp-strong); font-variant-numeric: tabular-nums; letter-spacing: -.01em; }
  .delta { display: inline-flex; align-items: center; gap: 3px; }
  .good { color: var(--dp-ok-text); }
  .bad { color: var(--dp-danger-text); }
  .neutral { color: var(--dp-muted); }
  .danger { color: var(--dp-danger-text); }
  .warn { color: var(--dp-warn-text); }
  .info { color: var(--dp-info-text); }
  .panel { display: grid; gap: 7px; align-content: start; padding: 11px 13px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-surface); }
  .panel.l-attention { background: var(--dp-card); }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  li { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 9px; align-items: start; color: var(--dp-fg); scroll-margin-top: 80px; }
  .ci { display: grid; place-items: center; width: 18px; height: 18px; border-radius: 5px; background: var(--dp-sunken); margin-top: 1px; }
  .ci.good { background: var(--dp-ok-soft); }
  .ci.bad { background: var(--dp-danger-soft); }
  .bar { width: 3px; align-self: stretch; border-radius: 2px; background: var(--dp-accent); }
  .tone-danger .bar { background: var(--dp-danger); }
  .tone-warn .bar { background: var(--dp-warn); }
  .dot { width: 5px; height: 5px; margin-top: 8px; border-radius: 50%; background: var(--dp-faint); }
  :global(.dplink.more) { display: inline-flex; align-items: center; gap: 2px; margin-left: 6px; white-space: nowrap; }
  .mini { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 7px; border: 1px solid var(--dp-border-strong); border-radius: 6px; background: var(--dp-card); color: var(--dp-muted); font-size: 11.5px; white-space: nowrap; cursor: pointer; }
  .mini:hover:not(:disabled) { color: var(--dp-strong); border-color: var(--dp-accent); }
  .mini.on { background: var(--dp-accent-soft); border-color: var(--dp-accent); color: var(--dp-accent); }
  .check li { grid-template-columns: 16px minmax(0, 1fr); }
  .box { display: grid; place-items: center; width: 16px; height: 16px; margin-top: 2px; border-radius: 4px; border: 1.5px solid var(--dp-border-strong); background: var(--dp-card); color: #fff; }
  .done .box { background: var(--dp-ok); border-color: var(--dp-ok); }
  .done .txt { color: var(--dp-muted); }
  .cnote { margin-left: 5px; }
  .section { border-top: 1px solid var(--dp-border); padding-top: 10px; scroll-margin-top: 80px; }
  .section > summary { display: flex; align-items: center; gap: 7px; list-style: none; cursor: pointer; margin-bottom: 10px; color: var(--dp-strong); }
  .section > summary::-webkit-details-marker { display: none; }
  .section > summary :global(svg) { transition: transform .15s; transform: rotate(-90deg); color: var(--dp-muted); }
  .section[open] > summary :global(svg) { transform: none; }
  .st { font-weight: 500; font-size: var(--dp-text); }
  .sn { margin-left: 4px; }
  :global(.rcard) { display: grid; gap: 3px; align-content: start; padding: 9px 11px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); color: inherit; box-shadow: var(--dp-shadow-sm); }
  :global(.rcard:hover) { text-decoration: none; border-color: var(--dp-accent); }
  .rtop { display: flex; align-items: center; gap: 6px; color: var(--dp-strong); }
  .rtop b { font-weight: 500; flex: 1; }
  .ric { display: grid; place-items: center; width: 20px; height: 20px; border-radius: 6px; background: var(--dp-info-soft); color: var(--dp-info-text); flex: none; }
  .udot { width: 7px; height: 7px; border-radius: 50%; background: var(--dp-accent); }
  .rbig { font-size: 18px; color: var(--dp-strong); font-variant-numeric: tabular-nums; }
  .rbig.held { font-size: 15px; color: var(--dp-later); }
  :global(.dp-hit) { animation: dphit 1.6s ease-out; border-radius: 6px; }
  @keyframes dphit { 0%, 30% { box-shadow: 0 0 0 3px var(--dp-accent-soft); background-color: var(--dp-accent-soft); } 100% { box-shadow: 0 0 0 3px transparent; } }
</style>
