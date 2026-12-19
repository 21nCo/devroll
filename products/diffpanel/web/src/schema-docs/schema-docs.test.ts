import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { reviewRequestJsonSchema } from "diffpanel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReviewClient } from "../lib/api";
import { parseRoute, SCHEMA_PATH } from "../lib/route";
import Shell from "../shell/Shell.svelte";
import exampleJson from "../../../examples/reports/vite-week.json";
import { EXAMPLE } from "./example";
import { blocksUsed, describeSchema } from "./model";
import SchemaDocs from "./SchemaDocs.svelte";

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
const forbidden = (node: Node) => isNode(node.not) && Object.keys(node).length === 1;

const properties = (node: Node) => node.properties as Record<string, Node>;
const typeOf = (shape: Node) => properties(shape).type!.const as string;
const choices = (node: Node) => (node.oneOf ?? node.anyOf) as Node[] | undefined;

function itemShapes(schema: Node): Node[] {
  return choices(properties(schema).items!.items as Node)!;
}

function resolve(schema: Node, value: Node): Node {
  return typeof value.$ref === "string" ? (schema.$defs as Record<string, Node>)[value.$ref.replace("#/$defs/", "")]! : value;
}

/** Follow the report item's blocks reference, independent of the generated definition name or order. */
function blockSet(schema: Node): Node {
  const item = itemShapes(schema).find((shape) => typeOf(shape) === "report")!;
  return resolve(schema, properties(properties(item).report!).blocks!.items as Node);
}

function blockShapes(schema: Node): Node[] {
  const variants = (node: Node): Node[] => {
    const shape = resolve(schema, node);
    return choices(shape)?.flatMap(variants) ?? [shape];
  };
  return variants(blockSet(schema));
}

/** Collect paths from each schema shape, following nested objects until a shape has its own section. */
function fieldPaths(schema: Node): Map<string, string[]> {
  const items = itemShapes(schema);
  const blocks = blockShapes(schema);
  const stats = blocks.find((block) => typeOf(block) === "stats")!;
  const link = resolve(schema, properties(properties(stats).items!.items as Node).link!);
  const bundle = properties(schema).bundle!;
  const shared = new Set([...items, ...blocks, blockSet(schema), bundle, link].map((shape) => JSON.stringify(shape)));
  const sections = new Map<string, Node>([
    ["request", schema],
    ["bundle", bundle],
    ...items.map((item): [string, Node] => [`item-${typeOf(item)}-item`, item]),
    ...blocks.map((block): [string, Node] => {
      const kind = properties(block).kind?.const;
      return [`block-${typeOf(block)}${kind ? `-${kind}` : ""}`, block];
    }),
    ...choices(link)!.map((shape, index): [string, Node] => [`link-${index + 1}`, shape]),
  ]);

  function paths(shape: Node, prefix: string): string[] {
    return Object.entries(properties(shape) ?? {}).flatMap(([name, field]) => {
      if (forbidden(field)) return [];
      const path = `${prefix}${name}`;
      return [path, ...nestedPaths(field, path)];
    });
  }

  function nestedPaths(value: Node, path: string): string[] {
    const node = resolve(schema, value);
    if (shared.has(JSON.stringify(node))) return [];
    const variants = choices(node);
    if (variants) return variants.flatMap((variant) => nestedPaths(variant, path));
    if (isNode(node.items)) return nestedPaths(node.items, `${path}[]`);
    if (isNode(node.additionalProperties)) return nestedPaths(node.additionalProperties, `${path}.*`);
    return paths(node, `${path}.`);
  }

  return new Map([...sections].map(([id, shape]) => [id, paths(shape, "")]));
}

const renderedPaths = (container: HTMLElement) => [...container.querySelectorAll("code.path")].map((code) => code.textContent!);

/** The row of a field in a shape's section, for example the `needle` row in the gauge block. */
function fieldRow(section: HTMLElement, path: string): HTMLTableRowElement {
  const code = [...section.querySelectorAll("code.path")].find((node) => node.textContent === path);
  if (!code) throw new Error(`No field ${path} in ${section.id}`);
  return code.closest("tr")!;
}

afterEach(cleanup);

describe("schema docs page", () => {
  it("lists every block type and every field of the exported JSON Schema", () => {
    const schema = reviewRequestJsonSchema();
    const { container } = render(SchemaDocs, { schema });

    const blocks = within(container.querySelector<HTMLElement>("#blocks")!);
    const types = [...new Set(blockShapes(schema).map(typeOf))];
    expect(types).toEqual(expect.arrayContaining(["text", "stats", "list", "chart", "table", "checklist", "section", "columns", "report", "decision", "code", "diff", "link", "diagram", "issues"]));
    for (const type of types) {
      expect(blocks.getAllByRole("heading", { level: 3, name: new RegExp(`^${type}( · |$)`) }).length).toBeGreaterThan(0);
    }
    // Each chart kind is its own block with its own fields.
    for (const kind of ["bar", "line", "stacked", "timeline", "graph"]) {
      expect(blocks.getByRole("heading", { level: 3, name: `chart · ${kind}` })).toBeTruthy();
    }

    for (const [id, paths] of fieldPaths(schema)) {
      const section = container.querySelector<HTMLElement>(`#${id}`)!;
      expect(section, id).not.toBeNull();
      expect(renderedPaths(section).sort(), id).toEqual(paths.sort());
    }

    // Sections for the request, both item kinds, the bundle and both link shapes.
    for (const id of ["request", "item-decision-item", "item-report-item", "bundle", "link", "blocks", "example"]) {
      expect(container.querySelector(`#${id}`), id).not.toBeNull();
    }
    expect(within(container.querySelector<HTMLElement>("#link")!).getAllByRole("heading", { level: 3 }).map((h) => h.textContent))
      .toEqual(["{ to, at? }", "{ url }"]);
    // A field that refuses a value is not documented as a field of that shape.
    expect(renderedPaths(container.querySelector<HTMLElement>("#item-report-item")!)).not.toContain("actions");
  });

  it("shows required and optional fields with their types and links to shared shapes", () => {
    const { container } = render(SchemaDocs, { schema: reviewRequestJsonSchema() });
    const section = container.querySelector<HTMLElement>("#block-section")!;
    const blocksRow = fieldRow(section, "blocks");
    expect(blocksRow.cells[1]!.textContent).toBe("block[]");
    expect(within(blocksRow).getByRole("link", { name: "block" }).getAttribute("href")).toBe("#blocks");
    expect(blocksRow.cells[2]!.textContent).toBe("required");
    expect(fieldRow(section, "collapsed").cells[2]!.textContent).toBe("optional");

    const stats = container.querySelector<HTMLElement>("#block-stats")!;
    expect(fieldRow(stats, "items[].label").cells[1]!.textContent).toBe("string");
    expect(within(fieldRow(stats, "items[].link")).getByRole("link", { name: "Link" }).getAttribute("href")).toBe("#link");
    expect(fieldRow(stats, "items").cells[3]!.textContent).toContain("at least 1 entry");

    const request = container.querySelector<HTMLElement>("#request")!;
    const items = fieldRow(request, "items");
    expect(within(items).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["#item-decision-item", "#item-report-item"]);
    expect(within(fieldRow(request, "bundle")).getByRole("link", { name: "Bundle" }).getAttribute("href")).toBe("#bundle");

    // Decision evidence and evidence blocks share their shapes, so the item links to the blocks.
    const evidence = fieldRow(container.querySelector<HTMLElement>("#item-decision-item")!, "evidence");
    expect(within(evidence).getAllByRole("link").map((a) => a.textContent)).toEqual(expect.arrayContaining(["code", "diff", "link", "issues"]));

    // Every in-page link lands on a section of the page.
    for (const link of container.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
      expect(container.querySelector(link.getAttribute("href")!), link.getAttribute("href")!).not.toBeNull();
    }
  });

  it("shows a field or block added to a test schema without page changes", () => {
    const schema = reviewRequestJsonSchema();
    const stats = blockShapes(schema).find((shape) => typeOf(shape) === "stats")!;
    (stats.properties as Node).sparkline = { type: "array", items: { type: "number" } };
    (stats.required as string[]).push("sparkline");
    const blocks = blockSet(schema);
    (blocks.oneOf as Node[]).push({
      type: "object",
      properties: { type: { type: "string", const: "gauge" }, needle: { type: "number", minimum: 0, maximum: 100 }, caption: { type: "string" } },
      required: ["type", "needle"],
      additionalProperties: false,
    });
    ((schema.properties as Node).reviewer = { type: "object", properties: { name: { type: "string" } }, required: ["name"] });
    const { container } = render(SchemaDocs, { schema });

    const sparkline = fieldRow(container.querySelector<HTMLElement>("#block-stats")!, "sparkline");
    expect(sparkline.cells[1]!.textContent).toBe("number[]");
    expect(sparkline.cells[2]!.textContent).toBe("required");

    const gauge = container.querySelector<HTMLElement>("#block-gauge")!;
    expect(within(gauge).getByRole("heading", { level: 3, name: "gauge" })).toBeTruthy();
    expect(fieldRow(gauge, "needle").cells[3]!.textContent).toBe("at least 0; at most 100");
    expect(fieldRow(gauge, "caption").cells[2]!.textContent).toBe("optional");
    expect(within(container.querySelector<HTMLElement>("#blocks")!).getByRole("link", { name: "gauge" }).getAttribute("href")).toBe("#block-gauge");

    const request = container.querySelector<HTMLElement>("#request")!;
    expect(fieldRow(request, "reviewer").cells[2]!.textContent).toBe("optional");
    expect(fieldRow(request, "reviewer.name").cells[2]!.textContent).toBe("required");
  });

  it("expands an unrelated to/url union inline and keeps the shared Link fields", () => {
    const schema = reviewRequestJsonSchema();
    properties(schema).delivery = { oneOf: [
      { type: "object", properties: { to: { type: "string" }, priority: { type: "number" } }, required: ["to"], additionalProperties: false },
      { type: "object", properties: { url: { type: "string", format: "uri" }, method: { type: "string" } }, required: ["url"], additionalProperties: false },
    ] };
    const { container } = render(SchemaDocs, { schema });

    const request = container.querySelector<HTMLElement>("#request")!;
    expect(renderedPaths(request)).toEqual(expect.arrayContaining(["delivery.to", "delivery.priority", "delivery.url", "delivery.method"]));
    expect(within(fieldRow(request, "delivery")).queryByRole("link", { name: "Link" })).toBeNull();
    expect(renderedPaths(container.querySelector<HTMLElement>("#link-1")!)).toEqual(["to", "at"]);
    expect(renderedPaths(container.querySelector<HTMLElement>("#link-2")!)).toEqual(["url"]);
  });

  it("keeps block section and heading anchors unique for a type ending in -title", () => {
    const schema = reviewRequestJsonSchema();
    choices(blockSet(schema))!.push({
      type: "object", properties: { type: { type: "string", const: "text-title" } }, required: ["type"], additionalProperties: false,
    });
    const { container } = render(SchemaDocs, { schema });

    const ids = [...container.querySelectorAll("[id]")].map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    const blocks = within(container.querySelector<HTMLElement>("#blocks")!);
    const link = blocks.getByRole("link", { name: "text-title" });
    expect(link.getAttribute("href")).toBe("#block-text-title");
    const section = blocks.getByRole("region", { name: "text-title" });
    expect(section.id).toBe("block-text-title");
    expect(section.getAttribute("aria-labelledby")).toBe(within(section).getByRole("heading").id);
  });

  it("keeps legacy heading bookmarks on their corresponding headings", () => {
    const { container } = render(SchemaDocs, { schema: reviewRequestJsonSchema() });

    for (const section of ["schema", "request", "item-report-item", "bundle", "link", "blocks", "block-chart-timeline", "example"]) {
      const target = container.querySelector(`#${section}-title`);
      const heading = container.querySelector(`#heading-${section}`);
      expect(target?.closest("h1, h2, h3"), `#${section}-title`).toBe(heading);
    }
  });

  it("shows the pattern a string must match", () => {
    const { container } = render(SchemaDocs, { schema: reviewRequestJsonSchema() });
    const createdAt = fieldRow(container.querySelector<HTMLElement>("#request")!, "createdAt");
    expect(createdAt.cells[1]!.textContent).toBe("date-time string");
    expect(createdAt.cells[3]!.querySelector("details code")!.textContent).toBe(
      ((reviewRequestJsonSchema().properties as Node).createdAt as Node).pattern,
    );
    const timeline = container.querySelector<HTMLElement>("#block-chart-timeline")!;
    expect(fieldRow(timeline, "from").cells[3]!.textContent).toBe("matches ^(?:[01]\\d|2[0-3]):[0-5]\\d$");
    // The http-only pattern of URLs reads as a note, not a regular expression.
    expect(fieldRow(container.querySelector<HTMLElement>("#link-2")!.closest("section")!, "url").cells[3]!.textContent).toBe("http or https only");
  });

  it("gives blocks with the same type their own sections", () => {
    const schema = reviewRequestJsonSchema();
    const blocks = blockSet(schema);
    const twin = (extra: string) => ({
      type: "object", properties: { type: { type: "string", const: "meter" }, [extra]: { type: "number" } }, required: ["type", extra], additionalProperties: false,
    });
    (blocks.oneOf as Node[]).push(twin("level"), twin("ratio"));
    const { container } = render(SchemaDocs, { schema });
    expect(fieldRow(container.querySelector<HTMLElement>("#block-meter")!, "level")).toBeTruthy();
    expect(fieldRow(container.querySelector<HTMLElement>("#block-meter-2")!, "ratio")).toBeTruthy();
    expect(within(container.querySelector<HTMLElement>("#blocks")!).getByRole("heading", { level: 3, name: "meter (2)" })).toBeTruthy();
  });

  it("links to the worked example's JSON and shows the blocks it uses", () => {
    const { container } = render(SchemaDocs, { schema: reviewRequestJsonSchema(), example: { request: exampleJson, url: "/assets/vite-week-test.json", name: "vite-week.json" } });
    const example = within(container.querySelector<HTMLElement>("#example")!);
    expect(example.getByRole("link", { name: /Open the example JSON/ }).getAttribute("href")).toBe("/assets/vite-week-test.json");
    expect(JSON.parse(container.querySelector("#example pre")!.textContent!)).toEqual(exampleJson);

    const used = example.getAllByRole("link").filter((a) => a.getAttribute("href")!.startsWith("#block-"));
    expect(used.map((a) => a.textContent)).toEqual(expect.arrayContaining(["text", "stats", "chart · bar", "table", "section"]));
    for (const link of used) expect(container.querySelector(link.getAttribute("href")!)).not.toBeNull();
  });

  it("ships the Vite week example as the default worked example", () => {
    expect(EXAMPLE.request).toEqual(exampleJson);
    expect(EXAMPLE.url).toMatch(/vite-week\.json$/);
    const { container } = render(SchemaDocs);
    expect(within(container.querySelector<HTMLElement>("#example")!).getByRole("link", { name: /Open the example JSON/ }).getAttribute("href")).toBe(EXAMPLE.url);
  });

  it("names chart and diagram blocks by kind when the schema has that kind", () => {
    const titles = describeSchema(reviewRequestJsonSchema()).blocks.map((block) => block.title);
    const request = { items: [{ report: { blocks: [
      { type: "chart", kind: "bar" }, { type: "section", blocks: [{ type: "diagram", kind: "sequence" }, { type: "chart", kind: "radar" }] },
    ] } }] };
    expect(blocksUsed(request, titles)).toEqual(["chart · bar", "section", "diagram · sequence", "chart"]);
  });
});

describe("schema route", () => {
  const client: ReviewClient = {
    listReviews: () => Promise.resolve([]),
    getReview: () => Promise.resolve(null),
    watch: () => () => {},
  };
  beforeEach(() => history.replaceState(null, "", "/"));

  it("parses /schema as the schema page and nothing beneath it", () => {
    expect(parseRoute(SCHEMA_PATH)).toEqual({ kind: "schema" });
    expect(parseRoute("/schema/")).toEqual({ kind: "unknown" });
    expect(parseRoute("/schema/x")).toEqual({ kind: "unknown" });
  });

  it("opens the schema page at /schema and from the sidebar", async () => {
    history.replaceState(null, "", "/r/sample-review");
    render(Shell, { client });
    // A reader scrolled down a review opens the schema page at its top.
    const pane = document.querySelector("main")!;
    let reset: unknown = null;
    pane.scrollTo = ((options: unknown) => { reset = options; }) as typeof pane.scrollTo;
    const link = screen.getByRole("link", { name: "Report schema" });
    expect(link.getAttribute("href")).toBe(SCHEMA_PATH);
    expect(link.getAttribute("aria-current")).toBeNull();
    await fireEvent.click(link);
    expect(location.pathname).toBe(SCHEMA_PATH);
    expect(reset).toEqual({ top: 0 });
    expect(await screen.findByRole("heading", { level: 1, name: "Report schema" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Report schema" }).getAttribute("aria-current")).toBe("page");
    cleanup();

    history.replaceState(null, "", `${SCHEMA_PATH}#example`);
    render(Shell, { client });
    expect(screen.getByRole("heading", { level: 1, name: "Report schema" })).toBeTruthy();
    // Opening the page again from a section goes back to its top.
    const main = document.querySelector("main")!;
    let scrolled: unknown = null;
    main.scrollTo = ((options: unknown) => { scrolled = options; }) as typeof main.scrollTo;
    await fireEvent.click(screen.getByRole("link", { name: "Report schema" }));
    expect(location.pathname + location.hash).toBe(SCHEMA_PATH);
    expect(scrolled).toEqual({ top: 0 });
  });
});
