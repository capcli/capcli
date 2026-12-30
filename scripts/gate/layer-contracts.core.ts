import ts from "typescript";
import { isExported } from "./ast-shared.core.js";
import { classifySrcRole } from "./layers.core.js";
import { resolveLocalTarget } from "./resolve.wire.js";
import { type GateIssue, addNodeIssue, isProductSrc, isRuntimeAdapterPath } from "./types.core.js";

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

function importDeclOf(node: ts.Node, checker: ts.TypeChecker, seen = new Set<ts.Symbol>()): ts.Declaration | null {
  const sym = checker.getSymbolAtLocation(node);
  if (sym === undefined || seen.has(sym)) return null;
  seen.add(sym);
  const decl = sym.getDeclarations()?.[0];
  if (decl === undefined) return null;
  if (isImportDecl(decl)) return decl;
  const next = followLocalAlias(decl);
  return next !== null ? importDeclOf(next, checker, seen) : null;
}

function resolvesToImport(node: ts.Node, checker: ts.TypeChecker): boolean {
  return importDeclOf(node, checker) !== null;
}

const SUFFIX_RE = /(?:Core|Adapter|Surface|Cli|Pure|Value|Impl|Helper|Wrapper|Fn)$/;
const ALIAS_SUFFIX_CHAIN_RE = /^(?:_CORE|_ADAPTER|_ALIAS|Core|Adapter|Alias|Cli|Pure|Surface|Impl|Helper|Wrapper|Fn)+$/;
const ALIAS_SUFFIX_STRIP_RE = /(?:_CORE|_ADAPTER|_ALIAS|Core|Adapter|Alias|Cli|Pure|Surface|Impl|Helper|Wrapper|Fn)$/;

interface ExportBinding {
  readonly name: string;
  readonly implKey: string;
  readonly moduleSpec: string | null;
  readonly sourceName: string;
  readonly node: ts.Node;
}

interface ExportStats {
  exports: number;
  passthroughs: number;
  bindings: ExportBinding[];
}

function stripAliasSuffixes(name: string): string {
  let curr = name;
  for (;;) {
    const next = curr.replace(ALIAS_SUFFIX_STRIP_RE, "");
    if (next === curr || next.length === 0) return curr;
    curr = next;
  }
}

function isSuffixAddedAlias(targetName: string, aliasName: string): boolean {
  return (
    aliasName.length > targetName.length &&
    aliasName.startsWith(targetName) &&
    ALIAS_SUFFIX_CHAIN_RE.test(aliasName.slice(targetName.length))
  );
}

function isSuffixLaunder(fromName: string, toName: string): boolean {
  return fromName !== toName && fromName.replace(SUFFIX_RE, "") === toName.replace(SUFFIX_RE, "");
}

function checkSuffixAliases(
  sf: ts.SourceFile,
  relPath: string,
  elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>,
  issues: GateIssue[],
): void {
  for (const el of elements) {
    if (el.propertyName !== undefined && !el.isTypeOnly && isSuffixAddedAlias(el.propertyName.text, el.name.text)) {
      addNodeIssue(
        sf,
        relPath,
        el,
        "no-duplicate-alias",
        `duplicate alias '${el.propertyName.text} as ${el.name.text}'; use the canonical name`,
        issues,
      );
    } else if (el.propertyName !== undefined && isSuffixLaunder(el.propertyName.text, el.name.text)) {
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
  void checker;
  return allArgsForwarded(unwrapped.arguments, fn.parameters) ? unwrapped.expression : null;
}

function exportSpecOf(stmt: ts.ExportDeclaration): string | null {
  return stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : null;
}

function recordSpecifierBinding(stats: ExportStats, stmt: ts.ExportDeclaration, el: ts.ExportSpecifier, spec: string | null): void {
  if (stmt.isTypeOnly || el.isTypeOnly) return;
  const sourceName = (el.propertyName ?? el.name).text;
  stats.bindings.push({
    name: el.name.text,
    implKey: spec === null ? sourceName : `${spec}#${sourceName}`,
    moduleSpec: spec,
    sourceName,
    node: el,
  });
}

function namedExportElements(
  sf: ts.SourceFile,
  relPath: string,
  stmt: ts.ExportDeclaration,
  wildcardMessage: string,
  issues: GateIssue[],
): ts.NodeArray<ts.ExportSpecifier> | null {
  if (stmt.exportClause === undefined || !ts.isNamedExports(stmt.exportClause)) {
    addNodeIssue(sf, relPath, stmt, "no-reexport", wildcardMessage, issues);
    return null;
  }
  checkSuffixAliases(sf, relPath, stmt.exportClause.elements, issues);
  return stmt.exportClause.elements;
}

interface ExportFileCtx {
  readonly sf: ts.SourceFile;
  readonly rootDir: string;
  readonly relPath: string;
  readonly checker: ts.TypeChecker;
  readonly stats: ExportStats;
  readonly issues: GateIssue[];
}

function checkIndexRename(ctx: ExportFileCtx, el: ts.ExportSpecifier): void {
  if (el.propertyName === undefined || el.propertyName.text === el.name.text) return;
  const pair = `${el.propertyName.text} as ${el.name.text}`;
  addNodeIssue(
    ctx.sf,
    ctx.relPath,
    el,
    "no-duplicate-alias",
    `index rename '${pair}' forbidden; rename at the owning module so one canonical name exists`,
    ctx.issues,
  );
}

function checkIndexExport(ctx: ExportFileCtx, stmt: ts.ExportDeclaration): void {
  const { sf, rootDir, relPath, stats, issues } = ctx;
  const elements = namedExportElements(sf, relPath, stmt, "wildcard/namespace export forbidden in index.ts", issues);
  if (elements !== null) {
    for (const el of elements) checkIndexRename(ctx, el);
    const spec = exportSpecOf(stmt);
    for (const el of elements) recordSpecifierBinding(stats, stmt, el, spec);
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

function checkNonIndexSpecifier(
  sf: ts.SourceFile,
  relPath: string,
  stmt: ts.ExportDeclaration,
  el: ts.ExportSpecifier,
  checker: ts.TypeChecker,
  stats: ExportStats,
  issues: GateIssue[],
): void {
  stats.exports++;
  if (stmt.moduleSpecifier !== undefined || resolvesToImport(el.propertyName ?? el.name, checker)) stats.passthroughs++;
  if (stmt.isTypeOnly || el.isTypeOnly) return;
  const sourceName = (el.propertyName ?? el.name).text;
  if (el.propertyName !== undefined && sourceName !== el.name.text && !isSuffixAddedAlias(sourceName, el.name.text)) {
    addNodeIssue(
      sf,
      relPath,
      el,
      "no-duplicate-alias",
      `renamed re-export '${sourceName} as ${el.name.text}' outside index barrel creates a duplicate public name`,
      issues,
    );
  }
  recordSpecifierBinding(stats, stmt, el, exportSpecOf(stmt));
}

function checkNonIndexExport(ctx: ExportFileCtx, stmt: ts.ExportDeclaration): void {
  const { sf, relPath, checker, stats, issues } = ctx;
  const elements = namedExportElements(sf, relPath, stmt, "wildcard/namespace export forbidden", issues);
  if (elements === null) return;
  for (const el of elements) checkNonIndexSpecifier(sf, relPath, stmt, el, checker, stats, issues);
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

interface DeclCtx extends ExportFileCtx {
  exported: boolean;
}

function importSpecifierOf(node: ts.Node, checker: ts.TypeChecker): string | null {
  const decl = importDeclOf(node, checker);
  if (decl === null || !ts.isImportSpecifier(decl)) return null;
  const spec = decl.parent.parent.parent.moduleSpecifier;
  return ts.isStringLiteral(spec) ? spec.text : null;
}

function isRuntimeBuiltinLeaf(ctx: DeclCtx, callee: ts.Identifier): boolean {
  if (!isRuntimeAdapterPath(ctx.relPath)) return false;
  const spec = importSpecifierOf(callee, ctx.checker);
  return spec !== null && (spec.startsWith("node:") || spec.startsWith("bun:"));
}

function checkFunctionLikeTrampoline(ctx: DeclCtx, node: ts.Node, fn: ts.FunctionLikeDeclaration, wrapperName?: string): void {
  const callee = trampolineCallee(fn, ctx.checker);
  if (callee === null || isRuntimeBuiltinLeaf(ctx, callee)) return;
  const imported = resolvesToImport(callee, ctx.checker);
  const suffixDuplicate = wrapperName !== undefined && isSuffixAddedAlias(callee.text, wrapperName);
  if (!imported && !suffixDuplicate) return;
  if (ctx.exported) {
    ctx.stats.passthroughs++;
    if (wrapperName !== undefined)
      ctx.stats.bindings.push({ name: wrapperName, implKey: callee.text, moduleSpec: null, sourceName: callee.text, node });
  }
  addNodeIssue(
    ctx.sf,
    ctx.relPath,
    node,
    suffixDuplicate && !imported ? "no-duplicate-alias" : "no-trampoline",
    suffixDuplicate && !imported
      ? `duplicate alias '${wrapperName}' pass-through to '${callee.text}'; use the canonical name`
      : `zero-logic wrapper around '${callee.text}' forbidden; export directly`,
    ctx.issues,
  );
}

function spreadCopyTarget(init: ts.Expression): string | null {
  if (!ts.isObjectLiteralExpression(init) || init.properties.length !== 1) return null;
  const only = init.properties[0];
  return only !== undefined && ts.isSpreadAssignment(only) && ts.isIdentifier(only.expression) ? only.expression.text : null;
}

function recordDeclBinding(ctx: DeclCtx, declName: string | undefined, implKey: string, node: ts.Node): void {
  if (!ctx.exported || declName === undefined) return;
  ctx.stats.bindings.push({ name: declName, implKey, moduleSpec: null, sourceName: implKey, node });
}

function varAliasIssue(ctx: DeclCtx, declName: string, init: ts.Identifier, imported: boolean): { rule: string; message: string } | null {
  if (ctx.exported && isSuffixAddedAlias(init.text, declName))
    return { rule: "no-duplicate-alias", message: `duplicate alias '${declName}' for '${init.text}'; use the canonical name` };
  if (ctx.exported && declName !== init.text)
    return {
      rule: "no-duplicate-alias",
      message: `exported alias '${declName}' for '${init.text}' forbidden; export the canonical name directly`,
    };
  if (imported && isSuffixLaunder(init.text, declName))
    return { rule: "no-suffix-launder", message: `suffix laundering '${init.text}' -> '${declName}'` };
  return null;
}

function checkVarAlias(ctx: DeclCtx, decl: ts.VariableDeclaration, declName: string | undefined, init: ts.Identifier): void {
  const imported = resolvesToImport(init, ctx.checker);
  if (ctx.exported && imported) ctx.stats.passthroughs++;
  recordDeclBinding(ctx, declName, init.text, decl);
  if (declName === undefined) return;
  const issue = varAliasIssue(ctx, declName, init, imported);
  if (issue !== null) addNodeIssue(ctx.sf, ctx.relPath, decl, issue.rule, issue.message, ctx.issues);
}

function checkVarFunction(
  ctx: DeclCtx,
  decl: ts.VariableDeclaration,
  declName: string | undefined,
  init: ts.ArrowFunction | ts.FunctionExpression,
): void {
  const before = ctx.stats.bindings.length;
  checkFunctionLikeTrampoline(ctx, decl, init, declName);
  if (ctx.stats.bindings.length === before && declName !== undefined) recordDeclBinding(ctx, declName, declName, decl);
}

function checkVarDecl(ctx: DeclCtx, decl: ts.VariableDeclaration): void {
  if (ctx.exported) ctx.stats.exports++;
  const declName = ts.isIdentifier(decl.name) ? decl.name.text : undefined;
  const init = decl.initializer;
  if (init === undefined) {
    if (declName !== undefined) recordDeclBinding(ctx, declName, declName, decl);
    return;
  }
  if (ts.isIdentifier(init)) {
    checkVarAlias(ctx, decl, declName, init);
    return;
  }
  const copyTarget = spreadCopyTarget(init);
  if (copyTarget !== null) {
    recordDeclBinding(ctx, declName, copyTarget, decl);
    return;
  }
  if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
    checkVarFunction(ctx, decl, declName, init);
    return;
  }
  if (declName !== undefined) recordDeclBinding(ctx, declName, declName, decl);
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
  if (ctx.exported && stmt.name !== undefined)
    ctx.stats.bindings.push({ name: stmt.name.text, implKey: stmt.name.text, moduleSpec: null, sourceName: stmt.name.text, node: stmt });
  for (const member of stmt.members) {
    if (ts.isMethodDeclaration(member))
      checkFunctionLikeTrampoline({ ...ctx, exported: false }, member, member, ts.isIdentifier(member.name) ? member.name.text : undefined);
  }
}

function checkFunctionDecl(ctx: DeclCtx, stmt: ts.FunctionDeclaration): void {
  if (ctx.exported) ctx.stats.exports++;
  const before = ctx.stats.bindings.length;
  checkFunctionLikeTrampoline(ctx, stmt, stmt, stmt.name?.text);
  if (ctx.stats.bindings.length === before && stmt.name !== undefined) recordDeclBinding(ctx, stmt.name.text, stmt.name.text, stmt);
}

function checkDeclAndTrampoline(fileCtx: ExportFileCtx, stmt: ts.Statement): void {
  const ctx: DeclCtx = { ...fileCtx, exported: isExported(stmt) };
  const { stats } = ctx;
  if (ts.isFunctionDeclaration(stmt)) checkFunctionDecl(ctx, stmt);
  else if (ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) checkVarDecl(ctx, d);
  else if (ts.isTypeAliasDeclaration(stmt)) checkTypeAliasDecl(ctx, stmt);
  else if (ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) checkClassOrInterfaceDecl(ctx, stmt);
  else if (ts.isEnumDeclaration(stmt) && ctx.exported) stats.exports++;
}

function checkIndexStatement(ctx: ExportFileCtx, stmt: ts.Statement): void {
  if (ts.isExportDeclaration(stmt)) {
    checkIndexExport(ctx, stmt);
    return;
  }
  addNodeIssue(ctx.sf, ctx.relPath, stmt, "layer-barrel", "packages/*/src/index.ts must be pure export barrel", ctx.issues);
}

function isDuplicateBindingPair(a: ExportBinding, b: ExportBinding, isIndex: boolean): boolean {
  if (a.name === b.name) return false;
  const suffixRelated = stripAliasSuffixes(a.name) === stripAliasSuffixes(b.name);
  if (isIndex && a.moduleSpec !== null && a.moduleSpec === b.moduleSpec && suffixRelated) return true;
  if (a.implKey !== b.implKey) return false;
  return suffixRelated || isSuffixAddedAlias(a.sourceName, a.name) || isSuffixAddedAlias(b.sourceName, b.name);
}

function checkBindingAgainstLater(
  sf: ts.SourceFile,
  relPath: string,
  isIndex: boolean,
  stats: ExportStats,
  a: ExportBinding,
  start: number,
  issues: GateIssue[],
): void {
  for (let j = start; j < stats.bindings.length; j++) {
    const b = stats.bindings[j];
    if (b === undefined || !isDuplicateBindingPair(a, b, isIndex)) continue;
    addNodeIssue(
      sf,
      relPath,
      b.node,
      "no-duplicate-alias",
      `duplicate public names '${a.name}' and '${b.name}' for one implementation; keep the canonical name only`,
      issues,
    );
  }
}

function checkDuplicateBindings(sf: ts.SourceFile, relPath: string, isIndex: boolean, stats: ExportStats, issues: GateIssue[]): void {
  for (let i = 0; i < stats.bindings.length; i++) {
    const a = stats.bindings[i];
    if (a !== undefined) checkBindingAgainstLater(sf, relPath, isIndex, stats, a, i + 1, issues);
  }
}

function checkExportShape(relPath: string, isIndex: boolean, stats: ExportStats, issues: GateIssue[]): void {
  if (isIndex) return;
  if (stats.exports >= 1 && stats.passthroughs / stats.exports >= 0.8) {
    issues.push({
      file: relPath,
      line: 1,
      col: 1,
      rule: "no-hollow-file",
      message: `${stats.passthroughs}/${stats.exports} exports are pass-throughs; delete shell and export from owner`,
    });
  }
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
  const stats: ExportStats = { exports: 0, passthroughs: 0, bindings: [] };
  const fileCtx: ExportFileCtx = { sf, rootDir, relPath, checker, stats, issues };
  for (const stmt of sf.statements) {
    if (isIndex) checkIndexStatement(fileCtx, stmt);
    else if (ts.isImportDeclaration(stmt)) checkImportAliases(sf, relPath, stmt, issues);
    else if (ts.isImportEqualsDeclaration(stmt)) addNodeIssue(sf, relPath, stmt, "no-import-alias", "import-equals forbidden", issues);
    else if (ts.isExportAssignment(stmt)) addNodeIssue(sf, relPath, stmt, "no-reexport", "export assignment forbidden", issues);
    else if (ts.isExportDeclaration(stmt)) checkNonIndexExport(fileCtx, stmt);
    else checkDeclAndTrampoline(fileCtx, stmt);
  }
  checkDuplicateBindings(sf, relPath, isIndex, stats, issues);
  checkExportShape(relPath, isIndex, stats, issues);
}
