import ts from "typescript";
import { type GateIssue, addNodeIssue } from "./types.core.js";

export function containsExplicitAny(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (n.kind === ts.SyntaxKind.AnyKeyword) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

export function checkTypeNode(sf: ts.SourceFile, relPath: string, node: ts.Node, context: string, issues: GateIssue[]): void {
  if (containsExplicitAny(node)) addNodeIssue(sf, relPath, node, "no-any", `forbidden 'any' type in ${context}`, issues);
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
