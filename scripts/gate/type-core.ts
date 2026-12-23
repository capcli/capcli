import ts from "typescript";
import { type GateIssue, addNodeIssue } from "./types.js";

export function containsExplicitAnyOrUnknown(node: ts.Node): "any" | "unknown" | null {
  let found: "any" | "unknown" | null = null;
  const visit = (n: ts.Node): void => {
    if (found === "any") return;
    if (n.kind === ts.SyntaxKind.AnyKeyword) {
      found = "any";
      return;
    }
    if (n.kind === ts.SyntaxKind.UnknownKeyword && found === null) found = "unknown";
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

const BOUNDARY_VALIDATOR_FILES: ReadonlySet<string> = new Set(["packages/protocol/src/decode.core.ts"]);

export function isBoundaryValidatorFile(relPath: string): boolean {
  if (BOUNDARY_VALIDATOR_FILES.has(relPath)) return true;
  if (relPath.endsWith(".codec.ts") || relPath.endsWith(".schema.ts")) return true;
  const base = relPath.split("/").pop() ?? "";
  const lower = base.toLowerCase();
  return lower.includes("jcs") || lower.includes("json-schema") || lower.includes("jsonschema");
}

export function checkTypeNode(sf: ts.SourceFile, relPath: string, node: ts.Node, context: string, issues: GateIssue[]): void {
  const found = containsExplicitAnyOrUnknown(node);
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
