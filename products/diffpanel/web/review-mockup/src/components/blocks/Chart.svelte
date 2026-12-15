<script lang="ts">
  import type { ChartBlock, Tone } from "../../lib/schema";
  import Icon from "../Icon.svelte";
  import A from "./A.svelte";
  let { b, rid }: { b: ChartBlock; rid: string } = $props();

  const fmt = (n: number) => n.toLocaleString("en-GB");
  const toneVar: Record<Tone, string> = { danger: "var(--dp-danger)", warn: "var(--dp-warn)", info: "var(--dp-accent)", ok: "var(--dp-ok)", neutral: "var(--dp-faint)" };
  const PALETTE = ["var(--dp-accent)", "var(--dp-ok)", "var(--dp-warn)", "var(--dp-later)"];
  const colour = (t: Tone | undefined, i: number) => (t ? toneVar[t] : PALETTE[i % PALETTE.length]!);
  const mins = (t: string) => { const [h, m] = t.split(":").map(Number); return h! * 60 + m!; };
  const runIcon = { success: "check", partial: "warning", failed: "x", held: "pause" } as const;
  const icon = { bar: "report", line: "pulse", stacked: "rows", timeline: "timeline", graph: "graph" } as const;

  // Line chart geometry.
  const W = 560, H = 150, PAD = 24;
  const line = $derived.by(() => {
    if (b.kind !== "line") return null;
    const raw = Math.max(1, ...b.series.flatMap((s) => s.values));
    const max = Math.ceil(raw / 5) * 5;
    const x = (i: number) => PAD + (i * (W - PAD * 2)) / Math.max(1, b.x.length - 1);
    const y = (v: number) => H - PAD - (v / max) * (H - PAD * 2);
    return { max, x, y, paths: b.series.map((s) => s.values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ")) };
  });

  // Graph layout: columns by depth from the roots.
  const NODE_W = 178, NODE_H = 42, COL_GAP = 46, ROW_GAP = 8;
  const graph = $derived.by(() => {
    if (b.kind !== "graph") return null;
    const depth = new Map<string, number>();
    const incoming = new Set(b.edges.map((e) => e.to));
    const queue = b.nodes.filter((n) => !incoming.has(n.id)).map((n) => n.id);
    for (const id of queue) depth.set(id, 0);
    while (queue.length) {
      const id = queue.shift()!;
      for (const e of b.edges.filter((e) => e.from === id)) if (!depth.has(e.to)) { depth.set(e.to, depth.get(id)! + 1); queue.push(e.to); }
    }
    const cols: string[][] = [];
    for (const n of b.nodes) (cols[depth.get(n.id) ?? 0] ??= []).push(n.id);
    const pos = new Map<string, { x: number; y: number }>();
    const tallest = Math.max(...cols.map((c) => c.length));
    cols.forEach((c, ci) => {
      const off = ((tallest - c.length) * (NODE_H + ROW_GAP)) / 2;
      c.forEach((id, ri) => pos.set(id, { x: ci * (NODE_W + COL_GAP), y: off + ri * (NODE_H + ROW_GAP) }));
    });
    return { pos, w: cols.length * (NODE_W + COL_GAP) - COL_GAP, h: tallest * (NODE_H + ROW_GAP) - ROW_GAP };
  });
</script>

<section class="chart" id={b.id ? `r-${rid}--${b.id}` : undefined}>
  <div class="label"><Icon name={icon[b.kind]} size={14} /> <span>{b.title}</span>{#if b.kind === "timeline" && b.day}<span class="muted">{b.day}</span>{/if}</div>
  <div class="frame">
    {#if b.kind === "bar"}
      {@const max = Math.max(...b.series.map((s) => Math.max(s.value, s.prev ?? 0)))}
      <div class="bars">
        {#each b.series as s}
          <A link={s.link} from={rid} cls="bl xs trunc">{s.label}</A>
          <span class="track">
            {#if s.prev !== undefined}<span class="prev" style="width:{(s.prev / max) * 100}%" title="Last time {fmt(s.prev)}"></span>{/if}
            <span class="fill" style="width:{Math.max(0.6, (s.value / max) * 100)}%; background:{colour(s.tone, 0)}"></span>
          </span>
          <span class="bv xs">{fmt(s.value)}{#if s.prev !== undefined}<span class="faint"> · was {fmt(s.prev)}</span>{/if}</span>
        {/each}
      </div>
    {:else if b.kind === "line" && line}
      <svg viewBox="0 0 {W} {H}" class="svg" role="img" aria-label={b.title}>
        {#each [0, 0.5, 1] as f}
          <line x1={PAD} x2={W - PAD} y1={line.y(line.max * f)} y2={line.y(line.max * f)} class="grid" />
          <text x={PAD - 6} y={line.y(line.max * f) + 3} class="ax" text-anchor="end">{Math.round(line.max * f)}</text>
        {/each}
        {#each b.x as t, i}<text x={line.x(i)} y={H - 6} class="ax" text-anchor="middle">{t}</text>{/each}
        {#each b.series as s, si}
          <path d={line.paths[si]} fill="none" stroke={colour(s.tone, si)} stroke-width="2" stroke-linejoin="round" />
          {#each s.values as v, i}<circle cx={line.x(i)} cy={line.y(v)} r="2.6" fill={colour(s.tone, si)}><title>{s.label}, {b.x[i]}: {v}</title></circle>{/each}
        {/each}
      </svg>
      <div class="legend xs">{#each b.series as s, si}<span><i style="background:{colour(s.tone, si)}"></i>{s.label}</span>{/each}</div>
    {:else if b.kind === "stacked"}
      {@const totals = b.categories.map((_, ci) => b.series.reduce((t, s) => t + (s.values[ci] ?? 0), 0))}
      {@const max = Math.max(1, ...totals)}
      <div class="cols">
        {#each b.categories as c, ci}
          <div class="col" title="{c}: {b.series.map((s) => `${s.label} ${s.values[ci]}`).join(', ')}">
            <span class="tot xs">{totals[ci]}</span>
            <span class="stack" style="height:{(totals[ci]! / max) * 100}%">
              {#each b.series as s, si}{#if s.values[ci]}<span style="flex:{s.values[ci]}; background:{colour(s.tone, si)}"></span>{/if}{/each}
            </span>
            <span class="xs muted cat">{c}</span>
          </div>
        {/each}
      </div>
      <div class="legend xs">{#each b.series as s, si}<span><i style="background:{colour(s.tone, si)}"></i>{s.label} {s.values.reduce((a, v) => a + v, 0)}</span>{/each}</div>
    {:else if b.kind === "timeline"}
      {@const a = mins(b.from)}
      {@const z = mins(b.to)}
      <div class="runs">
        <div class="rrow head">
          <span></span>
          <div class="axis">
            {#each Array.from({ length: Math.floor((z - a) / 60) + 1 }, (_, k) => a + k * 60 - (a % 60)) as t}
              {#if t >= a}<span class="tick xs faint" style="left:{((t - a) / (z - a)) * 100}%">{String(Math.floor(t / 60)).padStart(2, "0")}:00</span>{/if}
            {/each}
          </div>
        </div>
        {#each b.rows as r}
          <A link={r.link} from={rid} cls="rrow run s-{r.status}" title="{r.label}: {r.status} at {r.time}">
            <span class="rl xs trunc">{r.label}</span>
            <span class="track2">
              <span class="at" style="left:{((mins(r.time) - a) / (z - a)) * 100}%">
                <span class="pin"><Icon name={runIcon[r.status]} size={10} /></span>
                <span class="xs tm">{r.time}{r.status === "held" ? " held" : r.status === "partial" ? " partial" : r.status === "failed" ? " failed" : ""}</span>
              </span>
            </span>
          </A>
        {/each}
      </div>
    {:else if b.kind === "graph" && graph}
      <div class="graph" style="width:{graph.w}px; height:{graph.h}px">
        <svg width={graph.w} height={graph.h} class="edges" aria-hidden="true">
          {#each b.edges as e}
            {@const f = graph.pos.get(e.from)}
            {@const t = graph.pos.get(e.to)}
            {#if f && t}
              <path d="M{f.x + NODE_W},{f.y + NODE_H / 2} C{f.x + NODE_W + COL_GAP / 2},{f.y + NODE_H / 2} {t.x - COL_GAP / 2},{t.y + NODE_H / 2} {t.x},{t.y + NODE_H / 2}" />
            {/if}
          {/each}
        </svg>
        {#each b.nodes as n}
          {@const p = graph.pos.get(n.id)!}
          <A link={n.link} from={rid} cls="node t-{n.tone ?? ''}">
            <span class="nl xs" style="left:{p.x}px; top:{p.y}px; width:{NODE_W}px; height:{NODE_H}px">
              <b class="trunc">{n.label}</b>{#if n.sub}<span class="faint trunc">{n.sub}</span>{/if}
            </span>
          </A>
        {/each}
      </div>
    {/if}
  </div>
  {#if b.note}<p class="xs muted">{b.note}</p>{/if}
</section>

<style>
  .chart { display: grid; gap: 6px; min-width: 0; }
  .label { display: flex; align-items: center; gap: 6px; font-size: var(--dp-text-xs); font-weight: 500; color: var(--dp-strong); }
  .label .muted { font-weight: 400; }
  .frame { padding: 10px 12px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); overflow-x: auto; }
  .bars { display: grid; grid-template-columns: minmax(90px, 170px) minmax(0, 1fr) auto; gap: 5px 10px; align-items: center; }
  .bars :global(.bl) { color: var(--dp-fg); }
  .track { position: relative; height: 10px; border-radius: 3px; background: var(--dp-sunken); }
  .fill, .prev { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 3px; }
  .prev { border: 1px dashed var(--dp-border-strong); }
  .fill { opacity: .85; }
  .bv { font-variant-numeric: tabular-nums; color: var(--dp-strong); white-space: nowrap; }
  .svg { width: 100%; height: auto; display: block; }
  .grid { stroke: var(--dp-border); stroke-width: 1; }
  .ax { font-size: 10px; fill: var(--dp-muted); }
  .legend { display: flex; gap: 14px; margin-top: 6px; color: var(--dp-muted); }
  .legend span { display: inline-flex; align-items: center; gap: 5px; }
  .legend i { width: 9px; height: 9px; border-radius: 2px; }
  .cols { display: flex; align-items: flex-end; gap: 10px; height: 140px; padding-top: 4px; }
  .col { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 3px; height: 100%; min-width: 34px; }
  .stack { display: flex; flex-direction: column-reverse; width: 60%; max-width: 34px; min-height: 2px; border-radius: 3px; overflow: hidden; background: var(--dp-sunken); }
  .tot { color: var(--dp-strong); font-variant-numeric: tabular-nums; }
  .cat { white-space: nowrap; }
  .runs { display: grid; }
  .runs :global(.rrow) { display: grid; grid-template-columns: 170px minmax(0, 1fr); gap: 10px; align-items: center; height: 24px; color: inherit; text-decoration: none; border-radius: 5px; }
  .runs :global(.rrow:hover) { background: var(--dp-hover); text-decoration: none; }
  .rrow.head { height: 20px; }
  .axis, .track2 { position: relative; height: 100%; margin-right: 80px; }
  .track2::before { content: ""; position: absolute; left: 0; right: -80px; top: 50%; border-top: 1px dashed var(--dp-border); }
  .tick { position: absolute; top: 2px; transform: translateX(-50%); }
  .rl { color: var(--dp-strong); }
  .at { position: absolute; top: 50%; margin-top: -8px; display: inline-flex; align-items: center; gap: 5px; transform: translateX(-8px); white-space: nowrap; }
  .pin { display: grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; color: #fff; background: var(--dp-ok); }
  .runs :global(.s-partial .pin) { background: var(--dp-warn); }
  .runs :global(.s-failed .pin) { background: var(--dp-danger); }
  .runs :global(.s-held .pin) { background: var(--dp-later); }
  .tm { color: var(--dp-muted); }
  .graph { position: relative; }
  .edges { position: absolute; inset: 0; }
  .edges path { fill: none; stroke: var(--dp-border-strong); stroke-width: 1.4; }
  .nl { position: absolute; display: grid; align-content: center; gap: 1px; padding: 0 10px; border: 1px solid var(--dp-border-strong); border-radius: 8px; background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .nl b { font-weight: 500; }
  .graph :global(.node:hover .nl) { border-color: var(--dp-accent); }
  .graph :global(.node:hover) { text-decoration: none; }
  .graph :global(.t-warn .nl) { box-shadow: inset 3px 0 0 var(--dp-warn); }
  .graph :global(.t-info .nl) { background: var(--dp-accent-soft); border-color: transparent; }
</style>
