<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import type { GraphVisual, ReviewItem } from "../lib/schema";
  let { review, mode = "lanes", onpick }: { review: Review; mode?: "lanes" | "flow"; onpick?: (id: string) => void } = $props();

  const visual = $derived(review.request.visuals!.find((v) => v.type === "graph") as GraphVisual);
  const releases = $derived(review.request.releases ?? []);
  const moveItems = $derived(review.items.filter((i) => i.move));
  const NW = 168, NH = 38, GAP = 9, LANE_LABEL = 150, PER_ROW = 5, EXT_W = 84, EXT_H = 22;

  function short(it: ReviewItem): string {
    if (it.kind === "project") return it.move!.to.replace(/ t1$/, "");
    if (it.kind === "move") return it.title.replace(/^Move /, "").replace(/ into .*/, "");
    if (it.kind === "queue") return it.title.split(":")[0]!;
    if (it.kind === "close") return "Close TIDY-417";
    return it.title;
  }
  const sub = (it: ReviewItem) => (it.kind === "move" ? "→ " + it.move!.to : `${it.move!.issues} issue${it.move!.issues > 1 ? "s" : ""}`);
  const kindOf = (id: string) => review.decisions[id]?.kind ?? "open";
  const laneOf = (it: ReviewItem) => (kindOf(it.id) === "reject" ? "old" : it.move!.release);

  type Pos = { x: number; y: number; w: number; h: number };
  const layout = $derived.by(() => {
    const pos = new Map<string, Pos>();
    const lanes: { id: string; title: string; y: number; h: number; sub: string }[] = [];
    let y = 0;
    let width = 0;
    const extAssigned = new Set<string>();
    const laneIds = [...releases.map((r) => r.id), "old"];
    for (const lid of laneIds) {
      const nodes = moveItems.filter((it) => laneOf(it) === lid);
      const exts: string[] = [];
      for (const it of nodes) for (const e of visual.edges) {
        const other = e.from === it.id ? e.to : e.to === it.id ? e.from : null;
        if (other?.startsWith("ext-") && !extAssigned.has(other)) { extAssigned.add(other); exts.push(other); }
      }
      const rows = Math.max(1, Math.ceil(nodes.length / PER_ROW));
      const cols = Math.min(PER_ROW, Math.max(1, nodes.length));
      const extCols = exts.length > 4 ? 2 : 1;
      const extRows = Math.ceil(exts.length / extCols);
      const h = Math.max(rows * (NH + GAP) + GAP, extRows * (EXT_H + 6) + GAP + 4, 50);
      nodes.forEach((it, i) => pos.set(it.id, { x: LANE_LABEL + GAP + (i % PER_ROW) * (NW + GAP), y: y + GAP + Math.floor(i / PER_ROW) * (NH + GAP), w: NW, h: NH }));
      const extX = LANE_LABEL + GAP + cols * (NW + GAP) + 40;
      exts.forEach((id, i) => pos.set(id, { x: extX + Math.floor(i / extRows) * (EXT_W + 8), y: y + GAP + 2 + (i % extRows) * (EXT_H + 6), w: EXT_W, h: EXT_H }));
      width = Math.max(width, extX + extCols * (EXT_W + 8) + 8);
      const rel = releases.find((r) => r.id === lid);
      const decided = nodes.filter((n) => kindOf(n.id) === "accept").reduce((s, n) => s + n.move!.issues, 0);
      const total = nodes.reduce((s, n) => s + n.move!.issues, 0);
      lanes.push({ id: lid, title: rel?.title ?? "Stays in old project", y, h, sub: lid === "old" ? (nodes.length ? `${total} issues` : "Kept moves land here") : `${decided}/${total} issues accepted` });
      y += h;
    }
    return { pos, lanes, height: y, width };
  });

  // Flow: only items with Linear blocking links, blockers on the left, unblocked work on the right.
  const flow = $derived.by(() => {
    const pos = new Map<string, Pos>();
    const linked = moveItems.filter((it) => visual.edges.some((e) => e.from === it.id || e.to === it.id));
    const left = [...new Set(visual.edges.filter((e) => e.from.startsWith("ext-") && linked.some((l) => l.id === e.to)).map((e) => e.from))];
    const right = [...new Set(visual.edges.filter((e) => e.to.startsWith("ext-") && linked.some((l) => l.id === e.from)).map((e) => e.to))].filter((id) => !left.includes(id));
    const colX = [20, 260, 560];
    left.forEach((id, i) => pos.set(id, { x: colX[0]!, y: 40 + i * 40, w: 150, h: 28 }));
    linked.forEach((it, i) => pos.set(it.id, { x: colX[1]!, y: 40 + i * 54, w: 230, h: 44 }));
    right.forEach((id, i) => pos.set(id, { x: colX[2]!, y: 40 + i * 34, w: 150, h: 26 }));
    const unlinked = moveItems.filter((it) => !linked.includes(it));
    return { pos, linked, unlinked, height: Math.max(left.length * 40, linked.length * 54, right.length * 34) + 60, width: 740 };
  });

  const L = $derived(mode === "flow" ? flow : layout);
  const ext = (id: string) => visual.externals.find((e) => e.id === id)!;
  function path(a: Pos, b: Pos): string {
    const x1 = a.x + a.w, y1 = a.y + a.h / 2;
    let x2 = b.x, y2 = b.y + b.h / 2;
    if (b.x + b.w < a.x) { x2 = b.x + b.w; return `M${a.x} ${y1} C ${a.x - 40} ${y1}, ${x2 + 40} ${y2}, ${x2} ${y2}`; }
    const mid = (x1 + x2) / 2;
    return `M${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`;
  }
  let hovered = $state<string | null>(null);
  const edgeOn = (e: { from: string; to: string }) => hovered && (e.from === hovered || e.to === hovered || review.selected === e.from || review.selected === e.to);
</script>

<div class="graph" data-mode={mode}>
  <svg viewBox="0 0 {L.width} {L.height}" width={L.width} height={L.height} role="img" aria-label={visual.title}>
    <defs>
      <marker id="g-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 10 5 0 10z" fill="var(--dp-faint)" /></marker>
      <marker id="g-arrow-on" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 10 5 0 10z" fill="var(--dp-accent)" /></marker>
    </defs>
    {#if mode === "lanes"}
      {#each layout.lanes as lane, i (lane.id)}
        <rect x="0" y={lane.y} width={L.width} height={lane.h} class="lane" class:alt={i % 2 === 1} class:old={lane.id === "old"} />
        <text x="12" y={lane.y + 20} class="lt">{lane.title}</text>
        <text x="12" y={lane.y + 35} class="ls">{lane.sub}</text>
      {/each}
    {:else}
      <text x="20" y="22" class="col">Blocked by (outside this review)</text>
      <text x="260" y="22" class="col">Moves in this review with links</text>
      <text x="560" y="22" class="col">Work they unblock</text>
    {/if}
    {#each visual.edges as e}
      {@const a = L.pos.get(e.from)}
      {@const b = L.pos.get(e.to)}
      {#if a && b}
        <path d={path(a, b)} class="edge" class:on={edgeOn(e) || review.selected === e.from || review.selected === e.to} marker-end="url(#g-arrow{edgeOn(e) || review.selected === e.from || review.selected === e.to ? '-on' : ''})"><title>{e.via}</title></path>
      {/if}
    {/each}
    {#each visual.externals as x (x.id)}
      {@const p = L.pos.get(x.id)}
      {#if p}
        <g class="ext" role="img" aria-label="{x.label}: outside this review" style="transform: translate({p.x}px, {p.y}px)" onmouseenter={() => (hovered = x.id)} onmouseleave={() => (hovered = null)}>
          <rect width={p.w} height={p.h} rx="6" />
          <text x="7" y={p.h / 2 + 4}>{x.label}</text>
          <title>{x.label} {x.title}{x.project ? ` (${x.project})` : ""}: outside this review</title>
        </g>
      {/if}
    {/each}
    {#each moveItems as it (it.id)}
      {@const p = L.pos.get(it.id)}
      {#if p}
        {@const k = kindOf(it.id)}
        <g
          class="node k-{k}"
          class:sel={review.selected === it.id}
          style="transform: translate({p.x}px, {p.y}px)"
          role="button"
          tabindex="0"
          aria-label="{it.title}: {review.decisions[it.id]?.label ?? 'undecided'}"
          onclick={() => onpick?.(it.id)}
          onkeydown={(ev) => (ev.key === "Enter" || ev.key === " ") && onpick?.(it.id)}
          onmouseenter={() => (hovered = it.id)}
          onmouseleave={() => (hovered = null)}
        >
          <rect width={p.w} height={p.h} rx="8" class="box" />
          <rect width="4" height={p.h} rx="2" class="bar" />
          <text x="12" y="16" class="nt">{short(it).length > 25 ? short(it).slice(0, 24) + "…" : short(it)}</text>
          <text x="12" y="30" class="ns">{review.decisions[it.id]?.label ?? (mode === "flow" ? (releases.find((r) => r.id === it.move!.release)?.title ?? "") + " · " : "") + sub(it)}</text>
          <title>{it.title}</title>
        </g>
      {/if}
    {/each}
  </svg>
  {#if mode === "flow" && flow.unlinked.length}
    <div class="unlinked xs">
      <span class="muted">No blocking links in Linear ({flow.unlinked.length}):</span>
      {#each flow.unlinked as it}<button class="chip k-{kindOf(it.id)} pill" onclick={() => onpick?.(it.id)}>{short(it)}</button>{/each}
    </div>
  {/if}
  <div class="legend xs">
    <span><i class="sw k-open"></i>Proposed, undecided</span>
    <span><i class="sw k-accept"></i>Accepted</span>
    <span><i class="sw k-custom"></i>Other release</span>
    <span><i class="sw k-later"></i>Later</span>
    <span><i class="sw k-reject"></i>Kept where it is</span>
    <span class="muted">Arrows: Linear “blocks” links. Click a move to open it.</span>
  </div>
</div>

<style>
  .graph { width: fit-content; max-width: 100%; overflow: auto; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); }
  svg { display: block; font-family: var(--dp-font); }
  .lane { fill: var(--dp-card); }
  .lane.alt { fill: var(--dp-surface); }
  .lane.old { fill: hsl(0 60% 98%); }
  .lt { font-size: 12.5px; font-weight: 500; fill: var(--dp-strong); }
  .ls { font-size: 11px; fill: var(--dp-muted); }
  .col { font-size: 11px; fill: var(--dp-muted); letter-spacing: .04em; text-transform: uppercase; }
  .edge { fill: none; stroke: var(--dp-border-strong); stroke-width: 1.3; }
  .edge.on { stroke: var(--dp-accent); stroke-width: 2; }
  .node { cursor: pointer; transition: transform .55s cubic-bezier(.2, .8, .2, 1); }
  .node .box { fill: var(--k-soft); stroke: var(--k); stroke-width: 1.3; transition: fill .3s, stroke .3s; }
  .node.k-open .box { stroke-dasharray: 4 3; fill: var(--dp-card); }
  .node.k-later .box { stroke-dasharray: 4 3; }
  .node .bar { fill: var(--k); }
  .node.k-open .bar { fill: transparent; }
  .node:hover .box { filter: drop-shadow(0 2px 4px rgb(15 20 30 / .12)); }
  .node.sel .box { stroke: var(--dp-accent); stroke-width: 2.4; }
  .node:focus-visible { outline: none; }
  .node:focus-visible .box { stroke: var(--dp-accent); stroke-width: 2.4; }
  .nt { font-size: 12px; font-weight: 500; fill: var(--dp-strong); }
  .ns { font-size: 10.5px; fill: var(--k-text); }
  .ext { transition: transform .55s cubic-bezier(.2, .8, .2, 1); }
  .ext rect { fill: var(--dp-sunken); stroke: var(--dp-border-strong); stroke-dasharray: 2 2; }
  .ext text { font-size: 10.5px; font-family: var(--dp-mono); fill: var(--dp-muted); }
  .legend { display: flex; flex-wrap: wrap; gap: 14px; padding: 8px 12px; border-top: 1px solid var(--dp-border); color: var(--dp-fg); position: sticky; left: 0; }
  .legend span { display: inline-flex; align-items: center; gap: 5px; }
  .sw { display: inline-block; width: 14px; height: 10px; border-radius: 3px; background: var(--k-soft); border: 1.3px solid var(--k); }
  .sw.k-open { border-style: dashed; }
  .unlinked { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 12px; border-top: 1px solid var(--dp-border); align-items: center; }
  .pill { border: 1px solid var(--k); background: var(--k-soft); color: var(--k-text); cursor: pointer; }
</style>
