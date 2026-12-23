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

const SUFFIX_RE = /(?:Core|Adapter|Surface|Cli|Pure|Value|Impl|Helper|Wrapper|Fn)$/;

interface ExportStats {
  exports: number;
  passthroughs: number;
}

function isSuffixLaunder(fromName: string, toName: string): boolean {
  return fromName !== toName && fromName.replace(SUFFIX_RE, "") === toName.replace(SUFFIX_RE, "");
}

function hasExportModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}

function checkSuffixAliases(
  sf: ts.SourceFile,
  relPath: string,
  elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>,
  issues: GateIssue[],
): void {
  for (const el of elements) {
    if (el.propertyName !== undefined && isSuffixLaunder(el.propertyName.text, el.name.text)) {
      addNodeIssue(
        sf,
        relPath,
        el,
        "no-suffix-launder",
        `suffix laundering '${el.propertyName.text} as ${el.name.text}' forbidden`,
        issues,
      );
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
  checkSuffixAliases(sf, relPath, bindings.elements, issues);
}

function unwrapTrampolineExpr(expr: ts.Expression): ts.Expression {
  let curr = expr;
  while (ts.isParenthesizedExpression(curr) || ts.isAwaitExpression(curr)) curr = curr.expression;
  return curr;
}

function isForwardedArg(arg: ts.Expression, param: ts.ParameterDeclaration): boolean {
  if (!ts.isIdentifier(param.name)) return false;
  if (param.dotDotDotToken !== undefined) {
    return ts.isSpreadElement(arg) && ts.isIdentifier(arg.expression) && arg.expression.text === param.name.text;
  }
  return ts.isIdentifier(arg) && arg.text === param.name.text;
}

function extractSingleReturnExpr(body: ts.ConciseBody): ts.Expression | undefined {
  if (!ts.isBlock(body)) return body;
  const only = body.statements.length === 1 ? body.statements[0] : undefined;
  return only !== undefined && ts.isReturnStatement(only) ? only.expression : undefined;
}

function allArgsForwarded(args: ts.NodeArray<ts.Expression>, params: ts.NodeArray<ts.ParameterDeclaration>): boolean {
  if (args.length !== params.length) return false;
  return params.every((param, i) => {
    const arg = args[i];
    return arg !== undefined && isForwardedArg(arg, param);
  });
}

function trampolineCallee(fn: ts.FunctionLikeDeclaration, checker: ts.TypeChecker): ts.Identifier | null {
  if (fn.body === undefined) return null;
  const raw = extractSingleReturnExpr(fn.body);
  if (raw === undefined) return null;
  const unwrapped = unwrapTrampolineExpr(raw);
  if (!ts.isCallExpression(unwrapped) || !ts.isIdentifier(unwrapped.expression)) return null;
  if (!resolvesToImport(unwrapped.expression, checker)) return null;
  return allArgsForwarded(unwrapped.arguments, fn.parameters) ? unwrapped.expression : null;
}

function checkIndexExport(sf: ts.SourceFile, rootDir: string, relPath: string, stmt: ts.ExportDeclaration, issues: GateIssue[]): void {
  if (stmt.exportClause === undefined || !ts.isNamedExports(stmt.exportClause)) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", "wildcard/namespace export forbidden in index.ts", issues);
  } else {
    checkSuffixAliases(sf, relPath, stmt.exportClause.elements, issues);
  }
  if (stmt.moduleSpecifier === undefined || !ts.isStringLiteral(stmt.moduleSpecifier)) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", "index.ts exports must specify a module source", issues);
    return;
  }
  const spec = stmt.moduleSpecifier.text;
  if (!spec.startsWith(".")) return;
  const target = resolveLocalTarget(rootDir, sf.fileName, spec);
  if (target === null || classifySrcRole(target) === null) {
    addNodeIssue(sf, relPath, stmt.moduleSpecifier, "no-reexport", `index.ts cannot re-export '${spec}'`, issues);
  }
}

function checkNonIndexExport(
  sf: ts.SourceFile,
  relPath: string,
  stmt: ts.ExportDeclaration,
  checker: ts.TypeChecker,
  stats: ExportStats,
  issues: GateIssue[],
): void {
  if (stmt.exportClause === undefined || !ts.isNamedExports(stmt.exportClause)) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", "wildcard/namespace export forbidden", issues);
    return;
  }
  checkSuffixAliases(sf, relPath, stmt.exportClause.elements, issues);
  for (const el of stmt.exportClause.elements) {
    stats.exports++;
    if (stmt.moduleSpecifier !== undefined || resolvesToImport(el.propertyName ?? el.name, checker)) stats.passthroughs++;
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

interface DeclCtx {
  sf: ts.SourceFile;
  relPath: string;
  checker: ts.TypeChecker;
  stats: ExportStats;
  exported: boolean;
  issues: GateIssue[];
}

function checkFunctionLikeTrampoline(ctx: DeclCtx, node: ts.Node, fn: ts.FunctionLikeDeclaration): void {
  const callee = trampolineCallee(fn, ctx.checker);
  if (callee === null) return;
  if (ctx.exported) ctx.stats.passthroughs++;
  addNodeIssue(
    ctx.sf,
    ctx.relPath,
    node,
    "no-trampoline",
    `zero-logic wrapper around '${callee.text}' forbidden; export directly`,
    ctx.issues,
  );
}

function checkVarDecl(ctx: DeclCtx, decl: ts.VariableDeclaration): void {
  if (ctx.exported) ctx.stats.exports++;
  const init = decl.initializer;
  if (init === undefined) return;
  if (ts.isIdentifier(init) && resolvesToImport(init, ctx.checker)) {
    if (ctx.exported) ctx.stats.passthroughs++;
    if (ts.isIdentifier(decl.name) && isSuffixLaunder(init.text, decl.name.text)) {
      addNodeIssue(ctx.sf, ctx.relPath, decl, "no-suffix-launder", `suffix laundering '${init.text}' -> '${decl.name.text}'`, ctx.issues);
    }
    return;
  }
  if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) checkFunctionLikeTrampoline(ctx, decl, init);
}

function checkTypeAliasDecl(ctx: DeclCtx, stmt: ts.TypeAliasDeclaration): void {
  if (ctx.exported) ctx.stats.exports++;
  const inner = ts.isParenthesizedTypeNode(stmt.type) ? stmt.type.type : stmt.type;
  if (!ts.isTypeReferenceNode(inner) || inner.typeArguments !== undefined || !resolvesToImport(inner.typeName, ctx.checker)) return;
  if (ctx.exported) ctx.stats.passthroughs++;
  const src = ts.isIdentifier(inner.typeName) ? inner.typeName.text : "";
  if (src !== "" && isSuffixLaunder(src, stmt.name.text)) {
    addNodeIssue(ctx.sf, ctx.relPath, stmt, "no-suffix-launder", `suffix laundering type '${src}' -> '${stmt.name.text}'`, ctx.issues);
  }
}

function checkClassOrInterfaceDecl(ctx: DeclCtx, stmt: ts.ClassDeclaration | ts.InterfaceDeclaration): void {
  if (ctx.exported) ctx.stats.exports++;
  if (ts.isInterfaceDeclaration(stmt)) {
    if (ctx.exported && isEmptyImportedInterface(stmt, ctx.checker)) ctx.stats.passthroughs++;
    return;
  }
  for (const member of stmt.members) {
    if (ts.isMethodDeclaration(member)) checkFunctionLikeTrampoline({ ...ctx, exported: false }, member, member);
  }
}

function checkDeclAndTrampoline(
  sf: ts.SourceFile,
  relPath: string,
  stmt: ts.Statement,
  checker: ts.TypeChecker,
  stats: ExportStats,
  issues: GateIssue[],
): void {
  const ctx: DeclCtx = { sf, relPath, checker, stats, exported: hasExportModifier(stmt), issues };
  if (ts.isFunctionDeclaration(stmt)) {
    if (ctx.exported) stats.exports++;
    checkFunctionLikeTrampoline(ctx, stmt, stmt);
  } else if (ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) checkVarDecl(ctx, d);
  else if (ts.isTypeAliasDeclaration(stmt)) checkTypeAliasDecl(ctx, stmt);
  else if (ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) checkClassOrInterfaceDecl(ctx, stmt);
  else if (ts.isEnumDeclaration(stmt) && ctx.exported) stats.exports++;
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
  const stats: ExportStats = { exports: 0, passthroughs: 0 };
  for (const stmt of sf.statements) {
    if (isIndex) {
      checkIndexStatement(sf, rootDir, relPath, stmt, issues);
      continue;
    }
    if (ts.isImportDeclaration(stmt)) checkImportAliases(sf, relPath, stmt, issues);
    else if (ts.isImportEqualsDeclaration(stmt)) addNodeIssue(sf, relPath, stmt, "no-import-alias", "import-equals forbidden", issues);
    else if (ts.isExportAssignment(stmt)) addNodeIssue(sf, relPath, stmt, "no-reexport", "export assignment forbidden", issues);
    else if (ts.isExportDeclaration(stmt)) checkNonIndexExport(sf, relPath, stmt, checker, stats, issues);
    else checkDeclAndTrampoline(sf, relPath, stmt, checker, stats, issues);
  }
  if (!isIndex && stats.exports >= 1 && stats.passthroughs / stats.exports >= 0.8) {
    issues.push({
      file: relPath,
      line: 1,
      col: 1,
      rule: "no-hollow-file",
      message: `${stats.passthroughs}/${stats.exports} exports are pass-throughs; delete shell and export from owner`,
    });
  }
}
