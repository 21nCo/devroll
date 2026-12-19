<script lang="ts">
  import ReportLink from "../ReportLink.svelte";
  import { graphLayout, type ChartOf } from "./model";

  // Nodes in columns by depth from the roots. Edges to the next column run between columns; edges that skip a column
  // arc above the nodes, edges that close a cycle loop back below them, and a node's edge to itself loops on its right
  // side. Arrowheads show each edge's direction.
  let { chart, from }: { chart: ChartOf<"graph">; from: string } = $props();
  const uid = $props.id();
  const NODE_W = 178, NODE_H = 42, COL_GAP = 46, ROW_GAP = 8, BACK = 28, LOOP = 24, STEP = NODE_W + COL_GAP, LANE = 8, SHIFT = 5;
  type Point = { x: number; y: number };
  const layout = $derived.by(() => {
    const { layers, back } = graphLayout(chart);
    const tallest = layers.reduce((most, layer) => Math.max(most, layer.length), 1);
    const depth = new Map(layers.flatMap((layer, li) => layer.map((id) => [id, li] as const)));
    // Each edge past the next column gets its own lane above the nodes and its own track through each gap, so two
    // such edges never share a line.
    const lanes = new Map<number, number>();
    chart.edges.forEach((edge, index) => { if (depth.get(edge.to)! - depth.get(edge.from)! > 1) lanes.set(index, lanes.size); });
    const top = lanes.size > 0 ? lanes.size * LANE + 16 : 0;
    const pos = new Map<string, Point>();
    layers.forEach((layer, li) => {
      const offset = ((tallest - layer.length) * (NODE_H + ROW_GAP)) / 2;
      layer.forEach((id, ri) => pos.set(id, { x: li * STEP, y: top + offset + ri * (NODE_H + ROW_GAP) }));
    });
    const nodesH = tallest * (NODE_H + ROW_GAP) - ROW_GAP;
    const loops = chart.edges.some((edge) => edge.from === edge.to);
    const backs = chart.edges.some((edge, index) => back.has(index) && edge.from !== edge.to);
    return {
      pos, nodesH, top, lanes,
      w: Math.max(NODE_W, layers.length * (NODE_W + COL_GAP) - COL_GAP) + (loops ? LOOP + 4 : 0),
      h: top + nodesH + (backs ? BACK + 4 : 0),
    };
  });
  function edgePath(a: Point, b: Point, self: boolean, index: number): string {
    if (self) {
      const [x, top, bottom] = [a.x + NODE_W, a.y + NODE_H * 0.3, a.y + NODE_H * 0.7];
      return `M${x},${top} C${x + LOOP},${top - 10} ${x + LOOP},${bottom + 10} ${x},${bottom}`;
    }
    const k = layout.lanes.get(index);
    if (k !== undefined) {
      // Past the next column: out into the gap after the source, up that gap to the edge's lane above every node,
      // across, and down the gap before the target. Gaps and lanes hold no boxes, so no node hides the edge.
      const [y1, y2, lane, r, shift] = [a.y + NODE_H / 2, b.y + NODE_H / 2, 8 + k * LANE, 4, (k * SHIFT) % (COL_GAP - 16)];
      const [g1, g2] = [a.x + NODE_W + 8 + shift, b.x - 8 - shift];
      return `M${a.x + NODE_W},${y1} L${g1 - r},${y1} Q${g1},${y1} ${g1},${y1 - r} L${g1},${lane + r} Q${g1},${lane} ${g1 + r},${lane}`
        + ` L${g2 - r},${lane} Q${g2},${lane} ${g2},${lane + r} L${g2},${y2 - r} Q${g2},${y2} ${g2 + r},${y2} L${b.x},${y2}`;
    }
    if (b.x > a.x) {
      const [x1, y1, x2, y2] = [a.x + NODE_W, a.y + NODE_H / 2, b.x, b.y + NODE_H / 2];
      return `M${x1},${y1} C${x1 + COL_GAP / 2},${y1} ${x2 - COL_GAP / 2},${y2} ${x2},${y2}`;
    }
    // Back to an earlier column (or the same one): leave from the bottom and come in from below.
    const [x1, y1, x2, y2, low] = [a.x + NODE_W / 2, a.y + NODE_H, b.x + NODE_W / 2 + 12, b.y + NODE_H, layout.top + layout.nodesH + BACK];
    return `M${x1},${y1} C${x1},${low} ${x2},${low} ${x2},${y2}`;
  }
</script>

<div class="graph" style:width="{layout.w}px" style:height="{layout.h}px">
  <svg width={layout.w} height={layout.h} class="edges" aria-hidden="true">
    <defs>
      <marker id="{uid}-head" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
        <path d="M0,0 L8,4 L0,8 Z" class="head" />
      </marker>
    </defs>
    {#each chart.edges as edge, index (index)}
      <path
        data-edge="{edge.from}>{edge.to}"
        class="edge"
        d={edgePath(layout.pos.get(edge.from)!, layout.pos.get(edge.to)!, edge.from === edge.to, index)}
        marker-end="url(#{uid}-head)"
      />
    {/each}
  </svg>
  {#each chart.nodes as node (node.id)}
    {@const at = layout.pos.get(node.id)!}
    <ReportLink link={node.link} {from} cls="node t-{node.tone ?? 'none'}">
      <span class="box xs" data-node={node.id} title={node.sub ? `${node.label}: ${node.sub}` : node.label} style:left="{at.x}px" style:top="{at.y}px" style:width="{NODE_W}px" style:height="{NODE_H}px">
        <b class="trunc">{node.label}</b>{#if node.sub}<span class="faint trunc">{node.sub}</span>{/if}
      </span>
    </ReportLink>
  {/each}
</div>

<style>
  .graph { position: relative; }
  .edges { position: absolute; inset: 0; overflow: visible; }
  .edge { fill: none; stroke: var(--dp-border-strong); stroke-width: 1.4; }
  .head { fill: var(--dp-border-strong); }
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
