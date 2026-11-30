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

/** Nodes whose non-computed `key` names a property or a class member rather than reading a variable. */
const KEYED = new Set(["Property", "PropertyDefinition", "AccessorProperty", "MethodDefinition"]);
/** Nodes whose identifiers only name a label or an import binding, never read one. */
const NAMING = new Set(["LabeledStatement", "BreakStatement", "ContinueStatement", "ImportSpecifier", "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier"]);

/**
 * Whether an identifier at this place reads a variable. Every value position reads, including class field values,
 * static blocks, decorators and default parameters; only these places do not: a non-computed key of a property or
 * class member, a non-computed member property, a label, an import specifier, the exported alias of an export
 * specifier, and a type.
 */
function isReference(parent: Node | null, field: string | null): boolean {
  if (!parent) return true;
  if (parent.type === "MemberExpression" && field === "property" && !parent.computed) return false;
  // A shorthand `{ name }` reads `name`, whichever of its two fields the walk reaches.
  if (KEYED.has(parent.type) && field === "key" && !parent.computed && !parent.shorthand) return false;
  if (NAMING.has(parent.type)) return false;
  // Only a type reads nothing at runtime; any other TypeScript node around an identifier may (`Variants<T>`, `Variants!`).
  if (TYPE_ONLY.has(parent.type)) return false;
  // `export { name }` reads the local `name` (the parser gives both fields one node); an exported alias is no variable.
  if (parent.type === "ExportSpecifier") return field === "local" || parent.local === parent.exported;
  return true;
}

/** Whether a call or `import()` loads `@iterbar/svelte` at runtime: `import("@iterbar/svelte")`, `require(...)`. */
function loadsPackage(node: Node): boolean {
  if (node.type === "ImportExpression") return literalString(node.source as Node) === SVELTE_PACKAGE;
  if (node.type !== "CallExpression" || !Array.isArray(node.arguments)) return false;
  const callee = node.callee as Node;
  const named = (callee.type === "Identifier" && callee.name === "require") || callee.type === "Import";
  return named && literalString(node.arguments[0] as Node | undefined) === SVELTE_PACKAGE;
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
 * The `Variants` uses of a script module (`.js`, `.ts`, `.svelte.ts`) that names `@iterbar/svelte`, read as the module
 * script of a component, with offsets in the module's own code. Null when it does not parse.
 */
export function svelteScriptVariants(parser: SvelteParser, code: string, filename: string, typescript: boolean): Found[] | null {
  const open = `<script module${typescript ? ' lang="ts"' : ""}>`;
  const found = svelteVariants(parser, `${open}${code}</script>`, filename);
  return found?.map((usage) => ({ ...usage, start: Math.max(0, usage.start - open.length) })) ?? null;
}

/** Whether an export of `@iterbar/svelte` or of a local name is erased as a type: `export type { … }`, `{ type … }`. */
function typeOnly(declaration: Node, specifier: Node | null): boolean {
  return declaration.exportKind === "type" || specifier?.exportKind === "type";
}

/**
 * The `Variants` uses of a Svelte component, as the Svelte compiler's parser reads it: every `<Variants>` element with
 * the variants its attributes spell out, and every other use of `Variants` (`<svelte:component this={Variants}>`, a
 * script that passes it on, re-exports it or loads the package at runtime) as one whose variants cannot be read. Only
 * type-only uses, which the compiler erases, are ignored. Null when the component does not parse; its build then fails
 * on it.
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
  /** The identifiers of type-only exports and of `export … from`, which read no local variable. */
  const notReads = new Set<Node>();
  let readsPackage = false;
  const statements = [ast.module, ast.instance].flatMap((script) => (script?.content.body ?? []) as unknown as Node[]);
  for (const statement of statements) {
    const source = isNode(statement.source) ? statement.source.value : null;
    if (statement.type === "ExportNamedDeclaration") {
      for (const specifier of (statement.specifiers ?? []) as Node[]) {
        if (source !== null || typeOnly(statement, specifier)) notReads.add(specifier.local as Node);
      }
    }
    if (source !== SVELTE_PACKAGE) continue;
    readsPackage = true;
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      for (const specifier of statement.specifiers as Node[]) {
        const local = String((specifier.local as Node).name);
        if (specifier.type === "ImportSpecifier") {
          const imported = specifier.imported as Node;
          if ((imported.name ?? imported.value) === "Variants" && specifier.importKind !== "type") named.add(local);
        } else namespaces.add(local);
      }
    } else if (!typeOnly(statement, null) && (statement.type === "ExportAllDeclaration" || (statement.type === "ExportNamedDeclaration"
      && (statement.specifiers as Node[]).some((specifier) => !typeOnly(statement, specifier)
        && ((specifier.local as Node).name ?? (specifier.local as Node).value) === "Variants")))) {
      found.push({ start: Number(statement.start), slot: null, variants: { reason: "Variants is re-exported, so its elements elsewhere cannot be checked" } });
    }
  }
  // A runtime load of the package, which the analysis cannot follow.
  walk([ast.module, ast.instance, ast.fragment], (node) => {
    if (!loadsPackage(node)) return;
    readsPackage = true;
    found.push({ start: Number(node.start), slot: null, variants: { reason: `${SVELTE_PACKAGE} is loaded at runtime, so its Variants cannot be checked` } });
  });
  // A component that names the package but whose scripts the parser did not read (a preprocessor language) fails closed.
  if (!readsPackage && code.includes(SVELTE_PACKAGE)) {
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
  /** Names also bound without a declarator, by an import or the markup (`let:name`, an `{#each}` index). */
  const bound = new Set<string>();
  walk([ast.module, ast.instance, ast.fragment], (node, parent, field) => {
    if (node.type === "VariableDeclarator" && isNode(node.id) && node.id.type === "Identifier") {
      const name = String(node.id.name);
      declared.set(name, declared.has(name) ? null : node);
    }
    if (node.type === "ImportDeclaration") for (const specifier of node.specifiers as Node[]) bound.add(String((specifier.local as Node).name));
    if (node.type === "LetDirective") bound.add(String(node.name));
    if (node.type === "EachBlock" && typeof node.index === "string") bound.add(node.index);
    if (node.type !== "Identifier" || !isReference(parent, field) || notReads.has(node)) return;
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
    // Only a constant of a script's top level is the one the markup sees, and only when nothing else binds its name.
    if (declaration?.node.kind !== "const" || declaration.exported || !declaration.topLevel || bound.has(name)
      || init?.type !== "ObjectExpression" || !onlyHere) {
      return { reason: dynamicReason(identifier) };
    }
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

/**
 * The declaration (`const`, `let`) a declarator belongs to, whether it is exported (`export const`), and whether it is
 * at the top level of a script.
 */
function findDeclaration(ast: AST.Root, declarator: Node): { node: Node; exported: boolean; topLevel: boolean } | null {
  let result: { node: Node; exported: boolean; topLevel: boolean } | null = null;
  walk([ast.module, ast.instance, ast.fragment], (node, parent) => {
    if (node.type === "VariableDeclaration" && (node.declarations as unknown[]).includes(declarator)) {
      result = { node, exported: parent?.type === "ExportNamedDeclaration", topLevel: parent?.type === "Program" };
    }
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
