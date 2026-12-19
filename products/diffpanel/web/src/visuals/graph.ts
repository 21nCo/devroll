import type { ReviewRequest } from "diffpanel";

export type Visual = NonNullable<ReviewRequest["visuals"]>[number];
export type GraphVisual = Extract<Visual, { type: "graph" }>;
export type TimelineVisual = Extract<Visual, { type: "timeline" }>;
export type Release = NonNullable<ReviewRequest["releases"]>[number];

const LANE_LABEL = 176;
const NODE_WIDTH = 174;
const NODE_HEIGHT = 38;
const GAP = 28;
const ROW_HEIGHT = 70;
const COLUMNS = 4;
const PADDING = 12;
const EDGE_GUTTER = 32;

type Box = { x: number; y: number; w: number };
type Node = { id: string; title: string; item: boolean };
type Lane = { id: string | null; title: string; y: number; height: number; nodes: (Node & Box)[] };

/** Keep the producer's placement. An unplaced endpoint joins the first lane it links to, or the outside lane. */
export function layoutGraph(request: ReviewRequest, graph: GraphVisual) {
  const releases = request.releases ?? [];
  const nodes = new Map<string, Node>();
  for (const item of request.items) nodes.set(item.id, { id: item.id, title: item.title, item: true });
  for (const issue of graph.externals) nodes.set(issue.id, { id: issue.id, title: issue.title, item: false });
  const laneNodes = new Map(releases.map(({ id }) => [id, [] as Node[]]));
  const placed = new Map<string, string>();
  for (const lane of graph.lanes) {
    for (const id of lane.nodes) {
      const node = nodes.get(id);
      if (!node || placed.has(id)) continue;
      laneNodes.get(lane.releaseId)?.push(node);
      placed.set(id, lane.releaseId);
    }
  }

  const relatedLane = new Map<string, string>();
  for (const { from, to } of graph.edges) {
    for (const [id, other] of [[from, to], [to, from]] as const) {
      const lane = placed.get(other) ?? (laneNodes.has(other) ? other : undefined);
      if (lane !== undefined && !relatedLane.has(id)) relatedLane.set(id, lane);
    }
  }
  const outside: Node[] = [];
  const endpoints = new Set(graph.edges.flatMap(({ from, to }) => [from, to]));
  for (const node of nodes.values()) {
    if (placed.has(node.id) || (node.item && !endpoints.has(node.id))) continue;
    const lane = relatedLane.get(node.id);
    (lane === undefined ? outside : laneNodes.get(lane) ?? outside).push(node);
  }

  const names = new Map([...nodes].map(([id, node]) => [id, node.title]));
  const positions = new Map<string, Box>();
  const lanes: Lane[] = [];
  let height = 0;
  let right = LANE_LABEL;
  function addLane(id: string | null, title: string, entries: Node[]) {
    const laneHeight = Math.max(1, Math.ceil(entries.length / COLUMNS)) * ROW_HEIGHT;
    if (id !== null) {
      // The lane label itself represents the release when an edge references it.
      names.set(id, title);
      positions.set(id, { x: PADDING, y: height + PADDING, w: LANE_LABEL - PADDING - GAP });
    }
    const boxes = entries.map((node, index) => {
      const x = LANE_LABEL + (index % COLUMNS) * (NODE_WIDTH + GAP);
      const y = height + PADDING + Math.floor(index / COLUMNS) * ROW_HEIGHT;
      const box = { ...node, x, y, w: NODE_WIDTH };
      positions.set(node.id, box);
      right = Math.max(right, x + NODE_WIDTH);
      return box;
    });
    lanes.push({ id, title, y: height, height: laneHeight, nodes: boxes });
    height += laneHeight;
  }

  for (const { id, title } of releases) addLane(id, title, laneNodes.get(id) ?? []);
  if (outside.length) addLane(null, "Outside releases", outside);

  const gutter = right + EDGE_GUTTER / 2;
  const edges = graph.edges.flatMap((edge) => {
    const from = positions.get(edge.from);
    const to = positions.get(edge.to);
    if (!from || !to) return [];
    return [{
      ...edge,
      path: edgePath(from, to, gutter),
      label: edge.via ?? `${names.get(edge.from)} ${edge.kind} ${names.get(edge.to)}`,
    }];
  });
  return { lanes, edges, width: right + EDGE_GUTTER, height };
}

function edgePath(from: Box, to: Box, gutter: number): string {
  const y = from.y + NODE_HEIGHT / 2;
  const endY = to.y + NODE_HEIGHT / 2;
  const x = from.x + from.w;
  if (from === to) return `M${x},${y - 6} C${x + 24},${y - 22} ${x + 24},${y + 22} ${x},${y + 6}`;
  const next = to.x - x;
  const previous = from.x - (to.x + to.w);
  if (y === endY && next > 0 && next <= GAP) return `M${x},${y} H${to.x}`;
  if (y === endY && previous > 0 && previous <= GAP) return `M${from.x},${y} H${to.x + to.w}`;

  // Route through the gap below each row, with cross-row edges travelling outside the node columns.
  const bottom = from.y + NODE_HEIGHT;
  const endBottom = to.y + NODE_HEIGHT;
  const start = from.x + from.w / 2;
  const end = to.x + to.w / 2;
  const rail = bottom + 10;
  const endRail = endBottom + 10;
  return y === endY
    ? `M${start},${bottom} V${rail} H${end} V${endBottom}`
    : `M${start},${bottom} V${rail} H${gutter} V${endRail} H${end} V${endBottom}`;
}
