import type { AST } from "svelte/compiler";
import { dynamicReason, lastIndex, literalString, objectVariants, unwrapExpression, type Node, type StaticVariants, type VariantsUsage } from "./usage.js";

/** The package whose `Variants` the Svelte analysis looks for. */
export const SVELTE_PACKAGE = "@iterbar/svelte";

/** The part of `svelte/compiler` the analysis uses, loaded from the app's own Svelte. */
export interface SvelteParser {
  readonly parse: (source: string, options: { filename?: string; modern: true }) => AST.Root;
}

/** A usage before it is given its file: its offset in the component, slot and variants. */
interface Found {
  readonly start: number;
  readonly slot: string | null;
  readonly variants: StaticVariants;
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

/** Every node below `root`, each with its parent and the field it sits in. */
function walk(root: unknown, visit: (node: Node, parent: Node | null, field: string | null) => void): void {
  const pending: { value: unknown; parent: Node | null; field: string | null }[] = [{ value: root, parent: null, field: null }];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const { value, parent, field } = pending.pop()!;
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) pending.push({ value: item, parent, field });
      continue;
    }
    const node = isNode(value) ? value : null;
    if (node) visit(node, parent, field);
    for (const [key, child] of Object.entries(value)) {
      if (key === "loc" || key === "metadata" || key === "parent") continue;
      pending.push({ value: child, parent: node ?? parent, field: node ? key : field });
    }
  }
}

const TYPE_ONLY = new Set(["TSTypeReference", "TSTypeQuery", "TSQualifiedName", "TSTypeAliasDeclaration", "TSInterfaceDeclaration",
  "TSPropertySignature", "TSMethodSignature", "TSTypeParameter", "TSImportType"]);

/** Whether an identifier at this place reads a variable: not a property name, an object key or a label. */
function isReference(parent: Node | null, field: string | null): boolean {
  if (!parent) return true;
  if ((parent.type === "MemberExpression") && field === "property" && !parent.computed) return false;
  if (parent.type === "Property" && field === "key" && !parent.computed && !parent.shorthand) return false;
  // Only a type reads nothing at runtime; any other TypeScript node around an identifier may (`Variants<T>`, `Variants!`).
  if (TYPE_ONLY.has(parent.type)) return false;
  return !["LabeledStatement", "BreakStatement", "ContinueStatement", "ImportSpecifier", "ImportDefaultSpecifier",
    "ImportNamespaceSpecifier", "ExportSpecifier", "MethodDefinition", "PropertyDefinition"].includes(parent.type);
}

function attributeValue(attribute: AST.Attribute): Node | "text" | null {
  const value = attribute.value as unknown;
  if (isNode(value) && value.type === "ExpressionTag" && isNode(value.expression)) return value.expression;
  if (Array.isArray(value)) {
    if (value.length === 1 && isNode(value[0]) && value[0].type === "ExpressionTag" && isNode(value[0].expression)) return value[0].expression;
    return "text";
  }
  return null;
}

/**
 * The `Variants` uses of a Svelte component, as the Svelte compiler's parser reads it: every `<Variants>` element with
 * the variants its attributes spell out, and every other use of `Variants` (`<svelte:component this={Variants}>`, a
 * script that passes it on or re-exports it) as one whose variants cannot be read. Null when the component does not
 * parse; its build then fails on it.
 */
export function svelteVariants(parser: SvelteParser, code: string, filename: string): Found[] | null {
  let ast: AST.Root;
  try {
    ast = parser.parse(code, { filename, modern: true });
  } catch {
    return null;
  }
  const found: Found[] = [];
  const named = new Set<string>();
  const namespaces = new Set<string>();
  let imports = false;
  for (const script of [ast.module, ast.instance]) {
    for (const statement of (script?.content.body ?? []) as unknown as Node[]) {
      const source = isNode(statement.source) ? statement.source.value : null;
      if (source !== SVELTE_PACKAGE) continue;
      if (statement.type === "ImportDeclaration") {
        imports = true;
        if (statement.importKind === "type") continue;
        for (const specifier of statement.specifiers as Node[]) {
          const local = String((specifier.local as Node).name);
          if (specifier.type === "ImportSpecifier") {
            const imported = specifier.imported as Node;
            if ((imported.name ?? imported.value) === "Variants" && specifier.importKind !== "type") named.add(local);
          } else namespaces.add(local);
        }
      } else if (statement.type === "ExportAllDeclaration" || (statement.type === "ExportNamedDeclaration"
        && (statement.specifiers as Node[]).some((specifier) => (specifier.local as Node).name === "Variants"))) {
        found.push({ start: Number(statement.start), slot: null, variants: { reason: "Variants is re-exported, so its elements elsewhere cannot be checked" } });
      }
    }
  }
  // A component that names the package but whose scripts the parser did not read (a preprocessor language) fails closed.
  if (!imports && code.includes(SVELTE_PACKAGE)) {
    return [{ start: 0, slot: null, variants: { reason: `the component mentions ${SVELTE_PACKAGE} but its imports could not be read` } }];
  }
  if (named.size === 0 && namespaces.size === 0) return found;

  const isVariantsName = (name: string) => named.has(name) || [...namespaces].some((namespace) => name === `${namespace}.Variants`);
  const elements: AST.Component[] = [];
  /** Identifiers that are a `Variants` element's variants attribute, which a constant may be read through. */
  const allowed = new Set<Node>();
  walk(ast.fragment, (node) => {
    if (node.type !== "Component" || !isVariantsName(String(node.name))) return;
    elements.push(node as unknown as AST.Component);
    for (const attribute of (node as unknown as AST.Component).attributes) {
      if (attribute.type !== "Attribute" || (attribute.name !== "variants" && attribute.name !== "versions")) continue;
      const value = attributeValue(attribute);
      if (value !== null && value !== "text" && value.type === "Identifier") allowed.add(value);
    }
  });

  // Every read of each identifier, in the scripts and the markup, to find other uses of Variants and of each constant.
  const references = new Map<string, Node[]>();
  /** Each name's declarator, or null for a name declared more than once (which the analysis does not tell apart). */
  const declared = new Map<string, Node | null>();
  walk([ast.module, ast.instance, ast.fragment], (node, parent, field) => {
    if (node.type === "VariableDeclarator" && isNode(node.id) && node.id.type === "Identifier") {
      const name = String(node.id.name);
      declared.set(name, declared.has(name) ? null : node);
    }
    if (node.type !== "Identifier" || !isReference(parent, field)) return;
    if (parent?.type === "VariableDeclarator" && field === "id") return;
    const list = references.get(String(node.name)) ?? [];
    list.push(node);
    references.set(String(node.name), list);
  });

  const constantVariants = (identifier: Node): StaticVariants => {
    const name = String(identifier.name);
    const declarator = declared.get(name) ?? null;
    const declaration = declarator ? findDeclaration(ast, declarator) : null;
    const init = isNode(declarator?.init) ? unwrapExpression(declarator.init) : null;
    const onlyHere = (references.get(name) ?? []).every((reference) => allowed.has(reference));
    if (declaration?.kind !== "const" || init?.type !== "ObjectExpression" || !onlyHere) return { reason: dynamicReason(identifier) };
    return objectVariants(init);
  };

  for (const element of elements) {
    const attributes = element.attributes;
    let index = attributes.findIndex((attribute) => attribute.type === "Attribute" && attribute.name === "variants");
    if (index === -1) index = attributes.findIndex((attribute) => attribute.type === "Attribute" && attribute.name === "versions");
    const lastDynamic = lastIndex(attributes, (attribute) => attribute.type === "SpreadAttribute"
      || (attribute.type === "BindDirective" && (attribute.name === "variants" || attribute.name === "versions")));
    const slotAttribute = attributes.find((attribute) => attribute.type === "Attribute" && attribute.name === "slot") as AST.Attribute | undefined;
    const slotValue = slotAttribute ? attributeValue(slotAttribute) : null;
    const slot = Array.isArray(slotAttribute?.value) && slotAttribute.value.length === 1 && slotAttribute.value[0]!.type === "Text"
      ? slotAttribute.value[0]!.data
      : slotValue !== null && slotValue !== "text" ? literalString(slotValue) : null;
    let variants: StaticVariants;
    if (index === -1) variants = { reason: lastDynamic === -1 ? "the element has no variants attribute" : "the variants come from spread props" };
    else if (lastDynamic > index || (lastDynamic !== -1 && (attributes[index] as AST.Attribute).name === "versions")) {
      variants = { reason: "spread props may replace the variants" };
    } else {
      const value = attributeValue(attributes[index] as AST.Attribute);
      const expression = value === null || value === "text" ? null : unwrapExpression(value);
      if (expression === null) variants = { reason: "the variants attribute is not an object" };
      else if (expression.type === "ObjectExpression") variants = objectVariants(expression);
      else if (expression.type === "Identifier") variants = constantVariants(expression);
      else variants = { reason: dynamicReason(expression) };
    }
    found.push({ start: element.start, slot, variants });
  }

  // Variants, or a namespace's Variants, read as a value rather than written as an element.
  for (const name of [...named, ...namespaces]) {
    for (const reference of references.get(name) ?? []) {
      if (namespaces.has(name) && !readsVariants(ast, reference)) continue;
      found.push({ start: Number(reference.start), slot: null, variants: { reason: "Variants is used other than as an element" } });
    }
  }
  return found;
}

/** The declaration (`const`, `let`) a declarator belongs to. */
function findDeclaration(ast: AST.Root, declarator: Node): Node | null {
  let result: Node | null = null;
  walk([ast.module, ast.instance, ast.fragment], (node) => {
    if (node.type === "VariableDeclaration" && (node.declarations as unknown[]).includes(declarator)) result = node;
  });
  return result;
}

/** Whether a namespace identifier is read as `namespace.Variants`, or on its own (which may reach Variants). */
function readsVariants(ast: AST.Root, reference: Node): boolean {
  let parent: Node | null = null;
  walk([ast.module, ast.instance, ast.fragment], (node, at, field) => {
    if (node === reference && field === "object" && at?.type === "MemberExpression") parent = at;
  });
  const member = parent as Node | null;
  if (!member || member.computed) return true;
  return (member.property as Node).name === "Variants";
}

/** Usages with their file, line and column, counting as the Svelte compiler does (UTF-16 code units). */
export function svelteUsages(found: readonly Found[], code: string, file: string): VariantsUsage[] {
  return found.map(({ start, slot, variants }) => {
    const before = code.slice(0, start);
    const line = before.split("\n").length;
    const column = start - (before.lastIndexOf("\n") + 1) + 1;
    return {
      file, line, column, framework: "svelte", slot,
      variants: "variants" in variants ? variants.variants : null,
      reason: "reason" in variants ? variants.reason : null,
    };
  });
}
