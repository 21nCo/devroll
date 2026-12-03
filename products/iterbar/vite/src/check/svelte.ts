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

/**
 * One occurrence of a name: binding it (`import`, `declaration`, `binding`), writing it as a component tag, being the
 * whole variants attribute of a `Variants` element, reading nothing at runtime (`erased`), or reading it. `node` is the
 * identifier or the markup node that holds the name as text; a tag keeps its dotted name, a tag or read the member it
 * reads (`x.member`), and a declaration its object literal when it is an unexported `const` of a script's top level.
 */
interface Occurrence {
  readonly kind: "import" | "declaration" | "binding" | "tag" | "variants-value" | "erased" | "read";
  readonly start: number;
  readonly node: Node;
  readonly tag?: string;
  readonly member?: string;
  readonly constant?: Node | null;
}

/** Where the compiler erases every identifier below: a type. */
const TYPE_ROOTS = new Set(["TSTypeAnnotation", "TSTypeAliasDeclaration", "TSInterfaceDeclaration", "TSTypeParameterDeclaration",
  "TSTypeParameterInstantiation", "TSDeclareFunction"]);
/** Assertions whose `typeAnnotation` is a type: `x as T`, `x satisfies T`, `<T>x`. */
const ASSERTIONS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion"]);
/** Nodes whose non-computed `key` names a property or member rather than reading a variable. */
const KEYED = new Set(["Property", "PropertyDefinition", "AccessorProperty", "MethodDefinition", "TSPropertySignature"]);
const LABELLED = new Set(["LabeledStatement", "BreakStatement", "ContinueStatement"]);
/** Pattern nodes, through which a binding position stays one. */
const PATTERNS = new Set(["ObjectPattern", "ArrayPattern", "RestElement", "AssignmentPattern", "Property", "TSParameterProperty"]);
/** The fields that bind names, in the scripts and the markup. */
const BINDS: Readonly<Record<string, readonly string[]>> = {
  VariableDeclarator: ["id"], FunctionDeclaration: ["id", "params"], FunctionExpression: ["id", "params"], ArrowFunctionExpression: ["params"],
  ClassDeclaration: ["id"], ClassExpression: ["id"], CatchClause: ["param"], TSImportEqualsDeclaration: ["id"], TSEnumDeclaration: ["id"],
  TSModuleDeclaration: ["id"], EachBlock: ["context"], AwaitBlock: ["value", "error"], SnippetBlock: ["expression", "parameters"],
  LetDirective: ["expression"],
};
/** Directives that read the variable their name spells: `use:action`, `transition:fn`, `animate:fn`. */
const NAMED_READS = new Set(["UseDirective", "TransitionDirective", "AnimateDirective"]);

/**
 * Every occurrence of every name in the scripts and the markup, in one walk that keeps each node's ancestors. An
 * identifier reads its name unless it sits in one of a closed list of places that read nothing: a non-computed key, a
 * non-computed member property, a label, an imported or exported alias, the local of a type-only or `export … from`
 * specifier, or anything inside a type. `isElement` says which components are `Variants` elements.
 */
function collectOccurrences(ast: AST.Root, isElement: (node: Node) => boolean, onNode: (node: Node) => void): Map<string, Occurrence[]> {
  const byName = new Map<string, Occurrence[]>();
  const add = (name: string, occurrence: Occurrence) => byName.set(name, [...(byName.get(name) ?? []), occurrence]);
  const values = new Set<Node>();
  const stack: { node: Node; field: string }[] = [];
  const seen = new Set<object>();
  const identifier = (node: Node, inType: boolean, binding: boolean): Occurrence => {
    const [parent, grand, great] = [stack.at(-1), stack.at(-2), stack.at(-3)];
    const at = { start: Number(node.start), node };
    const up = parent?.node;
    if (inType || (up && KEYED.has(up.type) && parent!.field === "key" && !up.computed)
      || (up?.type === "MemberExpression" && parent!.field === "property" && !up.computed)
      || (up && LABELLED.has(up.type) && parent!.field === "label") || parent?.field === "imported" || parent?.field === "exported"
      || (up?.type === "ExportSpecifier" && grand !== undefined && (grand.node.source != null || typeOnly(grand.node, up)))) {
      return { ...at, kind: "erased" };
    }
    if (up?.type.startsWith("Import") && parent!.field === "local") return { ...at, kind: "import" };
    if (binding && up?.type === "VariableDeclarator") {
      const init = isNode(up.init) ? unwrapExpression(up.init) : null;
      const constant = grand?.node.kind === "const" && great?.node.type === "Program" && init?.type === "ObjectExpression" ? init : null;
      return { ...at, kind: "declaration", constant };
    }
    if (binding) return { ...at, kind: "binding" };
    if (values.has(node)) return { ...at, kind: "variants-value" };
    const member = up?.type === "MemberExpression" && parent!.field === "object" && !up.computed ? (up.property as Node).name : undefined;
    return { ...at, kind: "read", member: typeof member === "string" ? member : undefined };
  };
  const visit = (value: unknown, inType: boolean, binding: boolean): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, inType, binding);
      return;
    }
    if (!isNode(value) || seen.has(value)) return;
    const node = value;
    seen.add(node);
    const parent = stack.at(-1);
    const typed = inType || TYPE_ROOTS.has(node.type) || (node.type === "TSModuleDeclaration" && node.declare === true)
      || (parent !== undefined && ASSERTIONS.has(parent.node.type) && parent.field === "typeAnnotation");
    onNode(node);
    const text = typeof node.name === "string" ? node.name : "";
    if (node.type === "Identifier") add(text, identifier(node, typed, binding));
    else if (node.type === "Component") {
      const [root = "", member] = text.split(".");
      add(root, { kind: "tag", start: Number(node.start), node, tag: text, member });
      if (isElement(node)) {
        for (const attribute of (node as unknown as AST.Component).attributes) {
          if (attribute.type !== "Attribute" || (attribute.name !== "variants" && attribute.name !== "versions")) continue;
          const variants = attributeValue(attribute);
          if (variants !== null && variants !== "text" && variants.type === "Identifier") values.add(variants);
        }
      }
    } else if (NAMED_READS.has(node.type)) add(text.split(".")[0]!, { kind: "read", start: Number(node.start), node });
    else if (node.type === "LetDirective" && !isNode(node.expression)) add(text, { kind: "binding", start: Number(node.start), node });
    else if (node.type === "EachBlock" && typeof node.index === "string") add(node.index, { kind: "binding", start: Number(node.start), node });
    const pattern = binding && PATTERNS.has(node.type);
    for (const [field, child] of Object.entries(node)) {
      if (field === "loc" || field === "metadata" || field === "parent") continue;
      // An alias that is the local itself (`{ name }`, `import { name }`, `export { name }`) is visited as the local.
      if ((field === "key" && node.shorthand === true) || ((field === "imported" || field === "exported") && child === node.local)) continue;
      const binds = (pattern && !(node.type === "AssignmentPattern" && field === "right") && field !== "key")
        || (BINDS[node.type]?.includes(field) ?? false);
      stack.push({ node, field });
      visit(child, typed, binds);
      stack.pop();
    }
  };
  visit([ast.module, ast.instance, ast.fragment], false, false);
  return byName;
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
 * script of a component, with offsets in the module's own code. Null when it does not parse. A closing script tag
 * in the source fails closed unless the module has an erased type re-export and only static or erased statements.
 */
export function svelteScriptVariants(parser: SvelteParser, code: string, filename: string, typescript: boolean): Found[] | null {
  const open = `<script module${typescript ? ' lang="ts"' : ""}>`;
  const close = code.search(/<\/script/i);
  if (close >= 0) {
    if (typescript) {
      // Svelte finds the closing tag before parsing JavaScript. Change its case in the parser input so the
      // whole module is parsed. This preserves token boundaries and cannot change a package name we match.
      const escaped = code.replace(/<\/script(?=\s*>)/g, "</scripT");
      const ast = parseComponent(parser, `${open}${escaped}</script>`, filename);
      if (ast && hasStaticTypeReexports(ast)) return [];
    }
    return [{ start: close, slot: null, variants: { reason: "the module's code contains </script>, so its Variants cannot be checked" } }];
  }
  const found = svelteVariants(parser, `${open}${code}</script>`, filename);
  return found?.map((usage) => ({ ...usage, start: Math.max(0, usage.start - open.length) })) ?? null;
}

/**
 * The `Variants` uses of a script module as the build left it, read with {@link svelteVariants}'s rules from the build's
 * own parse of its code (Rollup's ESTree program), so nothing parses that code again. Null when there is no program.
 */
export function builtScriptVariants(program: unknown, code: string): Found[] | null {
  if (!isNode(program) || program.type !== "Program") return null;
  const module = { type: "Script", context: "module", content: program, attributes: [], start: 0, end: code.length };
  return variantsIn({ module, instance: null, fragment: { type: "Fragment", nodes: [] } } as unknown as AST.Root, code);
}

/** Whether an export of `@iterbar/svelte` or of a local name is erased as a type: `export type { … }`, `{ type … }`. */
function typeOnly(declaration: Node, specifier: Node | null): boolean {
  return declaration.exportKind === "type" || specifier?.exportKind === "type";
}

function erasedExport(statement: Node): boolean {
  // A value export with inline type specifiers can emit an empty runtime edge in verbatim module syntax.
  return (statement.type === "ExportNamedDeclaration" || statement.type === "ExportAllDeclaration") && typeOnly(statement, null);
}

function staticConstant(declaration: Node): boolean {
  if (!isNode(declaration.id) || declaration.id.type !== "Identifier" || !isNode(declaration.init)) return false;
  const value = unwrapExpression(declaration.init);
  return literalString(value) !== null ||
    (value.type === "Literal" && (value.value === null || typeof value.value === "number" ||
      typeof value.value === "boolean" || typeof value.value === "bigint"));
}

/** Proves the exception without interpreting runtime code, which can load the package through arbitrary aliases. */
function hasStaticTypeReexports(ast: AST.Root): boolean {
  let reexportsPackage = false;
  for (const statement of (ast.module?.content.body ?? []) as unknown as Node[]) {
    if (erasedExport(statement)) {
      reexportsPackage ||= isNode(statement.source) && literalString(statement.source) === SVELTE_PACKAGE;
      continue;
    }
    if (statement.type === "ImportDeclaration" && statement.importKind === "type") continue;
    const exported = statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration";
    const declaration = exported && isNode(statement.declaration) ? statement.declaration : statement;
    const ambient = declaration.declare === true &&
      ["VariableDeclaration", "ClassDeclaration", "TSModuleDeclaration", "TSEnumDeclaration"].includes(declaration.type);
    if (declaration.type === "TSTypeAliasDeclaration" || declaration.type === "TSInterfaceDeclaration" ||
      declaration.type === "TSDeclareFunction" || declaration.type === "EmptyStatement" || ambient) continue;
    if (declaration.type === "ExpressionStatement" && literalString(declaration.expression as Node) !== null) continue;
    if (declaration.type === "VariableDeclaration" && declaration.kind === "const" &&
      (declaration.declarations as Node[]).every(staticConstant)) continue;
    return false;
  }
  return reexportsPackage;
}

/**
 * The `Variants` uses of a Svelte component, as the Svelte compiler's parser reads it: every `<Variants>` element with
 * the variants its attributes spell out, and every other use of `Variants` (`<svelte:component this={Variants}>`, a
 * script that passes it on, re-exports it or loads the package at runtime) as one whose variants cannot be read. Only
 * type-only uses, which the compiler erases, are ignored. Null when the component does not parse; its build then fails
 * on it.
 */
export function svelteVariants(parser: SvelteParser, code: string, filename: string): Found[] | null {
  const ast = parseComponent(parser, code, filename);
  return ast === null ? null : variantsIn(ast, code);
}

function parseComponent(parser: SvelteParser, code: string, filename: string): AST.Root | null {
  try {
    return parser.parse(code, { filename, modern: true });
  } catch {
    return null;
  }
}

/** {@link svelteVariants} of a parsed component (or of a script module as its module script) and its code. */
function variantsIn(ast: AST.Root, code: string): Found[] {
  const found: Found[] = [];
  const named = new Set<string>();
  const namespaces = new Set<string>();
  /** The import specifiers of `@iterbar/svelte`'s Variants and namespace: their own bindings. */
  const own = new Set<Node>();
  let readsPackage = false;
  const statements = [ast.module, ast.instance].flatMap((script) => (script?.content.body ?? []) as unknown as Node[]);
  for (const statement of statements) {
    if (!isNode(statement.source) || statement.source.value !== SVELTE_PACKAGE) continue;
    readsPackage = true;
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      for (const specifier of statement.specifiers as Node[]) {
        const local = specifier.local as Node;
        if (specifier.type === "ImportSpecifier") {
          const imported = specifier.imported as Node;
          if ((imported.name ?? imported.value) !== "Variants" || specifier.importKind === "type") continue;
          named.add(String(local.name));
        } else namespaces.add(String(local.name));
        own.add(local);
      }
    } else if (!typeOnly(statement, null) && (statement.type === "ExportAllDeclaration" || (statement.type === "ExportNamedDeclaration"
      && (statement.specifiers as Node[]).some((specifier) => !typeOnly(statement, specifier)
        && ((specifier.local as Node).name ?? (specifier.local as Node).value) === "Variants")))) {
      found.push({ start: Number(statement.start), slot: null, variants: { reason: "Variants is re-exported, so its elements elsewhere cannot be checked" } });
    }
  }

  const isVariantsName = (name: string) => named.has(name) || [...namespaces].some((namespace) => name === `${namespace}.Variants`);
  const elements: AST.Component[] = [];
  const occurrences = collectOccurrences(ast, (node) => isVariantsName(String(node.name)) && elements.push(node as unknown as AST.Component) > 0, (node) => {
    // A runtime load of the package, which the analysis cannot follow.
    if (!loadsPackage(node)) return;
    readsPackage = true;
    found.push({ start: Number(node.start), slot: null, variants: { reason: `${SVELTE_PACKAGE} is loaded at runtime, so its Variants cannot be checked` } });
  });
  // A component that names the package but whose scripts the parser did not read (a preprocessor language) fails closed.
  if (!readsPackage && code.includes(SVELTE_PACKAGE)) {
    return [{ start: 0, slot: null, variants: { reason: `the component mentions ${SVELTE_PACKAGE} but its imports could not be read` } }];
  }

  // A constant's variants are read only when it is the one top-level `const` of its name, not exported, and nothing
  // else binds or reads that name anywhere (over-inclusion: another scope's binding of the name counts too).
  const constantVariants = (identifier: Node): StaticVariants => {
    const uses = (occurrences.get(String(identifier.name)) ?? []).filter((occurrence) => occurrence.kind !== "erased");
    const declarations = uses.filter((occurrence) => occurrence.kind === "declaration");
    const constant = declarations.length === 1 ? declarations[0]!.constant : null;
    if (!constant || !uses.every((occurrence) => occurrence.kind === "declaration" || occurrence.kind === "variants-value")) {
      return { reason: dynamicReason(identifier) };
    }
    return objectVariants(constant);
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

  // Every other occurrence of Variants or of a namespace's Variants (a read, an export, another binding of the name) is
  // a use the analysis cannot follow. Only the package's own imports, erased places, the elements themselves and a
  // namespace's other members are not.
  for (const name of [...named, ...namespaces]) {
    for (const occurrence of occurrences.get(name) ?? []) {
      if (occurrence.kind === "erased" || (occurrence.kind === "import" && own.has(occurrence.node))) continue;
      if (occurrence.kind === "tag" && isVariantsName(occurrence.tag!)) continue;
      if (namespaces.has(name) && occurrence.member !== undefined && occurrence.member !== "Variants") continue;
      found.push({ start: occurrence.start, slot: null, variants: { reason: "Variants is used other than as an element" } });
    }
  }
  return found;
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
