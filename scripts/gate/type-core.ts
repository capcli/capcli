import ts from "typescript";
import { type GateIssue, addNodeIssue } from "./types";

const TRIVIAL_FLAGS: number =
  ts.TypeFlags.StringLike |
  ts.TypeFlags.NumberLike |
  ts.TypeFlags.BooleanLike |
  ts.TypeFlags.Void |
  ts.TypeFlags.Undefined |
  ts.TypeFlags.Null |
  ts.TypeFlags.Never |
  ts.TypeFlags.BigIntLike |
  ts.TypeFlags.ESSymbolLike;

function isObjectType(type: ts.Type): type is ts.ObjectType {
  return (type.flags & ts.TypeFlags.Object) !== 0;
}

function isTypeReference(type: ts.Type): type is ts.TypeReference {
  return isObjectType(type) && (type.objectFlags & ts.ObjectFlags.Reference) !== 0;
}

function isUserDeclaredType(type: ts.Type): boolean {
  const decls = (type.getSymbol() ?? type.aliasSymbol)?.getDeclarations();
  if (decls === undefined || decls.length === 0) return true;
  return decls.some(
    (d) => !d.getSourceFile().fileName.includes("/node_modules/") && !d.getSourceFile().fileName.includes("\\node_modules\\"),
  );
}

function checkTypeList(
  types: readonly ts.Type[],
  checker: ts.TypeChecker,
  anchor: ts.Node,
  seen: Set<ts.Type>,
  cache: Map<ts.Type, "any" | "unknown" | "clean">,
): "any" | "unknown" | null {
  for (const t of types) {
    const hit = containsAnyOrUnknown(t, checker, anchor, seen, cache);
    if (hit !== null) return hit;
  }
  return null;
}

function checkObjectMembers(
  type: ts.ObjectType,
  checker: ts.TypeChecker,
  anchor: ts.Node,
  seen: Set<ts.Type>,
  cache: Map<ts.Type, "any" | "unknown" | "clean">,
): "any" | "unknown" | null {
  for (const prop of checker.getPropertiesOfType(type)) {
    const hit = containsAnyOrUnknown(checker.getTypeOfSymbolAtLocation(prop, anchor), checker, anchor, seen, cache);
    if (hit !== null) return hit;
  }
  for (const indexInfo of checker.getIndexInfosOfType(type)) {
    const hit = containsAnyOrUnknown(indexInfo.type, checker, anchor, seen, cache);
    if (hit !== null) return hit;
  }
  for (const sig of checker.getSignaturesOfType(type, ts.SignatureKind.Call)) {
    const retHit = containsAnyOrUnknown(checker.getReturnTypeOfSignature(sig), checker, anchor, seen, cache);
    if (retHit !== null) return retHit;
    const paramTypes = sig.getParameters().map((p) => checker.getTypeOfSymbolAtLocation(p, anchor));
    const pHit = checkTypeList(paramTypes, checker, anchor, seen, cache);
    if (pHit !== null) return pHit;
  }
  return null;
}

function walkCompositeType(
  type: ts.Type,
  checker: ts.TypeChecker,
  anchor: ts.Node,
  cache: Map<ts.Type, "any" | "unknown" | "clean">,
  seen: Set<ts.Type>,
): "any" | "unknown" | null {
  let hit: "any" | "unknown" | null = null;
  if (type.isUnionOrIntersection()) hit = checkTypeList(type.types, checker, anchor, seen, cache);
  if (hit === null && type.aliasTypeArguments !== undefined) hit = checkTypeList(type.aliasTypeArguments, checker, anchor, seen, cache);
  if (hit === null && isTypeReference(type)) hit = checkTypeList(checker.getTypeArguments(type), checker, anchor, seen, cache);
  if (hit === null && isObjectType(type) && isUserDeclaredType(type)) hit = checkObjectMembers(type, checker, anchor, seen, cache);
  return hit;
}

export function containsAnyOrUnknown(
  type: ts.Type,
  checker: ts.TypeChecker,
  anchor: ts.Node,
  seen: Set<ts.Type>,
  cache: Map<ts.Type, "any" | "unknown" | "clean">,
): "any" | "unknown" | null {
  const cached = cache.get(type);
  if (cached !== undefined) return cached === "clean" ? null : cached;
  if ((type.flags & TRIVIAL_FLAGS) !== 0) {
    cache.set(type, "clean");
    return null;
  }
  if (seen.has(type)) return null;
  seen.add(type);
  if ((type.flags & ts.TypeFlags.Any) !== 0) {
    cache.set(type, "any");
    return "any";
  }
  if ((type.flags & ts.TypeFlags.Unknown) !== 0) {
    cache.set(type, "unknown");
    return "unknown";
  }
  const hit = walkCompositeType(type, checker, anchor, cache, seen);
  cache.set(type, hit ?? "clean");
  return hit;
}

export function isBoundaryValidatorFile(relPath: string): boolean {
  if (relPath.endsWith(".wire.ts")) return true;
  const base = relPath.split("/").pop() ?? "";
  const lower = base.toLowerCase();
  return lower.includes("jcs") || lower.includes("json-schema") || lower.includes("jsonschema");
}

export function checkTypeNode(
  sf: ts.SourceFile,
  relPath: string,
  checker: ts.TypeChecker,
  node: ts.Node,
  context: string,
  cache: Map<ts.Type, "any" | "unknown" | "clean">,
  issues: GateIssue[],
): void {
  const found = containsAnyOrUnknown(checker.getTypeAtLocation(node), checker, node, new Set(), cache);
  if (found === "unknown" && isBoundaryValidatorFile(relPath)) return;
  if (found !== null) addNodeIssue(sf, relPath, node, "no-any-or-unknown", `forbidden '${found}' type in ${context}`, issues);
}

const NAMED_DECL_GUARDS: readonly ((node: ts.Node) => node is ts.NamedDeclaration)[] = [
  ts.isPropertyAssignment,
  ts.isShorthandPropertyAssignment,
  ts.isPropertySignature,
  ts.isPropertyDeclaration,
  ts.isMethodSignature,
  ts.isMethodDeclaration,
  ts.isGetAccessorDeclaration,
  ts.isSetAccessorDeclaration,
  ts.isVariableDeclaration,
  ts.isParameter,
  ts.isFunctionDeclaration,
  ts.isFunctionExpression,
  ts.isClassDeclaration,
  ts.isClassExpression,
  ts.isInterfaceDeclaration,
  ts.isTypeAliasDeclaration,
  ts.isEnumDeclaration,
  ts.isEnumMember,
  ts.isModuleDeclaration,
  ts.isTypeParameterDeclaration,
  ts.isImportClause,
  ts.isImportSpecifier,
  ts.isNamespaceImport,
  ts.isExportSpecifier,
  ts.isNamespaceExport,
];

export function isPropertyOrDeclName(ident: ts.Identifier): boolean {
  const parent = ident.parent;
  if (parent === undefined) return false;
  if (ts.isBindingElement(parent)) return parent.propertyName === ident || parent.name === ident;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === ident;
  for (const guard of NAMED_DECL_GUARDS) {
    if (guard(parent)) return parent.name === ident;
  }
  return false;
}
