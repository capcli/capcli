import ts from "typescript";
import { classifySrcRole } from "./layers.js";
import { resolveLocalTarget } from "./resolve.js";
import { type GateIssue, addNodeIssue, isProductSrc } from "./types.js";

function isImportDecl(decl: ts.Declaration): boolean {
  return ts.isImportSpecifier(decl) || ts.isImportClause(decl) || ts.isNamespaceImport(decl) || ts.isImportEqualsDeclaration(decl);
}

function followLocalAlias(decl: ts.Declaration): ts.Node | null {
  if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined) {
    const init = ts.isParenthesizedExpression(decl.initializer) ? decl.initializer.expression : decl.initializer;
    if (ts.isIdentifier(init)) return init;
  }
  if (ts.isTypeAliasDeclaration(decl)) {
    const inner = ts.isParenthesizedTypeNode(decl.type) ? decl.type.type : decl.type;
    if (ts.isTypeReferenceNode(inner) && inner.typeArguments === undefined) return inner.typeName;
  }
  return null;
}

function resolvesToImport(node: ts.Node, checker: ts.TypeChecker, seen = new Set<ts.Symbol>()): boolean {
  const sym = checker.getSymbolAtLocation(node);
  if (sym === undefined || seen.has(sym)) return false;
  seen.add(sym);
  const decl = sym.getDeclarations()?.[0];
  if (decl === undefined) return false;
  if (isImportDecl(decl)) return true;
  const next = followLocalAlias(decl);
  return next !== null && resolvesToImport(next, checker, seen);
}

function checkAliasSpecifiers(
  sf: ts.SourceFile,
  relPath: string,
  elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>,
  rule: "no-import-alias" | "no-export-alias",
  issues: GateIssue[],
): void {
  for (const el of elements) {
    if (el.propertyName !== undefined) {
      addNodeIssue(sf, relPath, el, rule, `aliasing '${el.propertyName.text} as ${el.name.text}' forbidden`, issues);
    }
  }
}

function checkImportAliases(sf: ts.SourceFile, relPath: string, stmt: ts.ImportDeclaration, issues: GateIssue[]): void {
  const bindings = stmt.importClause?.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings)) {
    addNodeIssue(sf, relPath, bindings, "no-import-alias", "namespace import alias forbidden", issues);
    return;
  }
  checkAliasSpecifiers(sf, relPath, bindings.elements, "no-import-alias", issues);
}

function checkIndexExport(sf: ts.SourceFile, rootDir: string, relPath: string, stmt: ts.ExportDeclaration, issues: GateIssue[]): void {
  if (stmt.exportClause === undefined || !ts.isNamedExports(stmt.exportClause)) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", "wildcard/namespace export forbidden in index.ts", issues);
  } else {
    checkAliasSpecifiers(sf, relPath, stmt.exportClause.elements, "no-export-alias", issues);
  }
  if (stmt.moduleSpecifier === undefined || !ts.isStringLiteral(stmt.moduleSpecifier)) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", "index.ts exports must target local *.types.ts or *.wire.ts", issues);
    return;
  }
  const spec = stmt.moduleSpecifier.text;
  const target = spec.startsWith(".") ? resolveLocalTarget(rootDir, sf.fileName, spec) : null;
  const targetRole = target !== null ? classifySrcRole(target) : null;
  if (targetRole !== "types" && targetRole !== "wire") {
    addNodeIssue(sf, relPath, stmt.moduleSpecifier, "no-reexport", `index.ts cannot re-export '${spec}'`, issues);
  }
}

function checkNonIndexExport(
  sf: ts.SourceFile,
  relPath: string,
  stmt: ts.ExportDeclaration,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  if (stmt.moduleSpecifier !== undefined) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", "re-export from another file forbidden; export via src/index.ts", issues);
    return;
  }
  if (stmt.exportClause === undefined || !ts.isNamedExports(stmt.exportClause)) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", "wildcard/namespace export forbidden", issues);
    return;
  }
  checkAliasSpecifiers(sf, relPath, stmt.exportClause.elements, "no-export-alias", issues);
  for (const el of stmt.exportClause.elements) {
    if (resolvesToImport(el.propertyName ?? el.name, checker)) {
      addNodeIssue(sf, relPath, el, "no-reexport", `indirect re-export of '${el.name.text}' forbidden`, issues);
    }
  }
}

function isEmptyImportedInterface(stmt: ts.InterfaceDeclaration, checker: ts.TypeChecker): boolean {
  if (stmt.members.length !== 0 || stmt.heritageClauses?.length !== 1) return false;
  const base = stmt.heritageClauses[0]?.types[0];
  return (
    base !== undefined &&
    stmt.heritageClauses[0]?.types.length === 1 &&
    base.typeArguments === undefined &&
    resolvesToImport(base.expression, checker)
  );
}

function checkTypePassThrough(sf: ts.SourceFile, relPath: string, stmt: ts.Statement, checker: ts.TypeChecker, issues: GateIssue[]): void {
  if (ts.isTypeAliasDeclaration(stmt)) {
    const inner = ts.isParenthesizedTypeNode(stmt.type) ? stmt.type.type : stmt.type;
    if (ts.isTypeReferenceNode(inner) && inner.typeArguments === undefined && resolvesToImport(inner.typeName, checker)) {
      addNodeIssue(sf, relPath, stmt, "no-type-alias-reexport", `pass-through type alias '${stmt.name.text}' forbidden`, issues);
    }
    return;
  }
  if (ts.isInterfaceDeclaration(stmt) && isEmptyImportedInterface(stmt, checker)) {
    addNodeIssue(sf, relPath, stmt, "no-type-alias-reexport", `empty pass-through interface '${stmt.name.text}' forbidden`, issues);
  }
}

function checkVarValueAlias(
  sf: ts.SourceFile,
  relPath: string,
  stmt: ts.VariableStatement,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  for (const decl of stmt.declarationList.declarations) {
    if (decl.initializer !== undefined && ts.isIdentifier(decl.initializer) && resolvesToImport(decl.initializer, checker)) {
      addNodeIssue(sf, relPath, decl, "no-value-alias", `aliasing import '${decl.initializer.text}' forbidden`, issues);
    }
  }
}

function checkIndexStatement(sf: ts.SourceFile, rootDir: string, relPath: string, stmt: ts.Statement, issues: GateIssue[]): void {
  if (ts.isExportDeclaration(stmt)) {
    checkIndexExport(sf, rootDir, relPath, stmt, issues);
    return;
  }
  addNodeIssue(sf, relPath, stmt, "layer-barrel", "packages/*/src/index.ts must be pure export barrel", issues);
}

export function checkLayerContracts(
  sf: ts.SourceFile,
  rootDir: string,
  relPath: string,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  if (!isProductSrc(relPath)) return;
  const isIndex = classifySrcRole(relPath) === "index";
  for (const stmt of sf.statements) {
    if (isIndex) {
      checkIndexStatement(sf, rootDir, relPath, stmt, issues);
      continue;
    }
    if (ts.isImportDeclaration(stmt)) checkImportAliases(sf, relPath, stmt, issues);
    else if (ts.isImportEqualsDeclaration(stmt)) addNodeIssue(sf, relPath, stmt, "no-import-alias", "import-equals forbidden", issues);
    else if (ts.isExportAssignment(stmt)) addNodeIssue(sf, relPath, stmt, "no-reexport", "export assignment forbidden", issues);
    else if (ts.isExportDeclaration(stmt)) checkNonIndexExport(sf, relPath, stmt, checker, issues);
    else if (ts.isVariableStatement(stmt)) checkVarValueAlias(sf, relPath, stmt, checker, issues);
    else checkTypePassThrough(sf, relPath, stmt, checker, issues);
  }
}
