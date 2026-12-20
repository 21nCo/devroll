// Reads the exported JSON Schema of `diffpanel.review/1` into the sections of the schema docs page. Everything the
// page lists comes from the schema, so a field added to the validator shows up without a page change.

type Node = Record<string, unknown>;

/** A piece of a field's type. Parts with an href link to another section of the page. */
export interface TypePart {
  text: string;
  href?: string;
}

export interface FieldDoc {
  /** Dotted path from the shape, with `[]` for array elements, for example `series[].label`. */
  path: string;
  type: TypePart[];
  required: boolean;
  /** Constraints JSON Schema states beside the type, such as array lengths. */
  notes: string[];
  /** The regular expression a string must match, when the schema sets one. */
  pattern?: string;
  /** The variant a field belongs to when its parent is one of several shapes, for example `type: "code"`. */
  when?: string;
}

export interface ShapeDoc {
  /** The anchor of the shape on the page. */
  id: string;
  title: string;
  fields: FieldDoc[];
}

export interface SchemaDocs {
  request: ShapeDoc;
  items: ShapeDoc[];
  bundle: ShapeDoc | null;
  /** The shapes a Link may take: one of them per link. */
  link: ShapeDoc[];
  blocks: ShapeDoc[];
}

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
const nodes = (value: unknown): Node[] => (Array.isArray(value) ? value.filter(isNode) : []);
const props = (node: Node): [string, Node][] => (isNode(node.properties) ? Object.entries(node.properties).filter((entry): entry is [string, Node] => isNode(entry[1])) : []);
const requiredOf = (node: Node): string[] => (Array.isArray(node.required) ? node.required.filter((name): name is string => typeof name === "string") : []);
const alternatives = (node: Node): Node[] | null => (Array.isArray(node.oneOf) ? nodes(node.oneOf) : Array.isArray(node.anyOf) ? nodes(node.anyOf) : null);
/** `{ not: {} }` marks a field a shape refuses, such as `actions` on a report item. */
const forbidden = (node: Node) => isNode(node.not) && Object.keys(node.not).length === 0 && Object.keys(node).length === 1;
const constOf = (node: Node | undefined): string | undefined => (node && typeof node.const === "string" ? node.const : undefined);
const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const HTTP_ONLY = /\[Hh\]\[Tt\]\[Tt\]\[Pp\]\[Ss\]\?/;
// Integers carry the safe-integer bound; it says nothing to a reader.
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** A Link is a choice between an item reference (`to`) and a web address (`url`). */
function isLink(node: Node): boolean {
  const choices = alternatives(node);
  if (choices?.length !== 2) return false;
  const hasShape = (choice: Node, required: string, names: string[]) => {
    const properties = choice.properties;
    const requiredKeys = requiredOf(choice);
    return choice.type === "object" && choice.additionalProperties === false && isNode(properties) &&
      requiredKeys.length === 1 && requiredKeys[0] === required && Object.keys(properties).length === names.length &&
      names.every((name) => {
        const property = properties[name];
        return isNode(property) && property.type === "string" && (name !== "url" || property.format === "uri");
      });
  };
  return choices.some((choice) => hasShape(choice, "to", ["to", "at"])) &&
    choices.some((choice) => hasShape(choice, "url", ["url"]));
}

function findNode(root: unknown, test: (node: Node) => boolean): Node | null {
  const queue: unknown[] = [root];
  const seen = new Set<unknown>();
  while (queue.length) {
    const next = queue.shift();
    if (Array.isArray(next)) {
      queue.push(...next);
      continue;
    }
    if (!isNode(next) || seen.has(next)) continue;
    seen.add(next);
    if (test(next)) return next;
    queue.push(...Object.values(next));
  }
  return null;
}

/** Shows an object's fields as `{ to, at? }`, optional ones marked. */
function braces(node: Node): string {
  const required = requiredOf(node);
  return `{ ${props(node).filter(([, sub]) => !forbidden(sub)).map(([name]) => (required.includes(name) ? name : `${name}?`)).join(", ")} }`;
}

export function describeSchema(schema: Record<string, unknown>): SchemaDocs {
  const root: Node = schema;
  const defs: Node = isNode(root.$defs) ? root.$defs : {};
  const deref = (node: Node): Node => {
    const ref = node.$ref;
    if (typeof ref !== "string" || !ref.startsWith("#/$defs/")) return node;
    const target = defs[decodeURIComponent(ref.slice("#/$defs/".length))];
    return isNode(target) ? target : node;
  };
  /** Flattens nested choices (a chart is one of its kinds, an evidence block one of its types) into the shapes. */
  const flatten = (node: Node): Node[] => {
    const resolved = deref(node);
    const choices = alternatives(resolved);
    return choices ? choices.flatMap(flatten) : [resolved];
  };

  // Shapes with a section of their own. Fields of these types link to the section instead of repeating it.
  const named = new Map<string, TypePart>();
  // The pattern a field's string must match, keyed by the field's notes while its type is read.
  const patterns = new WeakMap<string[], string>();
  const key = (node: Node) => JSON.stringify(node);

  const rootItems = isNode(root.properties) && isNode((root.properties as Node).items) ? (root.properties as Node).items as Node : {};
  const itemNode = isNode(rootItems.items) ? rootItems.items : {};
  const itemVariants = flatten(itemNode).filter((variant) => isNode(variant.properties));
  const itemTitles = itemVariants.map((variant, index) => {
    const type = constOf(props(variant).find(([name]) => name === "type")?.[1]);
    return type ? `${type[0]!.toUpperCase()}${type.slice(1)} item` : `Item shape ${index + 1}`;
  });
  unique(itemTitles);
  itemVariants.forEach((variant, index) => named.set(key(variant), { text: itemTitles[index]!, href: `#${slug(`item-${itemTitles[index]}`)}` }));

  // The block set is what a report's blocks hold. Look it up through the report item, so it does not rest on a
  // generated definition name.
  let blockSet: Node | null = null;
  for (const variant of itemVariants) {
    const report = props(variant).find(([name]) => name === "report")?.[1];
    const blocks = report && props(report).find(([name]) => name === "blocks")?.[1];
    if (blocks && isNode(blocks.items)) blockSet = deref(blocks.items);
  }
  const blockVariants = blockSet ? flatten(blockSet).filter((variant) => isNode(variant.properties)) : [];
  const blockTitles = blockVariants.map((variant, index) => {
    const fields = props(variant);
    const type = constOf(fields.find(([name]) => name === "type")?.[1]) ?? `block ${index + 1}`;
    const kind = constOf(fields.find(([name]) => name === "kind")?.[1]);
    return kind ? `${type} · ${kind}` : type;
  });
  unique(blockTitles);
  blockVariants.forEach((variant, index) => named.set(key(variant), { text: blockTitles[index]!, href: `#${slug(`block-${blockTitles[index]}`)}` }));

  const bundleNode = isNode(root.properties) && isNode((root.properties as Node).bundle) ? (root.properties as Node).bundle as Node : null;
  if (bundleNode) named.set(key(bundleNode), { text: "Bundle", href: "#bundle" });
  const linkNode = findNode(root, isLink);

  function typeParts(node: Node, path: string, out: FieldDoc[], notes: string[], when?: string): TypePart[] {
    if (blockSet && deref(node) === blockSet) return [{ text: "block", href: "#blocks" }];
    node = deref(node);
    const known = named.get(key(node));
    if (known) return [known];
    if (isLink(node)) return [{ text: "Link", href: "#link" }];
    const choices = alternatives(node);
    if (choices) {
      const shapes = choices.flatMap(flatten);
      if (shapes.every((shape) => named.has(key(shape)))) return join(shapes.map((shape) => [named.get(key(shape))!]), " | ");
      if (shapes.every((shape) => named.has(key(shape)) || isNode(shape.properties))) {
        // Shapes with a section link to it; the others, such as screenshots on a decision item, are listed here.
        return join(shapes.map((shape, index) => {
          const known = named.get(key(shape));
          if (known) return [known];
          const tag = props(shape).find(([, sub]) => constOf(sub) !== undefined);
          const label = tag ? `${tag[0]}: ${JSON.stringify(constOf(tag[1]))}` : `shape ${index + 1}`;
          fields(shape, `${path}.`, out, label);
          return [{ text: braces(shape) }];
        }), " | ");
      }
      return join(shapes.map((shape) => typeParts(shape, path, out, notes, when)), " | ");
    }
    if (node.const !== undefined) return [{ text: JSON.stringify(node.const) }];
    if (Array.isArray(node.enum)) return [{ text: node.enum.map((value) => JSON.stringify(value)).join(" | ") }];
    const type = node.type;
    if (type === "array") {
      const min = typeof node.minItems === "number" ? node.minItems : null;
      const max = typeof node.maxItems === "number" ? node.maxItems : null;
      if (min !== null && max !== null) notes.push(`${min} to ${max} entries`);
      else if (min !== null) notes.push(`at least ${min} ${min === 1 ? "entry" : "entries"}`);
      else if (max !== null) notes.push(`at most ${max} entries`);
      const inner = isNode(node.items) ? typeParts(node.items, `${path}[]`, out, notes, when) : [{ text: "any" }];
      const union = inner.length > 1 || inner.some((part) => part.text.includes(" | "));
      return union ? [{ text: "(" }, ...inner, { text: ")[]" }] : [...inner, { text: "[]" }];
    }
    if (type === "object") {
      if (isNode(node.properties)) {
        fields(node, `${path}.`, out, when);
        return [{ text: "object" }];
      }
      if (isNode(node.additionalProperties)) return [{ text: "map of " }, ...typeParts(node.additionalProperties, `${path}.*`, out, notes, when)];
      return [{ text: "object" }];
    }
    if (type === "string") {
      if (typeof node.pattern === "string" && !(node.format === "uri" && HTTP_ONLY.test(node.pattern))) patterns.set(notes, node.pattern);
      if (node.format === "date-time") return [{ text: "date-time string" }];
      if (node.format === "uri") {
        if (typeof node.pattern === "string" && HTTP_ONLY.test(node.pattern)) notes.push("http or https only");
        return [{ text: "URL" }];
      }
      if (typeof node.minLength === "number") notes.push(`at least ${node.minLength} characters`);
      if (typeof node.maxLength === "number") notes.push(`at most ${node.maxLength} characters`);
      return [{ text: "string" }];
    }
    if (type === "integer" || type === "number") {
      if (node.exclusiveMinimum === 0) notes.push("above 0");
      else if (typeof node.exclusiveMinimum === "number") notes.push(`above ${node.exclusiveMinimum}`);
      if (typeof node.minimum === "number") notes.push(`at least ${node.minimum}`);
      if (typeof node.maximum === "number" && node.maximum !== MAX_SAFE) notes.push(`at most ${node.maximum}`);
      if (typeof node.exclusiveMaximum === "number") notes.push(`below ${node.exclusiveMaximum}`);
      return [{ text: type }];
    }
    if (typeof type === "string") return [{ text: type }];
    if (Array.isArray(type)) return [{ text: type.join(" | ") }];
    return [{ text: "any" }];
  }

  function fields(node: Node, prefix: string, out: FieldDoc[], when?: string): void {
    const required = requiredOf(node);
    for (const [name, sub] of props(node)) {
      if (forbidden(sub)) continue;
      const field: FieldDoc = { path: `${prefix}${name}`, type: [], required: required.includes(name), notes: [], ...(when ? { when } : {}) };
      out.push(field);
      field.type = typeParts(sub, field.path, out, field.notes, when);
      const pattern = patterns.get(field.notes);
      if (pattern !== undefined) field.pattern = pattern;
    }
  }

  function shape(id: string, title: string, node: Node): ShapeDoc {
    // A section's own shape is listed in full, not as a link to itself.
    const own = named.get(key(node));
    named.delete(key(node));
    const out: FieldDoc[] = [];
    fields(node, "", out);
    if (own) named.set(key(node), own);
    return { id, title, fields: out };
  }

  // The request's own fields stay short: items and bundle link to their sections below.
  const requestFields: FieldDoc[] = [];
  fields(root, "", requestFields);
  const items = itemVariants.map((variant, index) => shape(slug(`item-${itemTitles[index]}`), itemTitles[index]!, variant));
  const blocks = blockVariants.map((variant, index) => shape(slug(`block-${blockTitles[index]}`), blockTitles[index]!, variant));
  const bundle = bundleNode ? shape("bundle", "Bundle", bundleNode) : null;
  const link = linkNode
    ? (alternatives(linkNode) ?? []).map((variant, index) => shape(`link-${index + 1}`, braces(variant), variant))
    : [];
  return { request: { id: "request", title: "Request", fields: requestFields }, items, bundle, link, blocks };
}

/** Numbers repeated titles (and titles whose anchors collide), so every shape keeps its own section and anchor. */
function unique(titles: string[]): void {
  const taken = new Set<string>();
  titles.forEach((title, index) => {
    let next = title;
    for (let n = 2; taken.has(slug(next)); n += 1) next = `${title} (${n})`;
    taken.add(slug(next));
    titles[index] = next;
  });
}

function join(groups: TypePart[][], separator: string): TypePart[] {
  return groups.flatMap((group, index) => (index ? [{ text: separator }, ...group] : group));
}

/**
 * The blocks a request uses, in the order the reader meets them, through sections and columns. Each is named by
 * its block title (`chart · bar`) when `titles` has one for its kind, else by its type.
 */
export function blocksUsed(request: unknown, titles: readonly string[]): string[] {
  const used = new Set<string>();
  const visit = (value: unknown, inBlocks: boolean) => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, inBlocks);
      return;
    }
    if (!isNode(value)) return;
    if (inBlocks && typeof value.type === "string") {
      const kinded = typeof value.kind === "string" ? `${value.type} · ${value.kind}` : null;
      used.add(kinded && titles.includes(kinded) ? kinded : value.type);
    }
    for (const [name, child] of Object.entries(value)) visit(child, name === "blocks");
  };
  visit(request, false);
  return [...used];
}
