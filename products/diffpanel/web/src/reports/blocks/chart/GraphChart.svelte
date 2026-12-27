<script lang="ts">
  import ReportLink from "../ReportLink.svelte";
  import { graphLayout, type ChartOf } from "./model";

  // Nodes in columns by depth from the roots. Edges to the next column run between columns; edges that skip a column
  // arc above the nodes, edges that close a cycle loop back below them, and a node's edge to itself loops on its right
  // side. Arrowheads show each edge's direction.
  let { chart, from }: { chart: ChartOf<"graph">; from: string } = $props();
  const uid = $props.id();
  const NODE_W = 178, NODE_H = 42, COL_GAP = 46, ROW_GAP = 8, BACK = 28, LOOP = 24, LANE = 8, SHIFT = 5, EDGE = 8, TIGHT = 4;
  type Point = { x: number; y: number };
  type Track = { edge: number; end: "exit" | "entry"; right: boolean; x?: number };
  const layout = $derived.by(() => {
    const { layers, back } = graphLayout(chart);
    const tallest = layers.reduce((most, layer) => Math.max(most, layer.length), 1);
    const depth = new Map(layers.flatMap((layer, li) => layer.map((id) => [id, li] as const)));
    // Each edge past the next column gets its own lane above the nodes and its own track through each gap, so two
    // such edges never share a line.
    const lanes = new Map<number, number>();
    chart.edges.forEach((edge, index) => { if (depth.get(edge.to)! - depth.get(edge.from)! > 1) lanes.set(index, lanes.size); });
    const top = lanes.size > 0 ? lanes.size * LANE + 16 : 0;
    const nodesH = tallest * (NODE_H + ROW_GAP) - ROW_GAP;
    const rows = new Map<string, number>();
    layers.forEach((layer) => {
      const offset = ((tallest - layer.length) * (NODE_H + ROW_GAP)) / 2;
      layer.forEach((id, ri) => rows.set(id, top + offset + ri * (NODE_H + ROW_GAP)));
    });
    const place = (lefts: number[]) => new Map(chart.nodes.map(({ id }) => [id, { x: lefts[depth.get(id)!]!, y: rows.get(id)! }]));

    // An edge back to an earlier column loops below the nodes when no node is in its way. Otherwise it leaves its
    // source on the left and reaches its target on the right, through the gaps and a lane below every node.
    const even = place(layers.map((_, li) => li * (NODE_W + COL_GAP)));
    const low = top + nodesH + BACK;
    const loops = chart.edges.flatMap((edge, index) => (back.has(index) && edge.from !== edge.to ? [index] : []));
    const routed = loops.filter((index) => {
      const edge = chart.edges[index]!;
      return !clear(even.get(edge.from)!, even.get(edge.to)!, low, [...even.values()]);
    });
    const under = new Map<number, number>();
    for (const index of routed) if (depth.get(chart.edges[index]!.from)! - depth.get(chart.edges[index]!.to)! > 1) under.set(index, under.size);

    // The tracks of each gap: exits from the column before it and entries to the column after it, then the edges back.
    const gaps = layers.map((): Track[] => []);
    for (const [index, k] of lanes) {
      const [source, target, shift] = [depth.get(chart.edges[index]!.from)!, depth.get(chart.edges[index]!.to)!, (k * SHIFT) % (COL_GAP - 2 * EDGE)];
      gaps[source]!.push({ edge: index, end: "exit", right: false, x: EDGE + shift });
      gaps[target - 1]!.push({ edge: index, end: "entry", right: true, x: COL_GAP - EDGE - shift });
    }
    for (const index of routed) {
      gaps[depth.get(chart.edges[index]!.from)! - 1]!.push({ edge: index, end: "exit", right: true });
      if (under.has(index)) gaps[depth.get(chart.edges[index]!.to)!]!.push({ edge: index, end: "entry", right: false });
    }
    // A gap whose tracks would share a line, or that an edge back runs through, spreads them out instead: those of
    // the column before it on the left, those of the column after it on the right. It widens when they are many.
    // With room to spare, edges back keep clear of the arrowheads at both sides.
    const tracks = new Map<string, number>();
    const lefts = [0];
    gaps.forEach((gap, li) => {
      const shared = new Set(gap.map((track) => track.x)).size < gap.length || gap.some((track) => track.x === undefined);
      const side = gap.some((track) => track.x !== undefined) ? EDGE : 2 * EDGE;
      const width = shared ? Math.max(COL_GAP, 2 * side + (gap.length - 1) * TIGHT) : COL_GAP;
      const spread = gap.length > 1 ? Math.min(SHIFT, (width - 2 * side) / (gap.length - 1)) : 0;
      const before = gap.filter((track) => !track.right);
      const after = gap.filter((track) => track.right);
      const start = lefts[li]! + NODE_W;
      before.forEach((track, i) => tracks.set(`${track.end} ${track.edge}`, start + (shared ? side + i * spread : track.x!)));
      after.forEach((track, i) => tracks.set(`${track.end} ${track.edge}`, start + (shared ? width - side - i * spread : track.x!)));
      lefts.push(start + width);
    });
    const selfLoops = chart.edges.some((edge) => edge.from === edge.to);
    return {
      pos: place(lefts), low, lanes, routed: new Set(routed), under, tracks,
      w: Math.max(NODE_W, lefts[layers.length - 1]! + NODE_W) + (selfLoops ? LOOP + 4 : 0),
      h: top + nodesH + Math.max(loops.length > routed.length ? BACK + 4 : 0, under.size > 0 ? under.size * LANE + 8 : 0),
      floor: top + nodesH,
    };
  });

  function loopBelow(a: Point, b: Point) {
    return { x1: a.x + NODE_W / 2, y1: a.y + NODE_H, x2: b.x + NODE_W / 2 + 12, y2: b.y + NODE_H };
  }

  /** Whether the loop below the nodes from `a` back to `b` passes every other node without going behind it. */
  function clear(a: Point, b: Point, low: number, nodes: Point[]): boolean {
    const { x1, y1, x2, y2 } = loopBelow(a, b);
    // The loop only ever moves left, and goes down once and up once, so it is highest at the ends of any stretch.
    const height = (x: number) => {
      let [start, end] = [0, 1];
      for (let step = 0; step < 30; step += 1) {
        const t = (start + end) / 2;
        if (x1 + (x2 - x1) * t * t * (3 - 2 * t) > x) start = t;
        else end = t;
      }
      const t = (start + end) / 2;
      return y1 * (1 - t) ** 3 + 3 * low * t * (1 - t) + y2 * t ** 3;
    };
    return nodes.every((node) => {
      if ((node.x === a.x && node.y <= a.y) || (node.x === b.x && node.y <= b.y) || node.x > x1 || node.x + NODE_W < x2) return true;
      return Math.min(height(Math.min(x1, node.x + NODE_W)), height(Math.max(x2, node.x))) >= node.y + NODE_H;
    });
  }

  /** A path of straight lines through `points` with rounded corners. */
  function rounded(points: Point[]): string {
    const at = (value: number) => Math.round(value * 100) / 100;
    const towards = (corner: Point, other: Point) => {
      const length = Math.hypot(other.x - corner.x, other.y - corner.y);
      const part = Math.min(4, length / 2) / length;
      return `${at(corner.x + (other.x - corner.x) * part)},${at(corner.y + (other.y - corner.y) * part)}`;
    };
    const path = points.filter((point, i) => i === 0 || point.x !== points[i - 1]!.x || point.y !== points[i - 1]!.y);
    return path.map((point, i) => {
      if (i === 0) return `M${at(point.x)},${at(point.y)}`;
      if (i === path.length - 1) return `L${at(point.x)},${at(point.y)}`;
      return `L${towards(point, path[i - 1]!)} Q${at(point.x)},${at(point.y)} ${towards(point, path[i + 1]!)}`;
    }).join(" ");
  }

  function edgePath(a: Point, b: Point, self: boolean, index: number): string {
    if (self) {
      const [x, top, bottom] = [a.x + NODE_W, a.y + NODE_H * 0.3, a.y + NODE_H * 0.7];
      return `M${x},${top} C${x + LOOP},${top - 10} ${x + LOOP},${bottom + 10} ${x},${bottom}`;
    }
    const exit = layout.tracks.get(`exit ${index}`)!;
    const entry = layout.tracks.get(`entry ${index}`) ?? exit;
    const k = layout.lanes.get(index);
    if (k !== undefined) {
      // Past the next column: out into the gap after the source, up that gap to the edge's lane above every node,
      // across, and down the gap before the target. Gaps and lanes hold no boxes, so no node hides the edge.
      const [y1, y2, lane] = [a.y + NODE_H / 2, b.y + NODE_H / 2, 8 + k * LANE];
      return rounded([{ x: a.x + NODE_W, y: y1 }, { x: exit, y: y1 }, { x: exit, y: lane }, { x: entry, y: lane }, { x: entry, y: y2 }, { x: b.x, y: y2 }]);
    }
    if (b.x > a.x) {
      const [x1, y1, x2, y2] = [a.x + NODE_W, a.y + NODE_H / 2, b.x, b.y + NODE_H / 2];
      const bend = (x2 - x1) / 2;
      return `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`;
    }
    if (layout.routed.has(index)) {
      // Low on both nodes' sides, clear of the edges that point forward. The next column's gap needs no lane.
      const [y1, y2] = [a.y + NODE_H * 0.82, b.y + NODE_H * 0.82];
      const lane = layout.under.has(index) ? layout.floor + 8 + layout.under.get(index)! * LANE : y2;
      return rounded([{ x: a.x, y: y1 }, { x: exit, y: y1 }, { x: exit, y: lane }, { x: entry, y: lane }, { x: entry, y: y2 }, { x: b.x + NODE_W, y: y2 }]);
    }
    // Back to an earlier column: leave from the bottom and come in from below.
    const { x1, y1, x2, y2 } = loopBelow(a, b);
    return `M${x1},${y1} C${x1},${layout.low} ${x2},${layout.low} ${x2},${y2}`;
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
  .edge { fill: none; stroke: var(--dp-faint); stroke-width: 1.4; }
  .head { fill: var(--dp-faint); }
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
