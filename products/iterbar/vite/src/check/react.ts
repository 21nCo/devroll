import type { NodePath, PluginObj, PluginPass, types as BabelTypes } from "@babel/core";
import { dynamicReason, lastIndex, literalString, objectVariants, unwrapExpression, type Node, type StaticVariants, type VariantsUsage } from "./usage.js";

/** The package whose `Variants` the React analysis looks for. */
export const REACT_PACKAGE = "@iterbar/react";

interface BabelApi {
  readonly types: typeof BabelTypes;
}

/** Whether a JSX element is this module's `Variants` (`<Variants>`, `<Iterbar.Variants>`), by the binding its name resolves to. */
type IsVariants = (element: NodePath<BabelTypes.JSXOpeningElement>) => boolean;

/** The two props a slot's variants may be passed in: `variants`, or the earlier `versions`. */
const VARIANT_PROPS = new Set(["variants", "versions"]);

function attributeName(attribute: BabelTypes.JSXAttribute | BabelTypes.JSXSpreadAttribute): string | null {
  return attribute.type === "JSXAttribute" && attribute.name.type === "JSXIdentifier" ? attribute.name.name : null;
}

/** Whether `path` is only a type (`typeof Variants`, `export type { Variants }`), which the compiler erases. */
function inType(path: NodePath): boolean {
  const specifier = path.parentPath;
  if (specifier?.isExportSpecifier() && (specifier.node.exportKind === "type"
    || (specifier.parent as BabelTypes.ExportNamedDeclaration).exportKind === "type")) return true;
  return path.findParent((parent) => parent.isTSType() || parent.isTSTypeQuery() || parent.isTSInterfaceDeclaration()
    || parent.isTSTypeAliasDeclaration()) !== null;
}

/**
 * The variants of an identifier: a `const` bound by name (not destructured) to an object literal, not exported, whose
 * every use is the variants prop of a `Variants` element, so nothing else can add to it. Anything else cannot be read
 * statically.
 */
function identifierVariants(path: NodePath<BabelTypes.Identifier>, isVariants: IsVariants): StaticVariants {
  const binding = path.scope.getBinding(path.node.name);
  const declarator = binding?.path;
  if (!binding || !binding.constant || binding.kind !== "const" || !declarator?.isVariableDeclarator() || !declarator.node.init
    || declarator.node.id.type !== "Identifier" || declarator.parentPath.parentPath?.isExportNamedDeclaration() !== false) {
    return { reason: dynamicReason(path.node as unknown as Node) };
  }
  const onlyHere = binding.referencePaths.every((reference) => {
    const container = reference.parentPath;
    const attribute = container?.parentPath;
    const opening = attribute?.parentPath;
    return container?.isJSXExpressionContainer() === true && attribute?.isJSXAttribute() === true
      && VARIANT_PROPS.has(attributeName(attribute.node as BabelTypes.JSXAttribute) ?? "")
      && opening?.isJSXOpeningElement() === true && isVariants(opening as NodePath<BabelTypes.JSXOpeningElement>);
  });
  const init = unwrapExpression(declarator.node.init as unknown as Node);
  if (!onlyHere || init.type !== "ObjectExpression") return { reason: dynamicReason(path.node as unknown as Node) };
  return objectVariants(init);
}

/**
 * The variants a `Variants` element passes, read from its props as React applies them: the last of a repeated prop
 * wins, and `variants` wins over `versions`.
 */
function elementVariants(element: NodePath<BabelTypes.JSXOpeningElement>, isVariants: IsVariants): StaticVariants {
  const attributes = element.get("attributes");
  let index = -1;
  for (const name of ["variants", "versions"]) {
    index = lastIndex(attributes, (attribute) => attributeName(attribute.node) === name);
    if (index !== -1) break;
  }
  const lastSpread = lastIndex(attributes, (attribute) => attribute.isJSXSpreadAttribute());
  if (index === -1) return { reason: lastSpread === -1 ? "the element has no variants prop" : "the variants come from spread props" };
  // A spread after the prop may replace it; one before cannot. `versions` gives way to a spread `variants` anywhere.
  if (lastSpread > index || (lastSpread !== -1 && attributeName(attributes[index]!.node) === "versions")) {
    return { reason: "spread props may replace the variants" };
  }
  const value = (attributes[index] as NodePath<BabelTypes.JSXAttribute>).get("value");
  if (!value.isJSXExpressionContainer()) return { reason: "the variants prop is not an object" };
  const expression = value.get("expression");
  let inner: NodePath = expression as NodePath;
  while (inner.isTSAsExpression() || inner.isTSSatisfiesExpression() || inner.isTSNonNullExpression() || inner.isParenthesizedExpression()) {
    inner = inner.get("expression") as NodePath;
  }
  if (inner.isObjectExpression()) return objectVariants(inner.node as unknown as Node);
  if (inner.isIdentifier()) return identifierVariants(inner, isVariants);
  return { reason: dynamicReason(inner.node as unknown as Node) };
}

/** The name an `export { … } from` specifier takes from its module: `Variants`, or the quoted `"Variants"`. */
function exportedLocal(specifier: BabelTypes.ExportSpecifier): string {
  const local = specifier.local as BabelTypes.Identifier | BabelTypes.StringLiteral;
  return local.type === "Identifier" ? local.name : local.value;
}

function spreadMaySetSlot(attribute: BabelTypes.JSXSpreadAttribute): boolean {
  const argument = unwrapExpression(attribute.argument as unknown as Node);
  if (argument.type !== "ObjectExpression") return true;
  const keys = objectVariants(argument);
  return "reason" in keys || keys.variants.includes("slot");
}

function elementSlot(element: BabelTypes.JSXOpeningElement): string | null {
  const index = lastIndex(element.attributes, (entry) => entry.type === "JSXSpreadAttribute"
    ? spreadMaySetSlot(entry)
    : attributeName(entry) === "slot");
  const attribute = element.attributes[index];
  const value = attribute?.type === "JSXAttribute" ? attribute.value : null;
  if (!value) return null;
  if (value.type === "StringLiteral") return value.value;
  if (value.type === "JSXExpressionContainer" && value.expression.type !== "JSXEmptyExpression") {
    return literalString(value.expression as unknown as Node);
  }
  return null;
}

function isPackageCall(t: typeof BabelTypes, node: BabelTypes.CallExpression): boolean {
  const [first] = node.arguments;
  if (!first || first.type === "SpreadElement" || first.type === "ArgumentPlaceholder"
    || literalString(first as unknown as Node) !== REACT_PACKAGE) return false;
  return node.callee.type === "Import" || (t.isIdentifier(node.callee) && node.callee.name === "require");
}

/**
 * The Babel plugin that records each use of `@iterbar/react`'s `Variants` in one module, reported as `file`, as
 * `@vitejs/plugin-react`'s Babel pass parses it: every `<Variants>` element with the variants its props spell out, and
 * every other use of `Variants` (passed to `createElement`, re-exported, imported dynamically) as one whose variants
 * cannot be read. Only type-only uses, which the compiler erases, are ignored. It changes nothing.
 */
export function reactVariantsPlugin(
  file: string, record: (usage: VariantsUsage) => void, analyzed: () => void,
): (babel: BabelApi) => PluginObj<PluginPass> {
  return ({ types: t }) => ({
    name: "iterbar-variants-analysis",
    visitor: {
      Program(program) {
        analyzed();
        const at = (node: BabelTypes.Node, slot: string | null, variants: StaticVariants) => record({
          file, line: node.loc?.start.line ?? 1, column: (node.loc?.start.column ?? 0) + 1, framework: "react", slot,
          variants: "variants" in variants ? variants.variants : null, reason: "reason" in variants ? variants.reason : null,
        });
        const named: string[] = [];
        const namespaces: string[] = [];
        for (const statement of program.get("body")) {
          const node = statement.node;
          if (node.type === "ImportDeclaration" && node.source.value === REACT_PACKAGE && node.importKind !== "type") {
            for (const specifier of node.specifiers) {
              if (specifier.type === "ImportSpecifier") {
                const imported = specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;
                if (imported === "Variants" && specifier.importKind !== "type") named.push(specifier.local.name);
              } else {
                namespaces.push(specifier.local.name);
              }
            }
          } else if ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && node.source?.value === REACT_PACKAGE
            && node.exportKind !== "type") {
            const reexports = node.type === "ExportAllDeclaration" || node.specifiers.some((specifier) =>
              specifier.type === "ExportNamespaceSpecifier" || (specifier.type === "ExportSpecifier" && specifier.exportKind !== "type"
                && exportedLocal(specifier) === "Variants"));
            if (reexports) at(node, null, { reason: "Variants is re-exported, so its elements elsewhere cannot be checked" });
          }
        }
        // `import()` is a CallExpression, or an ImportExpression when the parser creates those (Babel 8's default).
        const loaded = (node: BabelTypes.Node) => at(node, null, { reason: `${REACT_PACKAGE} is loaded at runtime, so its Variants cannot be checked` });
        program.traverse({
          CallExpression(call) {
            if (isPackageCall(t, call.node)) loaded(call.node);
          },
          ImportExpression(expression) {
            if (literalString(expression.node.source as unknown as Node) === REACT_PACKAGE) loaded(expression.node);
          },
        });
        // A tag is Variants only when its name resolves, in the tag's own scope, to the import itself: an inner binding
        // of the same name (a parameter, a local) is another component.
        const resolves = (element: NodePath, name: string, locals: readonly string[]) => {
          const binding = element.scope.getBinding(name);
          return binding !== undefined && locals.some((local) => program.scope.getBinding(local) === binding);
        };
        const isVariants: IsVariants = (element) => {
          const name = element.node.name;
          if (name.type === "JSXIdentifier") return resolves(element, name.name, named);
          return name.type === "JSXMemberExpression" && name.object.type === "JSXIdentifier" && name.property.name === "Variants"
            && resolves(element, name.object.name, namespaces);
        };
        const other = (reference: NodePath) => at(reference.node, null, { reason: "Variants is used other than as a JSX element" });
        for (const local of named) {
          for (const reference of program.scope.getBinding(local)?.referencePaths ?? []) {
            if (inType(reference) || reference.parentPath?.isJSXClosingElement()) continue;
            const opening = reference.parentPath;
            if (opening?.isJSXOpeningElement() && reference.key === "name") {
              at(opening.node, elementSlot(opening.node), elementVariants(opening, isVariants));
            } else other(reference);
          }
        }
        for (const local of namespaces) {
          for (const reference of program.scope.getBinding(local)?.referencePaths ?? []) {
            if (inType(reference)) continue;
            const member = reference.parentPath;
            const property = member?.isJSXMemberExpression() || member?.isMemberExpression() ? member.node.property : null;
            const propertyName = property && (property.type === "JSXIdentifier" || property.type === "Identifier") ? property.name : null;
            const computed = member?.isMemberExpression() === true && (member.node as BabelTypes.MemberExpression).computed;
            if (member && reference.key === "object" && propertyName !== null && !computed && propertyName !== "Variants") continue;
            if (member?.isJSXMemberExpression() && propertyName === "Variants") {
              if (member.parentPath?.isJSXClosingElement()) continue;
              const opening = member.parentPath;
              if (opening?.isJSXOpeningElement()) {
                at(opening.node, elementSlot(opening.node), elementVariants(opening, isVariants));
                continue;
              }
            }
            other(reference);
          }
        }
      },
    },
  });
}
