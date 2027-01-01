const categories = [
  "Superfunctions r1", "Devroll r1", "Nucleum r10", "Skillplane r1", "DearGather r1",
  "Skillplane r2", "Subset r1", "Superfunctions r2", "Devroll r2", "Subset r2",
];

export const releaseSizes = {
  type: "chart", kind: "stacked", id: "release-sizes", title: "How big each release is, in cards", categories,
  series: [
    { label: "Done earlier", values: [113, 51, 37, 27, 10, 1, 1, 82, 0, 0], tone: "ok" },
    { label: "Done in the last 7 days", values: [118, 34, 102, 34, 0, 1, 0, 0, 0, 0], tone: "info" },
    { label: "Open", values: [333, 33, 196, 39, 22, 44, 140, 154, 45, 36], tone: "neutral" },
  ],
};

export const projectLink = "https://example.com/projects/datafn";

export const progress = [
  {
    type: "chart", kind: "bar", id: "release-progress", title: "Releases in roadmap order", unit: "%", max: 100,
    series: [{ label: "Superfunctions r1", value: 41 }, { label: "Devroll r1", value: 72 }],
  },
  {
    type: "chart", kind: "bar", id: "project-progress", title: "Progress of its projects", unit: "%", max: 100,
    series: [
      { label: "Fewer server calls: DataFn direct mode and Nucleum", value: 50, link: { url: projectLink } },
      { label: "One way to hide secrets across all products (SecFn)", value: 35 },
      { label: "Superfunctions guardrails", value: 100 },
    ],
  },
  {
    type: "chart", kind: "bar", id: "nucleum-progress", title: "Progress of Nucleum projects", unit: "%", max: 100,
    series: [{ label: "Nucleum navigation and appearance, Dec 2026 – Feb 2027", value: 58 }],
  },
];


export const earlierValues = {
  type: "chart", kind: "bar", id: "earlier-values", title: "Earlier values on a shared scale", unit: "%", max: 100,
  series: [
    { label: "A long comparison name that wraps above its bar on a phone", value: 69, prev: 0 },
    { label: "Earlier at forty-two", value: 69, prev: 42 },
    { label: "Earlier near the end", value: 69, prev: 99 },
    { label: "Earlier at the end", value: 69, prev: 100 },
    { label: "At forty-two", value: 42, tone: "ok" },
    { label: "Near the end", value: 99, tone: "warn" },
    { label: "At the end", value: 100, tone: "danger" },
  ],
};
