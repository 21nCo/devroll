<script lang="ts">
  import ReportLink from "../ReportLink.svelte";
  import { graphLayers, type ChartOf } from "./model";

  // Nodes in columns by depth from the roots; edges drawn between them, back edges included as-is.
  let { chart, from }: { chart: ChartOf<"graph">; from: string } = $props();
  const NODE_W = 178, NODE_H = 42, COL_GAP = 46, ROW_GAP = 8;
  const layout = $derived.by(() => {
    const layers = graphLayers(chart);
    const tallest = Math.max(1, ...layers.map((layer) => layer.length));
    const pos = new Map<string, { x: number; y: number }>();
    layers.forEach((layer, li) => {
      const offset = ((tallest - layer.length) * (NODE_H + ROW_GAP)) / 2;
      layer.forEach((id, ri) => pos.set(id, { x: li * (NODE_W + COL_GAP), y: offset + ri * (NODE_H + ROW_GAP) }));
    });
    return { pos, w: Math.max(NODE_W, layers.length * (NODE_W + COL_GAP) - COL_GAP), h: tallest * (NODE_H + ROW_GAP) - ROW_GAP };
  });
  const edgePath = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const [x1, y1, x2, y2] = [from.x + NODE_W, from.y + NODE_H / 2, to.x, to.y + NODE_H / 2];
    return `M${x1},${y1} C${x1 + COL_GAP / 2},${y1} ${x2 - COL_GAP / 2},${y2} ${x2},${y2}`;
  };
</script>

<div class="graph" style:width="{layout.w}px" style:height="{layout.h}px">
  <svg width={layout.w} height={layout.h} class="edges" aria-hidden="true">
    {#each chart.edges as edge, index (index)}
      <path data-edge="{edge.from}>{edge.to}" d={edgePath(layout.pos.get(edge.from)!, layout.pos.get(edge.to)!)} />
    {/each}
  </svg>
  {#each chart.nodes as node (node.id)}
    {@const at = layout.pos.get(node.id)!}
    <ReportLink link={node.link} {from} cls="node t-{node.tone ?? 'none'}">
      <span class="box xs" data-node={node.id} style:left="{at.x}px" style:top="{at.y}px" style:width="{NODE_W}px" style:height="{NODE_H}px">
        <b class="trunc">{node.label}</b>{#if node.sub}<span class="faint trunc">{node.sub}</span>{/if}
      </span>
    </ReportLink>
  {/each}
</div>

<style>
  .graph { position: relative; }
  .edges { position: absolute; inset: 0; overflow: visible; }
  .edges path { fill: none; stroke: var(--dp-border-strong); stroke-width: 1.4; }
  .box { position: absolute; display: grid; align-content: center; gap: 1px; padding: 0 10px; border: 1px solid var(--dp-border-strong); border-radius: 8px; background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .box b { font-weight: 500; }
  .graph :global(a.node) { color: inherit; text-decoration: none; }
  .graph :global(a.node:hover .box) { border-color: var(--dp-accent); }
  .graph :global(a.node:focus-visible) { outline: none; }
  .graph :global(a.node:focus-visible .box) { outline: 2px solid var(--dp-accent); outline-offset: 1px; }
  .graph :global(.t-warn .box) { box-shadow: inset 3px 0 0 var(--dp-warn); }
  .graph :global(.t-danger .box) { box-shadow: inset 3px 0 0 var(--dp-danger); }
  .graph :global(.t-ok .box) { box-shadow: inset 3px 0 0 var(--dp-ok); }
  .graph :global(.t-info .box) { background: var(--dp-accent-soft); border-color: transparent; }
</style>
