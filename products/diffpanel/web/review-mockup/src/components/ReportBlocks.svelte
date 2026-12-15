<script lang="ts">
  import type { Evidence as Ev, ReportBlock, Tone } from "../lib/schema";
  import Evidence from "./Evidence.svelte";
  import Icon from "./Icon.svelte";
  let { blocks, onpick }: { blocks: ReportBlock[]; onpick?: (id: string) => void } = $props();

  const isEvidence = (b: ReportBlock): b is Ev => ["code", "diff", "link", "diagram", "issues"].includes(b.type);
  const fmt = (n: number) => n.toLocaleString("en-GB");
  const toneVar: Record<Tone, string> = { danger: "var(--dp-danger)", warn: "var(--dp-warn)", info: "var(--dp-accent)", ok: "var(--dp-ok)", neutral: "var(--dp-faint)" };
  const mins = (t: string) => { const [h, m] = t.split(":").map(Number); return h! * 60 + m!; };
  const runIcon = { success: "check", partial: "warning", failed: "x", held: "pause" } as const;
</script>

<div class="blocks">
  {#each blocks as b, i (i)}
    {#if b.type === "table"}
      <section class="block">
        <div class="label"><Icon name="rows" size={14} /> <span>{b.title}</span></div>
        <div class="tablewrap">
          <table>
            <thead><tr>{#each b.columns as c}<th class:r={c.align === "right"}>{c.label}</th>{/each}</tr></thead>
            <tbody>
              {#each b.rows as row, ri}
                <tr class="t-{b.tones?.[ri] ?? ''}">
                  {#each row as cell, ci}<td class:r={b.columns[ci]?.align === "right"} class:first={ci === 0}>{cell}</td>{/each}
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        {#if b.note}<p class="xs muted">{b.note}</p>{/if}
      </section>
    {:else if b.type === "bars"}
      {@const max = Math.max(...b.series.map((s) => Math.max(s.value, s.prev ?? 0)))}
      <section class="block">
        <div class="label"><Icon name="report" size={14} /> <span>{b.title}</span></div>
        <div class="bars">
          {#each b.series as s}
            <span class="bl xs trunc" title={s.label}>{s.label}</span>
            <span class="track">
              {#if s.prev !== undefined}<span class="prev" style="width:{(s.prev / max) * 100}%" title="Last week {fmt(s.prev)}"></span>{/if}
              <span class="fill" style="width:{Math.max(0.6, (s.value / max) * 100)}%; background:{toneVar[s.tone ?? 'info']}"></span>
            </span>
            <span class="bv xs">{fmt(s.value)}{#if s.prev !== undefined}<span class="faint"> · was {fmt(s.prev)}</span>{/if}</span>
          {/each}
        </div>
        {#if b.note}<p class="xs muted">{b.note}</p>{/if}
      </section>
    {:else if b.type === "runs"}
      {@const a = mins(b.from)}
      {@const z = mins(b.to)}
      <section class="block">
        <div class="label"><Icon name="timeline" size={14} /> <span>{b.title}</span> <span class="muted">{b.day}</span></div>
        <div class="runs">
          <div class="rrow head">
            <span></span>
            <div class="axis">
              {#each Array.from({ length: Math.floor((z - a) / 60) + 1 }, (_, k) => a + k * 60 - (a % 60)) as t}
                {#if t >= a}<span class="tick xs faint" style="left:{((t - a) / (z - a)) * 100}%">{String(Math.floor(t / 60)).padStart(2, "0")}:00</span>{/if}
              {/each}
            </div>
          </div>
          {#each b.runs as r}
            <button class="rrow run s-{r.status}" disabled={!r.item || !onpick} onclick={() => r.item && onpick?.(r.item)} title="{r.label}: {r.status} at {r.time}">
              <span class="rl xs trunc">{r.label}</span>
              <span class="track2">
                <span class="at" style="left:{((mins(r.time) - a) / (z - a)) * 100}%">
                  <span class="pin"><Icon name={runIcon[r.status]} size={10} /></span>
                  <span class="xs tm">{r.time}{r.status === "held" ? " held" : r.status === "partial" ? " partial" : ""}</span>
                </span>
              </span>
            </button>
          {/each}
        </div>
      </section>
    {:else if isEvidence(b)}
      <Evidence evidence={[b]} />
    {/if}
  {/each}
</div>

<style>
  .blocks { display: grid; gap: 16px; }
  .block { display: grid; gap: 6px; min-width: 0; }
  .label { display: flex; align-items: center; gap: 6px; font-size: var(--dp-text-xs); font-weight: 500; color: var(--dp-strong); }
  .label .muted { font-weight: 400; }
  .tablewrap { overflow-x: auto; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); }
  table { width: 100%; border-collapse: collapse; font-size: var(--dp-text-xs); }
  th { text-align: left; font-weight: 500; color: var(--dp-muted); padding: 7px 10px; border-bottom: 1px solid var(--dp-border); background: var(--dp-surface); white-space: nowrap; }
  td { padding: 6px 10px; border-bottom: 1px solid var(--dp-border); color: var(--dp-fg); vertical-align: top; }
  tr:last-child td { border-bottom: 0; }
  .r { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  td.first { color: var(--dp-strong); }
  tr.t-danger td.first { box-shadow: inset 3px 0 0 var(--dp-danger); }
  tr.t-warn td.first { box-shadow: inset 3px 0 0 var(--dp-warn); }
  .bars { display: grid; grid-template-columns: minmax(90px, 170px) minmax(0, 1fr) auto; gap: 5px 10px; align-items: center; padding: 10px 12px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); }
  .bl { color: var(--dp-fg); }
  .track { position: relative; height: 10px; border-radius: 3px; background: var(--dp-sunken); }
  .fill, .prev { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 3px; }
  .prev { background: transparent; border: 1px dashed var(--dp-border-strong); }
  .fill { opacity: .85; }
  .bv { font-variant-numeric: tabular-nums; color: var(--dp-strong); white-space: nowrap; }
  .runs { display: grid; padding: 6px 12px 8px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); }
  .rrow { display: grid; grid-template-columns: 170px minmax(0, 1fr); gap: 10px; align-items: center; height: 24px; padding: 0; border: 0; background: transparent; text-align: left; }
  .rrow.head { height: 20px; }
  .axis, .track2 { position: relative; height: 100%; margin-right: 80px; }
  .track2::before { content: ""; position: absolute; left: 0; right: -80px; top: 50%; border-top: 1px dashed var(--dp-border); }
  .tick { position: absolute; top: 2px; transform: translateX(-50%); }
  .run { cursor: pointer; border-radius: 5px; }
  .run:hover:not(:disabled) { background: var(--dp-hover); }
  .run:disabled { cursor: default; }
  .rl { color: var(--dp-strong); }
  .at { position: absolute; top: 50%; margin-top: -8px; display: inline-flex; align-items: center; gap: 5px; transform: translateX(-8px); white-space: nowrap; }
  .pin { display: grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; color: #fff; background: var(--dp-ok); }
  .s-partial .pin { background: var(--dp-warn); }
  .s-failed .pin { background: var(--dp-danger); }
  .s-held .pin { background: var(--dp-later); }
  .tm { color: var(--dp-muted); }
  .s-held .tm { color: var(--dp-later); }
  .s-partial .tm { color: var(--dp-warn-text); }
</style>
