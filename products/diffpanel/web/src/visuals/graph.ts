import type { ReviewRequest } from "diffpanel";

export type Visual = NonNullable<ReviewRequest["visuals"]>[number];
export type GraphVisual = Extract<Visual, { type: "graph" }>;
export type TimelineVisual = Extract<Visual, { type: "timeline" }>;

const LANE_LABEL = 176;
const NODE_WIDTH = 174;
const NODE_HEIGHT = 38;
const COLUMN_GAP = 28;
const COLUMNS = 4;
const PADDING = 12;
const ROUTE_GAP = 6;

type Node = { id: string; title: string; kind: "item" | "external" | "release"; url?: string };
type Row = { above: number; below: number; y: number };
type Slot = { x: number; width: number; row: Row; ports: number };
type Lane = { id: string | null; title: string; rows: Row[]; nodes: { node: Node; slot: Slot }[] };

function graphNodes(request: ReviewRequest, graph: GraphVisual): Map<string, Node> {
  const nodes = new Map<string, Node>(request.items.map(({ id, title }) => [id, { id, title, kind: "item" }]));
  for (const issue of graph.externals) nodes.set(issue.id, { ...issue, kind: "external" });

  // The request validator resolves external IDs across all graph blocks.
  const needed = new Set(graph.lanes.flatMap(({ nodes }) => nodes));
  for (const { from, to } of graph.edges) {
    needed.add(from);
    needed.add(to);
  }
  for (const visual of request.visuals ?? []) {
    if (visual.type !== "graph") continue;
    for (const issue of visual.externals) {
      if (needed.has(issue.id)) nodes.set(issue.id, { ...issue, kind: "external" });
    }
  }
  return nodes;
}

/** Keep the producer's placement. An unplaced endpoint joins the first lane it links to, or the outside lane. */
export function layoutGraph(request: ReviewRequest, graph: GraphVisual) {
  const releases = request.releases ?? [];
  const nodes = graphNodes(request, graph);
  for (const { id, title } of releases) nodes.set(id, { id, title, kind: "release" });
  const laneNodes = new Map(releases.map(({ id }) => [id, [] as Node[]]));
  const placed = new Map<string, string>();
  for (const lane of graph.lanes) {
    const entries = laneNodes.get(lane.releaseId);
    if (!entries) continue;
    for (const id of lane.nodes) {
      const node = nodes.get(id);
      if (!node || placed.has(id)) continue;
      entries.push(node);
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
    if (placed.has(node.id) || node.kind === "release" || (node.kind === "item" && !endpoints.has(node.id))) continue;
    const lane = relatedLane.get(node.id);
    (lane === undefined ? outside : laneNodes.get(lane) ?? outside).push(node);
  }

  const names = new Map([...nodes].map(([id, node]) => [id, node.title]));
  const slots = new Map<string, Slot>();
  let right = LANE_LABEL;
  function makeLane(id: string | null, title: string, entries: Node[]): Lane {
    const rows = Array.from({ length: Math.max(1, Math.ceil(entries.length / COLUMNS)) }, () => ({ above: 0, below: 0, y: 0 }));
    if (id !== null && !placed.has(id)) {
      // A release without an explicit node uses its lane label as the endpoint.
      slots.set(id, { x: PADDING, width: LANE_LABEL - PADDING - COLUMN_GAP, row: rows[0]!, ports: 0 });
    }
    const members = entries.map((node, index) => {
      const x = LANE_LABEL + (index % COLUMNS) * (NODE_WIDTH + COLUMN_GAP);
      const slot = { x, width: NODE_WIDTH, row: rows[Math.floor(index / COLUMNS)]!, ports: 0 };
      slots.set(node.id, slot);
      right = Math.max(right, x + NODE_WIDTH);
      return { node, slot };
    });
    return { id, title, rows, nodes: members };
  }

  const lanes = releases.map(({ id, title }) => makeLane(id, title, laneNodes.get(id) ?? []));
  if (outside.length) lanes.push(makeLane(null, "Outside releases", outside));

  let gutter = right + PADDING;
  const routes = graph.edges.flatMap((edge) => {
    const from = slots.get(edge.from);
    const to = slots.get(edge.to);
    if (!from || !to) return [];
    const sameRow = from.row === to.row;
    const departure = ++from.row.below;
    const arrival = sameRow ? departure : ++to.row.above;
    const column = sameRow ? null : (gutter += ROUTE_GAP);
    const fromPort = ++from.ports;
    const toPort = ++to.ports;
    return [{ edge, from, to, fromPort, toPort, departure, arrival, column }];
  });

  let height = 0;
  const positioned = lanes.map(({ rows, nodes, id, title }) => {
    const y = height;
    for (const row of rows) {
      row.y = height + PADDING + row.above * ROUTE_GAP;
      height = row.y + NODE_HEIGHT + row.below * ROUTE_GAP + PADDING;
    }
    return {
      id, title, y, height: height - y, labelTop: rows[0]!.y - y,
      nodes: nodes.map(({ node, slot }) => ({ ...node, x: slot.x, y: slot.row.y, w: slot.width })),
    };
  });

  // Each edge owns its rails above/below the rows it touches. Cross-row edges also get separate
  // columns outside the last node, so no two edges share a segment and no node hides an arrow.
  const portX = (slot: Slot, port: number) => slot.x + slot.width * port / (slot.ports + 1);
  const edges = routes.map(({ edge, from, to, fromPort, toPort, departure, arrival, column }) => {
    const start = portX(from, fromPort);
    const end = portX(to, toPort);
    const bottom = from.row.y + NODE_HEIGHT;
    const rail = bottom + departure * ROUTE_GAP;
    const route = column === null
      ? `H${end} V${bottom}`
      : `H${column} V${to.row.y - arrival * ROUTE_GAP} H${end} V${to.row.y}`;
    const relationship = `${names.get(edge.from)} ${edge.kind} ${names.get(edge.to)}`;
    return { ...edge, relationship, path: `M${start},${bottom} V${rail} ${route}` };
  });
  return { lanes: positioned, edges, width: gutter + PADDING, height };
}
