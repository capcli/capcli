import ts from "typescript";
import { type SourceEntry, foldStringExpr } from "./ast-shared.core.js";
import { type GateIssue, type GateLockCtx, addNodeIssue, countLines, isProductSrc } from "./types.core.js";

const IPC_FRAME_NAMES: ReadonlySet<string> = new Set(["decodeIpcFrames", "encodeIpcFrame", "decodeIpcRequestFrame"]);
const IPC_OWNER_DIRS: readonly string[] = ["packages/protocol/src/", "packages/wire/src/"];
const PURE_CRYPTO_PACKAGES: ReadonlySet<string> = new Set([
  "engine",
  "io-server",
  "sql-view-server",
  "governance",
  "surface",
  "client",
  "cli",
]);
const SESSION_NAMES: ReadonlySet<string> = new Set(["SqliteSession"]);
const SESSION_OWNER_DIRS: readonly string[] = ["packages/engine/src/", "packages/runtime/src/", "packages/sql-view-server/src/"];
const SESSION_OWNER_FILES: ReadonlySet<string> = new Set(["packages/surface/src/sync-cache.wire.ts"]);
const FILE_WARN_LINES = 400;
const FILE_FAIL_LINES = 600;
const PACKAGE_LINE_CAPS: Readonly<Record<string, number>> = { protocol: 7000, engine: 9000 };

interface LockCtx extends GateLockCtx {
  readonly seen: Set<string>;
}

function pkgOf(rel: string): string {
  return rel.split("/")[1] ?? "";
}

function terminalName(node: ts.Node, checker: ts.TypeChecker, seen = new Set<ts.Symbol>()): string | null {
  if (!ts.isIdentifier(node)) return null;
  const sym = checker.getSymbolAtLocation(node);
  if (sym === undefined) return node.text;
  if (seen.has(sym)) return null;
  seen.add(sym);
  const target = (sym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(sym) : sym;
  const decls = target.getDeclarations() ?? sym.getDeclarations() ?? [];
  for (const decl of decls) {
    if (ts.isImportSpecifier(decl) || ts.isExportSpecifier(decl)) return (decl.propertyName ?? decl.name).text;
    if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined) {
      const inner = terminalNameOfExpr(decl.initializer, checker, seen);
      if (inner !== null) return inner;
    }
    if (ts.isTypeAliasDeclaration(decl)) {
      const inner = terminalNameOfType(decl.type, checker, seen);
      if (inner !== null) return inner;
    }
    if (ts.isBindingElement(decl) && decl.propertyName !== undefined) {
      return ts.isIdentifier(decl.propertyName) || ts.isStringLiteral(decl.propertyName) ? decl.propertyName.text : null;
    }
  }
  return target.name;
}

function terminalNameOfExpr(expr: ts.Expression, checker: ts.TypeChecker, seen: Set<ts.Symbol>): string | null {
  if (ts.isIdentifier(expr)) return terminalName(expr, checker, seen);
  if (ts.isParenthesizedExpression(expr)) return terminalNameOfExpr(expr.expression, checker, seen);
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (ts.isElementAccessExpression(expr)) return foldStringExpr(expr.argumentExpression);
  return null;
}

function terminalNameOfType(typeNode: ts.TypeNode, checker: ts.TypeChecker, seen: Set<ts.Symbol>): string | null {
  if (ts.isParenthesizedTypeNode(typeNode)) return terminalNameOfType(typeNode.type, checker, seen);
  if (ts.isTypeReferenceNode(typeNode)) {
    return ts.isIdentifier(typeNode.typeName) ? terminalName(typeNode.typeName, checker, seen) : typeNode.typeName.right.text;
  }
  if (ts.isImportTypeNode(typeNode) && typeNode.qualifier !== undefined) {
    return ts.isIdentifier(typeNode.qualifier) ? typeNode.qualifier.text : typeNode.qualifier.right.text;
  }
  return null;
}

function flagOnce(ctx: LockCtx, node: ts.Node, rule: string, name: string, message: string): void {
  const key = `${rule}:${name}`;
  if (ctx.seen.has(key)) return;
  ctx.seen.add(key);
  addNodeIssue(ctx.sf, ctx.rel, node, rule, message, ctx.issues);
}

function checkAcquiredName(ctx: LockCtx, node: ts.Node, sourceName: string, resolvedName: string | null): void {
  const names = resolvedName !== null && resolvedName !== sourceName ? [sourceName, resolvedName] : [sourceName];
  for (const name of names) {
    if (IPC_FRAME_NAMES.has(name) && !IPC_OWNER_DIRS.some((dir) => ctx.rel.startsWith(dir))) {
      flagOnce(
        ctx,
        node,
        "ipc-frame-owner",
        name,
        `'${name}' framing is owned solely by @capcli/protocol and @capcli/wire; route frames through the wire owner`,
      );
    }
    if (name.endsWith("Pure") && PURE_CRYPTO_PACKAGES.has(pkgOf(ctx.rel))) {
      flagOnce(
        ctx,
        node,
        "no-pure-crypto",
        name,
        `'${name}' pure crypto forbidden in packages/${pkgOf(ctx.rel)}/src; use native runtime crypto via @capcli/runtime`,
      );
    }
    if (SESSION_NAMES.has(name) && !SESSION_OWNER_DIRS.some((dir) => ctx.rel.startsWith(dir)) && !SESSION_OWNER_FILES.has(ctx.rel)) {
      flagOnce(
        ctx,
        node,
        "no-raw-sqlite-session",
        name,
        `raw '${name}' forbidden outside engine/runtime/sql-view-server and the surface sync-cache owner; use the sealed engine surface`,
      );
    }
  }
}

function checkSpecifier(ctx: LockCtx, node: ts.ImportSpecifier | ts.ExportSpecifier): void {
  const sourceName = (node.propertyName ?? node.name).text;
  checkAcquiredName(ctx, node, sourceName, terminalName(node.name, ctx.checker));
}

function checkBindingElement(ctx: LockCtx, node: ts.BindingElement): void {
  if (node.propertyName === undefined) return;
  if (!ts.isIdentifier(node.propertyName) && !ts.isStringLiteral(node.propertyName)) return;
  checkAcquiredName(ctx, node, node.propertyName.text, null);
}

function checkMemberAccess(ctx: LockCtx, node: ts.Node): void {
  if (ts.isPropertyAccessExpression(node)) checkAcquiredName(ctx, node, node.name.text, null);
  else if (ts.isElementAccessExpression(node)) {
    const folded = foldStringExpr(node.argumentExpression);
    if (folded !== null) checkAcquiredName(ctx, node, folded, null);
  }
}

function checkWrappedAlias(ctx: LockCtx, node: ts.Node): void {
  if (!ts.isVariableDeclaration(node) || node.initializer === undefined || !ts.isIdentifier(node.name)) return;
  const resolved = terminalNameOfExpr(node.initializer, ctx.checker, new Set());
  if (resolved !== null && resolved !== node.name.text) checkAcquiredName(ctx, node, resolved, resolved);
}

function checkTypeReference(ctx: LockCtx, node: ts.Node): void {
  if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName)) return;
  const resolved = terminalName(node.typeName, ctx.checker);
  if (resolved !== null && SESSION_NAMES.has(resolved)) checkAcquiredName(ctx, node, resolved, resolved);
}

function unwrapFreeze(expr: ts.Expression): ts.Expression {
  let curr = expr;
  for (;;) {
    if (ts.isParenthesizedExpression(curr)) {
      curr = curr.expression;
      continue;
    }
    if (ts.isCallExpression(curr) && curr.arguments.length === 1) {
      const callee = curr.expression;
      const isFreeze =
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "freeze") || (ts.isIdentifier(callee) && callee.text === "frozen");
      const arg = curr.arguments[0];
      if (isFreeze && arg !== undefined) {
        curr = arg;
        continue;
      }
    }
    return curr;
  }
}

function isDiagnosticRecordType(typeNode: ts.TypeNode): boolean {
  const inner = ts.isParenthesizedTypeNode(typeNode) ? typeNode.type : typeNode;
  if (!ts.isTypeReferenceNode(inner) || !ts.isIdentifier(inner.typeName)) return false;
  if (inner.typeName.text === "Readonly") {
    const arg = inner.typeArguments?.[0];
    return arg !== undefined && isDiagnosticRecordType(arg);
  }
  if (inner.typeName.text !== "Record") return false;
  const keyArg = inner.typeArguments?.[0];
  return (
    keyArg !== undefined && ts.isTypeReferenceNode(keyArg) && ts.isIdentifier(keyArg.typeName) && keyArg.typeName.text === "DiagnosticCode"
  );
}

function checkDiagnosticMetaDecl(ctx: LockCtx, decl: ts.VariableDeclaration): void {
  const init = decl.initializer === undefined ? null : unwrapFreeze(decl.initializer);
  const satisfiesOk =
    init !== null && ts.isSatisfiesExpression(init) && isDiagnosticRecordType(init.type) && ts.isObjectLiteralExpression(init.expression);
  if (!satisfiesOk) {
    addNodeIssue(
      ctx.sf,
      ctx.rel,
      decl,
      "diagnostic-meta-closed",
      "DIAGNOSTIC_META must be an object literal closed by satisfies Record<DiagnosticCode, ...>; array, index-keyed, or open Record forms forbidden",
      ctx.issues,
    );
    return;
  }
  const object = init.expression;
  if (!ts.isObjectLiteralExpression(object)) return;
  for (const prop of object.properties) {
    if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) {
      addNodeIssue(
        ctx.sf,
        ctx.rel,
        prop,
        "diagnostic-meta-closed",
        "DIAGNOSTIC_META must be a closed literal record; spread or computed keys forbidden",
        ctx.issues,
      );
    }
  }
}

function checkDiagnosticCodesDecl(ctx: LockCtx, decl: ts.VariableDeclaration): void {
  const init = decl.initializer === undefined ? null : unwrapFreeze(decl.initializer);
  if (init !== null && ts.isCallExpression(init)) return;
  addNodeIssue(
    ctx.sf,
    ctx.rel,
    decl,
    "diagnostic-meta-closed",
    "DIAGNOSTIC_CODES must be derived from DIAGNOSTIC_META keys; a literal code list is a second source of truth",
    ctx.issues,
  );
}

function isIndexLikeArg(ctx: LockCtx, arg: ts.Expression): boolean {
  if (ts.isNumericLiteral(arg)) return true;
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return false;
  let indexLike = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "indexOf")
      indexLike = true;
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.PlusToken ||
        node.operatorToken.kind === ts.SyntaxKind.MinusToken ||
        node.operatorToken.kind === ts.SyntaxKind.AsteriskToken)
    )
      indexLike = true;
    if (ts.isIdentifier(node) && /(?:index|idx)$/i.test(node.text)) indexLike = true;
    ts.forEachChild(node, visit);
  };
  visit(arg);
  if (indexLike) return true;
  const flags = ctx.checker.getTypeAtLocation(arg).flags;
  const openFlags = ts.TypeFlags.Number | ts.TypeFlags.String | ts.TypeFlags.Any;
  return (flags & openFlags) !== 0;
}

function checkDiagnosticMetaLookup(ctx: LockCtx, node: ts.Node): void {
  if (!ts.isElementAccessExpression(node) || !ts.isIdentifier(node.expression)) return;
  const receiver = terminalName(node.expression, ctx.checker);
  if (receiver !== "DIAGNOSTIC_META" && node.expression.text !== "DIAGNOSTIC_META") return;
  if (!isIndexLikeArg(ctx, node.argumentExpression)) return;
  addNodeIssue(
    ctx.sf,
    ctx.rel,
    node,
    "diagnostic-meta-closed",
    "DIAGNOSTIC_META index-based lookup forbidden; key the closed record by DiagnosticCode directly",
    ctx.issues,
  );
}

function checkEntryLocks(
  entry: SourceEntry,
  checker: ts.TypeChecker,
  issues: GateIssue[],
  metaDecls: { rel: string; count: number },
): void {
  if (!isProductSrc(entry.rel)) return;
  const ctx: LockCtx = { sf: entry.sf, rel: entry.rel, checker, issues, seen: new Set<string>() };
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) checkSpecifier(ctx, node);
    else if (ts.isBindingElement(node)) checkBindingElement(ctx, node);
    checkMemberAccess(ctx, node);
    checkWrappedAlias(ctx, node);
    checkTypeReference(ctx, node);
    checkDiagnosticMetaLookup(ctx, node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "DIAGNOSTIC_META") {
      metaDecls.count++;
      metaDecls.rel = entry.rel;
      checkDiagnosticMetaDecl(ctx, node);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "DIAGNOSTIC_CODES")
      checkDiagnosticCodesDecl(ctx, node);
    ts.forEachChild(node, visit);
  };
  visit(entry.sf);
}

function checkSizeCeilings(entries: readonly SourceEntry[], issues: GateIssue[]): void {
  const totals = new Map<string, number>();
  for (const entry of entries) {
    if (!isProductSrc(entry.rel) || entry.rel.endsWith(".d.ts")) continue;
    const lines = countLines(entry.sf.text);
    const pkg = pkgOf(entry.rel);
    totals.set(pkg, (totals.get(pkg) ?? 0) + lines);
    if (lines > FILE_FAIL_LINES) {
      issues.push({
        file: entry.rel,
        line: 1,
        col: 1,
        rule: "file-size-ceiling",
        message: `${lines} LOC exceeds the ${FILE_FAIL_LINES} LOC hard ceiling for non-generated src files`,
      });
    } else if (lines > FILE_WARN_LINES) {
      issues.push({
        file: entry.rel,
        line: 1,
        col: 1,
        rule: "file-size-warn",
        message: `${lines} LOC exceeds the ${FILE_WARN_LINES} LOC soft ceiling for non-generated src files`,
        severity: "warn",
      });
    }
  }
  for (const [pkg, cap] of Object.entries(PACKAGE_LINE_CAPS)) {
    const total = totals.get(pkg) ?? 0;
    if (total > cap) {
      issues.push({
        file: `packages/${pkg}/src/index.ts`,
        line: 1,
        col: 1,
        rule: "package-size-ceiling",
        message: `packages/${pkg}/src totals ${total} LOC, exceeding the ${cap} LOC cap`,
      });
    }
  }
}

export function checkDedup6Locks(entries: readonly SourceEntry[], checker: ts.TypeChecker, issues: GateIssue[]): void {
  const metaDecls = { rel: "packages/protocol/src/diagnostics.core.ts", count: 0 };
  for (const entry of entries) checkEntryLocks(entry, checker, issues, metaDecls);
  if (metaDecls.count !== 1 || metaDecls.rel !== "packages/protocol/src/diagnostics.core.ts") {
    issues.push({
      file: "packages/protocol/src/diagnostics.core.ts",
      line: 1,
      col: 1,
      rule: "diagnostic-meta-closed",
      message: `DIAGNOSTIC_META must be declared exactly once in packages/protocol/src/diagnostics.core.ts, found ${metaDecls.count} declaration(s) last in ${metaDecls.rel}`,
    });
  }
  checkSizeCeilings(entries, issues);
}
