import ts from "typescript";
import { type SourceEntry, foldStringExpr, isExported, moduleSpecifierOf } from "./ast-shared.core.js";
import { type GateIssue, type GateLockCtx, addNodeIssue, countLines, isProductSrc, isRuntimeAdapterPath } from "./types.core.js";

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
const DERIVED_TYPE_OPERATORS: ReadonlySet<string> = new Set([
  "ReturnType",
  "Parameters",
  "Awaited",
  "InstanceType",
  "ConstructorParameters",
]);
const TYPE_DERIVATION_HEADS: ReadonlySet<string> = new Set([
  "Array",
  "Exclude",
  "Extract",
  "Map",
  "NonNullable",
  "Omit",
  "Partial",
  "Pick",
  "Promise",
  "Readonly",
  "Record",
  "Required",
  "Set",
  "WeakMap",
  "WeakSet",
]);
const MODULE_STAMP_NAMES: ReadonlySet<string> = new Set([
  "ModuleFields",
  "stampLoadedCells",
  "deriveStampCore",
  "EntityStampCore",
  "assertCellModuleStampsCore",
]);
const STORED_MODULE_TYPES: ReadonlySet<string> = new Set(["RegistryCellEntry", "BundleCellSchema", "BundleViewSchema"]);
const SVC_FORBIDDEN_PACKAGES: readonly string[] = ["@capcli/governance", "@capcli/surface", "typescript"];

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
    if (MODULE_STAMP_NAMES.has(name)) {
      flagOnce(
        ctx,
        node,
        "module-stamp-ssot",
        name,
        `'${name}' module stamp forbidden; module ownership derives solely from SystemManifest.modules exports`,
      );
    }
    if (name === "ApplySeam") {
      flagOnce(ctx, node, "no-seam-interface", name, "'ApplySeam' callback-seam interface forbidden; pass explicit apply inputs");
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
  if (!ts.isTypeReferenceNode(node)) return;
  const resolved = ts.isIdentifier(node.typeName) ? terminalName(node.typeName, ctx.checker) : node.typeName.right.text;
  if (resolved !== null && (SESSION_NAMES.has(resolved) || MODULE_STAMP_NAMES.has(resolved) || resolved === "ApplySeam"))
    checkAcquiredName(ctx, node, resolved, resolved);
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

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let curr = expr;
  for (;;) {
    if (
      ts.isParenthesizedExpression(curr) ||
      ts.isAsExpression(curr) ||
      ts.isSatisfiesExpression(curr) ||
      ts.isNonNullExpression(curr) ||
      ts.isAwaitExpression(curr)
    ) {
      curr = curr.expression;
      continue;
    }
    return curr;
  }
}

function unwrapTypeNode(typeNode: ts.TypeNode): ts.TypeNode {
  let curr = typeNode;
  while (ts.isParenthesizedTypeNode(curr)) curr = curr.type;
  return curr;
}

function resolveRel(fromRel: string, spec: string): string {
  const parts = fromRel.split("/").slice(0, -1);
  for (const part of spec.split("/")) {
    if (part === "." || part === "") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function packageKeyOf(rel: string): string {
  return rel.split("/").slice(0, 2).join("/");
}

function isCrossPackageSpec(ctx: LockCtx, spec: string): boolean {
  if (!spec.startsWith(".")) return true;
  return packageKeyOf(resolveRel(ctx.rel, spec)) !== packageKeyOf(ctx.rel);
}

interface ImportInfo {
  readonly spec: string;
  readonly sourceName: string;
}

function importDeclSpec(decl: ts.Declaration): string | null {
  let curr: ts.Node | undefined = decl;
  while (curr !== undefined) {
    if (ts.isImportDeclaration(curr)) return ts.isStringLiteral(curr.moduleSpecifier) ? curr.moduleSpecifier.text : null;
    curr = curr.parent;
  }
  return null;
}

function dynamicImportSpec(expr: ts.Expression): string | null {
  const inner = unwrapExpr(expr);
  if (!ts.isCallExpression(inner) || inner.expression.kind !== ts.SyntaxKind.ImportKeyword) return null;
  const arg = inner.arguments[0];
  return arg === undefined ? null : foldStringExpr(arg);
}

function importInfoOfExpr(expr: ts.Expression, checker: ts.TypeChecker, seen: Set<ts.Symbol>): ImportInfo | null {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner)) return importInfoOf(inner, checker, seen);
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    const prop = ts.isPropertyAccessExpression(inner) ? inner.name.text : foldStringExpr(inner.argumentExpression);
    const spec = dynamicImportSpec(inner.expression);
    if (spec !== null && prop !== null) return { spec, sourceName: prop };
    const base = importInfoOfExpr(inner.expression, checker, seen);
    return base !== null && prop !== null ? { spec: base.spec, sourceName: prop } : null;
  }
  if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === "bind")
    return importInfoOfExpr(inner.expression.expression, checker, seen);
  return null;
}

function importInfoOfType(typeNode: ts.TypeNode, checker: ts.TypeChecker, seen: Set<ts.Symbol>): ImportInfo | null {
  const inner = unwrapTypeNode(typeNode);
  if (ts.isImportTypeNode(inner)) {
    const spec = ts.isLiteralTypeNode(inner.argument) && ts.isStringLiteral(inner.argument.literal) ? inner.argument.literal.text : null;
    const qualifier = inner.qualifier;
    const name = qualifier === undefined ? "" : ts.isIdentifier(qualifier) ? qualifier.text : qualifier.right.text;
    return spec === null ? null : { spec, sourceName: name };
  }
  if (!ts.isTypeReferenceNode(inner)) return null;
  return ts.isIdentifier(inner.typeName)
    ? importInfoOf(inner.typeName, checker, seen)
    : importInfoOfQualified(inner.typeName, checker, seen);
}

function importInfoOfQualified(name: ts.QualifiedName, checker: ts.TypeChecker, seen: Set<ts.Symbol>): ImportInfo | null {
  if (!ts.isIdentifier(name.left)) return importInfoOfQualified(name.left, checker, seen);
  const base = importInfoOf(name.left, checker, seen);
  return base === null ? null : { spec: base.spec, sourceName: name.right.text };
}

function importInfoOf(node: ts.Identifier, checker: ts.TypeChecker, seen = new Set<ts.Symbol>()): ImportInfo | null {
  const sym = checker.getSymbolAtLocation(node);
  if (sym === undefined || seen.has(sym)) return null;
  seen.add(sym);
  for (const decl of sym.getDeclarations() ?? []) {
    if (ts.isImportSpecifier(decl)) {
      const spec = importDeclSpec(decl);
      if (spec !== null) return { spec, sourceName: (decl.propertyName ?? decl.name).text };
    } else if (ts.isNamespaceImport(decl) || ts.isImportClause(decl)) {
      const spec = importDeclSpec(decl);
      if (spec !== null) return { spec, sourceName: node.text };
    } else if (ts.isExportSpecifier(decl)) {
      const parent = decl.parent.parent;
      if (ts.isExportDeclaration(parent) && parent.moduleSpecifier !== undefined && ts.isStringLiteral(parent.moduleSpecifier))
        return { spec: parent.moduleSpecifier.text, sourceName: (decl.propertyName ?? decl.name).text };
      const localTarget = checker.getExportSpecifierLocalTargetSymbol(decl);
      if (localTarget !== undefined && !seen.has(localTarget)) {
        seen.add(localTarget);
        for (const targetDecl of localTarget.getDeclarations() ?? []) {
          if (ts.isImportSpecifier(targetDecl)) {
            const spec = importDeclSpec(targetDecl);
            if (spec !== null) return { spec, sourceName: (targetDecl.propertyName ?? targetDecl.name).text };
          }
        }
      }
      const innerName = decl.propertyName ?? decl.name;
      const inner = ts.isIdentifier(innerName) && innerName !== node ? importInfoOf(innerName, checker, seen) : null;
      if (inner !== null) return inner;
    } else if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined) {
      const inner = importInfoOfExpr(decl.initializer, checker, seen);
      if (inner !== null) return inner;
    } else if (ts.isTypeAliasDeclaration(decl)) {
      const inner = importInfoOfType(decl.type, checker, seen);
      if (inner !== null) return inner;
    } else if (ts.isBindingElement(decl) && decl.propertyName !== undefined) {
      const varDecl = decl.parent.parent;
      if (ts.isVariableDeclaration(varDecl) && varDecl.initializer !== undefined) {
        const prop = ts.isIdentifier(decl.propertyName) || ts.isStringLiteral(decl.propertyName) ? decl.propertyName.text : null;
        const spec = dynamicImportSpec(varDecl.initializer);
        if (spec !== null && prop !== null) return { spec, sourceName: prop };
        const base = importInfoOfExpr(varDecl.initializer, checker, seen);
        if (base !== null && prop !== null) return { spec: base.spec, sourceName: prop };
      }
    }
  }
  return null;
}

function checkDerivedTypeOperator(ctx: LockCtx, node: ts.Node): void {
  let name: string | null = null;
  if (ts.isTypeReferenceNode(node)) {
    if (ts.isIdentifier(node.typeName)) name = terminalName(node.typeName, ctx.checker) ?? node.typeName.text;
    else name = node.typeName.right.text;
  } else if (ts.isImportTypeNode(node) && node.qualifier !== undefined) {
    name = ts.isIdentifier(node.qualifier) ? node.qualifier.text : node.qualifier.right.text;
  }
  if (name === null || !DERIVED_TYPE_OPERATORS.has(name)) return;
  addNodeIssue(
    ctx.sf,
    ctx.rel,
    node,
    "no-derived-type-operator",
    `'${name}<...>' derived type operator forbidden in product src; declare the canonical named type at its owner`,
    ctx.issues,
  );
}

function passthroughIssue(ctx: LockCtx, node: ts.Node, message: string): void {
  addNodeIssue(ctx.sf, ctx.rel, node, "no-passthrough-alias", message, ctx.issues);
}

function checkPassthroughTypeAlias(ctx: LockCtx, node: ts.TypeAliasDeclaration): void {
  if (!isExported(node)) return;
  const rhs = unwrapTypeNode(node.type);
  if (!ts.isTypeReferenceNode(rhs) && !ts.isImportTypeNode(rhs)) return;
  let head = "";
  if (ts.isTypeReferenceNode(rhs))
    head = ts.isIdentifier(rhs.typeName) ? (terminalName(rhs.typeName, ctx.checker) ?? rhs.typeName.text) : rhs.typeName.right.text;
  else if (rhs.qualifier !== undefined) head = ts.isIdentifier(rhs.qualifier) ? rhs.qualifier.text : rhs.qualifier.right.text;
  if (TYPE_DERIVATION_HEADS.has(head)) return;
  const info = importInfoOfType(rhs, ctx.checker, new Set());
  if (info === null) return;
  const hasArgs = ts.isTypeReferenceNode(rhs) && rhs.typeArguments !== undefined && rhs.typeArguments.length > 0;
  if (!hasArgs || isCrossPackageSpec(ctx, info.spec)) {
    passthroughIssue(
      ctx,
      node,
      `pass-through type alias '${node.name.text}' for imported '${info.sourceName}' from '${info.spec}' forbidden; use the canonical type directly`,
    );
  }
}

function checkPassthroughInterface(ctx: LockCtx, node: ts.InterfaceDeclaration): void {
  if (!isExported(node) || node.members.length !== 0) return;
  const clause = node.heritageClauses?.find((c) => c.token === ts.SyntaxKind.ExtendsKeyword);
  if (clause === undefined || clause.types.length !== 1) return;
  const base = clause.types[0];
  if (base === undefined || !ts.isIdentifier(base.expression)) return;
  const info = importInfoOf(base.expression, ctx.checker);
  if (info === null) return;
  const hasArgs = base.typeArguments !== undefined && base.typeArguments.length > 0;
  if (!hasArgs || isCrossPackageSpec(ctx, info.spec)) {
    passthroughIssue(
      ctx,
      node,
      `empty interface '${node.name.text}' extending imported '${info.sourceName}' from '${info.spec}' is a pass-through alias; use the canonical type directly`,
    );
  }
}

function checkPassthroughExport(ctx: LockCtx, node: ts.ExportDeclaration): void {
  if (node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
    const spec = node.moduleSpecifier.text;
    if (!isCrossPackageSpec(ctx, spec)) return;
    if (node.exportClause === undefined || !ts.isNamedExports(node.exportClause)) {
      passthroughIssue(ctx, node, `wildcard re-export from '${spec}' forbidden; symbols are exported only by their owning package`);
      return;
    }
    for (const el of node.exportClause.elements) {
      passthroughIssue(
        ctx,
        el,
        `re-export of '${(el.propertyName ?? el.name).text}' from '${spec}' forbidden; symbols are exported only by their owning package`,
      );
    }
    return;
  }
  if (node.exportClause === undefined || !ts.isNamedExports(node.exportClause)) return;
  for (const el of node.exportClause.elements) {
    const elName = el.propertyName ?? el.name;
    let info = ts.isIdentifier(elName) ? importInfoOf(elName, ctx.checker) : null;
    if (info === null) {
      const localTarget = ctx.checker.getExportSpecifierLocalTargetSymbol(el);
      for (const targetDecl of localTarget?.getDeclarations() ?? []) {
        if (ts.isImportSpecifier(targetDecl)) {
          const spec = importDeclSpec(targetDecl);
          if (spec !== null) info = { spec, sourceName: (targetDecl.propertyName ?? targetDecl.name).text };
        }
      }
    }
    if (info !== null && isCrossPackageSpec(ctx, info.spec)) {
      passthroughIssue(
        ctx,
        el,
        `re-export of imported '${info.sourceName}' from '${info.spec}' forbidden; symbols are exported only by their owning package`,
      );
    }
  }
}

function checkPassthroughConst(ctx: LockCtx, node: ts.VariableDeclaration): void {
  const stmt = node.parent.parent;
  if (!ts.isVariableStatement(stmt) || !isExported(stmt) || node.initializer === undefined || !ts.isIdentifier(node.name)) return;
  const info = importInfoOfExpr(node.initializer, ctx.checker, new Set());
  if (info === null) return;
  passthroughIssue(
    ctx,
    node,
    `exported alias '${node.name.text}' for imported '${info.sourceName}' from '${info.spec}' forbidden; export the canonical name from its owner`,
  );
}

function forwardedCall(fn: ts.FunctionLikeDeclaration): ts.CallExpression | null {
  if (fn.body === undefined) return null;
  let expr: ts.Expression | undefined;
  if (!ts.isBlock(fn.body)) expr = fn.body;
  else if (fn.body.statements.length === 1) {
    const only = fn.body.statements[0];
    if (only !== undefined && ts.isReturnStatement(only)) expr = only.expression;
    else if (only !== undefined && ts.isExpressionStatement(only)) expr = only.expression;
  }
  if (expr === undefined) return null;
  let inner = unwrapExpr(expr);
  if (ts.isVoidExpression(inner)) inner = unwrapExpr(inner.expression);
  if (!ts.isCallExpression(inner)) return null;
  if (inner.arguments.length !== fn.parameters.length) return null;
  const forwarded = fn.parameters.every((param, i) => {
    const arg = inner.arguments[i];
    if (arg === undefined || !ts.isIdentifier(param.name)) return false;
    if (param.dotDotDotToken !== undefined)
      return ts.isSpreadElement(arg) && ts.isIdentifier(arg.expression) && arg.expression.text === param.name.text;
    return ts.isIdentifier(arg) && arg.text === param.name.text;
  });
  return forwarded ? inner : null;
}

function checkPassthroughFunction(ctx: LockCtx, node: ts.Node, fn: ts.FunctionLikeDeclaration, wrapperName: string | undefined): void {
  const call = forwardedCall(fn);
  if (call === null) return;
  const callee = unwrapExpr(call.expression);
  let calleeName: string | null = null;
  if (ts.isIdentifier(callee)) calleeName = callee.text;
  else if (
    (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
    ts.isIdentifier(callee.expression) &&
    importInfoOf(callee.expression, ctx.checker) !== null
  ) {
    calleeName = ts.isPropertyAccessExpression(callee) ? callee.name.text : foldStringExpr(callee.argumentExpression);
  }
  if (calleeName === null || calleeName === wrapperName) return;
  if (ts.isIdentifier(callee) && isRuntimeAdapterPath(ctx.rel)) {
    const info = importInfoOf(callee, ctx.checker);
    if (info !== null && (info.spec.startsWith("node:") || info.spec.startsWith("bun:"))) return;
  }
  addNodeIssue(
    ctx.sf,
    ctx.rel,
    node,
    "no-passthrough-function",
    `one-line pass-through function '${wrapperName ?? calleeName}' forwarding every argument to '${calleeName}' forbidden; call the canonical function directly`,
    ctx.issues,
  );
}

function checkExportedFunctionLike(ctx: LockCtx, node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && isExported(node)) checkPassthroughFunction(ctx, node, node, node.name?.text);
  else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
    const stmt = node.parent.parent;
    const init = unwrapExpr(node.initializer);
    if (ts.isVariableStatement(stmt) && isExported(stmt) && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)))
      checkPassthroughFunction(ctx, node, init, node.name.text);
  } else if (
    ts.isExportDeclaration(node) &&
    node.moduleSpecifier === undefined &&
    node.exportClause !== undefined &&
    ts.isNamedExports(node.exportClause)
  ) {
    for (const el of node.exportClause.elements) {
      const sym = ctx.checker.getExportSpecifierLocalTargetSymbol(el) ?? ctx.checker.getSymbolAtLocation(el.propertyName ?? el.name);
      for (const decl of sym?.getDeclarations() ?? []) {
        if (ts.isFunctionDeclaration(decl)) checkPassthroughFunction(ctx, el, decl, el.name.text);
        else if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined) {
          const init = unwrapExpr(decl.initializer);
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) checkPassthroughFunction(ctx, el, init, el.name.text);
          else {
            const info = importInfoOfExpr(decl.initializer, ctx.checker, new Set());
            if (info !== null && isCrossPackageSpec(ctx, info.spec))
              passthroughIssue(
                ctx,
                el,
                `re-export of alias '${el.name.text}' for imported '${info.sourceName}' from '${info.spec}' forbidden`,
              );
          }
        } else if (ts.isTypeAliasDeclaration(decl) && !isExported(decl)) {
          const rhs = unwrapTypeNode(decl.type);
          if (ts.isTypeReferenceNode(rhs) || ts.isImportTypeNode(rhs)) {
            const info = importInfoOfType(rhs, ctx.checker, new Set());
            if (info !== null && isCrossPackageSpec(ctx, info.spec))
              passthroughIssue(
                ctx,
                el,
                `re-export of type alias '${el.name.text}' for imported '${info.sourceName}' from '${info.spec}' forbidden`,
              );
          }
        }
      }
    }
  }
}

function receiverKind(ctx: LockCtx, expr: ts.Expression, seen = new Set<ts.Symbol>()): "meta" | "codes" | "metaObject" | null {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner)) {
    const terminal = terminalName(inner, ctx.checker);
    if (terminal === "DIAGNOSTIC_META" || inner.text === "DIAGNOSTIC_META") return "meta";
    if (terminal === "DIAGNOSTIC_CODES" || inner.text === "DIAGNOSTIC_CODES") return "codes";
    const sym = ctx.checker.getSymbolAtLocation(inner);
    if (sym === undefined || seen.has(sym)) return null;
    seen.add(sym);
    for (const decl of sym.getDeclarations() ?? []) {
      if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined) {
        const kind = receiverKind(ctx, decl.initializer, seen);
        if (kind !== null) return kind;
      }
    }
    return null;
  }
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    const prop = ts.isPropertyAccessExpression(inner) ? inner.name.text : foldStringExpr(inner.argumentExpression);
    if (prop === "DIAGNOSTIC_META") return "meta";
    if (prop === "DIAGNOSTIC_CODES") return "codes";
    return null;
  }
  if (ts.isCallExpression(inner)) {
    const callee = unwrapExpr(inner.expression);
    if (ts.isPropertyAccessExpression(callee) && ["keys", "values", "entries"].includes(callee.name.text)) {
      const arg = inner.arguments[0];
      if (arg !== undefined && receiverKind(ctx, arg, seen) === "meta") return "metaObject";
    }
    if (ts.isIdentifier(callee) && callee.text === "frozen") {
      const arg = inner.arguments[0];
      return arg === undefined ? null : receiverKind(ctx, arg, seen);
    }
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "freeze") {
      const arg = inner.arguments[0];
      return arg === undefined ? null : receiverKind(ctx, arg, seen);
    }
  }
  return null;
}

function diagnosticIssue(ctx: LockCtx, node: ts.Node, message: string): void {
  addNodeIssue(ctx.sf, ctx.rel, node, "diagnostic-meta-closed", message, ctx.issues);
}

function checkDiagnosticPositional(ctx: LockCtx, node: ts.Node): void {
  if (ts.isElementAccessExpression(node)) {
    const kind = receiverKind(ctx, node.expression);
    if (kind === "meta" && isIndexLikeArg(ctx, node.argumentExpression))
      diagnosticIssue(ctx, node, "DIAGNOSTIC_META index-based lookup forbidden; key the closed record by DiagnosticCode directly");
    else if (kind === "codes" && isIndexLikeArg(ctx, node.argumentExpression))
      diagnosticIssue(ctx, node, "DIAGNOSTIC_CODES positional indexing forbidden; key DIAGNOSTIC_META by DiagnosticCode directly");
    else if (kind === "metaObject")
      diagnosticIssue(
        ctx,
        node,
        "positional indexing into Object.keys/values/entries(DIAGNOSTIC_META) forbidden; key by DiagnosticCode directly",
      );
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const method = node.expression.name.text;
    const kind = receiverKind(ctx, node.expression.expression);
    if (kind === "codes" && ["indexOf", "findIndex", "entries", "keys"].includes(method))
      diagnosticIssue(
        ctx,
        node,
        `DIAGNOSTIC_CODES.${method} positional derivation forbidden; key DIAGNOSTIC_META by DiagnosticCode directly`,
      );
    if ((kind === "codes" || kind === "metaObject") && ["forEach", "map", "filter", "flatMap"].includes(method)) {
      const callback = node.arguments[0] === undefined ? null : unwrapExpr(node.arguments[0]);
      if (callback !== null && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && callback.parameters.length >= 2)
        diagnosticIssue(
          ctx,
          node,
          "positional (value, index) iteration over diagnostic codes forbidden; key DIAGNOSTIC_META by DiagnosticCode directly",
        );
    }
  }
  if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
    const decl = node.initializer.declarations[0];
    const expr = unwrapExpr(node.expression);
    const entriesReceiver =
      ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === "entries"
        ? expr.expression.expression
        : undefined;
    if (
      decl !== undefined &&
      ts.isArrayBindingPattern(decl.name) &&
      decl.name.elements.length >= 2 &&
      ((entriesReceiver !== undefined && receiverKind(ctx, entriesReceiver) === "codes") ||
        receiverKind(ctx, node.expression) === "metaObject")
    )
      diagnosticIssue(
        ctx,
        node,
        "positional [index, code] destructuring over diagnostic codes forbidden; key DIAGNOSTIC_META by DiagnosticCode directly",
      );
  }
  const declName =
    (ts.isFunctionDeclaration(node) ||
      ts.isVariableDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isInterfaceDeclaration(node)) &&
    node.name !== undefined &&
    ts.isIdentifier(node.name)
      ? node.name.text
      : null;
  if (declName === "diagnosticRecord")
    diagnosticIssue(
      ctx,
      node,
      "diagnosticRecord positional (code, index) builder forbidden; derive records from DIAGNOSTIC_META keyed by DiagnosticCode",
    );
  if (ctx.rel !== "packages/protocol/src/diagnostics.core.ts" || declName === "diagnosticRecord") return;
  const params =
    ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)
      ? node.parameters
      : ts.isFunctionTypeNode(node)
        ? node.parameters
        : null;
  if (params === null || params.length < 2) return;
  const hasCode = params.some(
    (param) =>
      param.type !== undefined &&
      ts.isTypeReferenceNode(unwrapTypeNode(param.type)) &&
      terminalNameOfType(param.type, ctx.checker, new Set()) === "DiagnosticCode",
  );
  const hasNumber = params.some((param) => param.type !== undefined && unwrapTypeNode(param.type).kind === ts.SyntaxKind.NumberKeyword);
  if (hasCode && hasNumber)
    diagnosticIssue(
      ctx,
      node,
      "positional (DiagnosticCode, number) signature in diagnostics.core.ts forbidden; key DIAGNOSTIC_META by DiagnosticCode directly",
    );
}

function memberNames(members: readonly ts.TypeElement[]): string[] {
  return members.flatMap((member) =>
    member.name !== undefined && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) ? [member.name.text] : [],
  );
}

function typeLiteralMembers(typeNode: ts.TypeNode, out: string[][]): void {
  const inner = unwrapTypeNode(typeNode);
  if (ts.isTypeLiteralNode(inner)) out.push(memberNames(inner.members));
  else if (ts.isIntersectionTypeNode(inner) || ts.isUnionTypeNode(inner)) for (const part of inner.types) typeLiteralMembers(part, out);
}

function checkModuleStampShape(ctx: LockCtx, node: ts.InterfaceDeclaration | ts.TypeAliasDeclaration): void {
  const groups: string[][] = [];
  if (ts.isInterfaceDeclaration(node)) groups.push(memberNames(node.members));
  else typeLiteralMembers(node.type, groups);
  const flat = groups.flat();
  const exactStamp =
    /(?:Stamp|Fields)/.test(node.name.text) &&
    groups.some((group) => group.length === 2 && group.includes("module") && group.includes("visibility"));
  const storedName = STORED_MODULE_TYPES.has(node.name.text) || /^(?:Registry.*Entry|Bundle.*Schema)$/.test(node.name.text);
  if (exactStamp || (storedName && (flat.includes("module") || flat.includes("visibility")))) {
    flagOnce(
      ctx,
      node,
      "module-stamp-ssot",
      node.name.text,
      `module/visibility stamp fields on '${node.name.text}' forbidden; module ownership derives solely from SystemManifest.modules exports`,
    );
  }
}

function typeNamesOf(ctx: LockCtx, expr: ts.Expression): string[] {
  const type = ctx.checker.getTypeAtLocation(expr);
  const names = new Set<string>();
  const collect = (curr: ts.Type): void => {
    if (curr.symbol !== undefined) names.add(curr.symbol.name);
    if (curr.aliasSymbol !== undefined) names.add(curr.aliasSymbol.name);
    if (curr.isUnion()) for (const part of curr.types) collect(part);
  };
  collect(type);
  return [...names];
}

function checkStoredModuleRead(ctx: LockCtx, node: ts.Node): void {
  let receiver: ts.Expression | null = null;
  let prop: string | null = null;
  if (ts.isPropertyAccessExpression(node)) {
    receiver = node.expression;
    prop = node.name.text;
  } else if (ts.isElementAccessExpression(node)) {
    receiver = node.expression;
    prop = foldStringExpr(node.argumentExpression);
  } else if (ts.isBindingElement(node)) {
    const propName = node.propertyName ?? node.name;
    prop = ts.isIdentifier(propName) || ts.isStringLiteral(propName) ? propName.text : null;
    const varDecl = node.parent.parent;
    if (ts.isVariableDeclaration(varDecl) && varDecl.initializer !== undefined) receiver = varDecl.initializer;
  }
  if (receiver === null || (prop !== "module" && prop !== "visibility")) return;
  const inner = unwrapExpr(receiver);
  const receiverName = ts.isIdentifier(inner) ? inner.text : null;
  const stored = typeNamesOf(ctx, inner).some((name) => STORED_MODULE_TYPES.has(name));
  if (!stored && receiverName !== "cell" && receiverName !== "entry") return;
  if (!stored && receiverName !== null) {
    const names = typeNamesOf(ctx, inner);
    if (names.some((name) => /Descriptor|ManifestEntry|Options|Opts|Input/.test(name))) return;
  }
  addNodeIssue(
    ctx.sf,
    ctx.rel,
    node,
    "module-stamp-ssot",
    `'${receiverName ?? "stored entry"}.${prop}' stamp read forbidden; derive module ownership from SystemManifest.modules exports`,
    ctx.issues,
  );
}

function checkSeamDecl(ctx: LockCtx, node: ts.Node): void {
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
    if (node.name.text === "ApplySeam" || (ctx.rel.startsWith("packages/governance/src/") && node.name.text.endsWith("Seam"))) {
      flagOnce(
        ctx,
        node,
        "no-seam-interface",
        node.name.text,
        `callback-seam interface '${node.name.text}' forbidden in the governance apply path; pass explicit apply inputs`,
      );
      return;
    }
    if (ctx.rel === "packages/governance/src/apply.wire.ts") {
      const groups: ts.TypeElement[][] = [];
      if (ts.isInterfaceDeclaration(node)) groups.push([...node.members]);
      else {
        const inner = unwrapTypeNode(node.type);
        if (ts.isTypeLiteralNode(inner)) groups.push([...inner.members]);
      }
      const hasOptionalVaultCheck = groups
        .flat()
        .some(
          (member) =>
            member.name !== undefined &&
            ts.isIdentifier(member.name) &&
            member.name.text === "vaultCheck" &&
            member.questionToken !== undefined,
        );
      if (hasOptionalVaultCheck)
        flagOnce(
          ctx,
          node,
          "no-seam-interface",
          node.name.text,
          `optional vaultCheck seam field on '${node.name.text}' forbidden; pass explicit apply inputs`,
        );
    }
  }
  if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.name.text === "seam" && ctx.rel.startsWith("packages/governance/src/"))
    addNodeIssue(
      ctx.sf,
      ctx.rel,
      node,
      "no-seam-interface",
      "governance 'seam' parameter forbidden; pass explicit apply inputs",
      ctx.issues,
    );
}

function isNoopFunction(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr);
  if (!ts.isArrowFunction(inner) && !ts.isFunctionExpression(inner)) return false;
  if (!ts.isBlock(inner.body)) {
    const body = unwrapExpr(inner.body);
    return body.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isIdentifier(body) && body.text === "undefined");
  }
  if (inner.body.statements.length === 0) return true;
  const only = inner.body.statements[0];
  return inner.body.statements.length === 1 && only !== undefined && ts.isReturnStatement(only) && only.expression === undefined;
}

function isOptionalMutableBox(typeNode: ts.TypeNode | undefined): boolean {
  if (typeNode === undefined) return false;
  const inner = unwrapTypeNode(typeNode);
  if (!ts.isTypeLiteralNode(inner) || inner.members.length === 0) return false;
  return inner.members.every(
    (member) =>
      ts.isPropertySignature(member) &&
      member.questionToken !== undefined &&
      !(member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword) ?? false),
  );
}

function typeHasMember(typeNode: ts.TypeNode | undefined, name: string): boolean {
  if (typeNode === undefined) return false;
  const inner = unwrapTypeNode(typeNode);
  return ts.isTypeLiteralNode(inner) && memberNames(inner.members).includes(name);
}

function checkRefBox(ctx: LockCtx, node: ts.Node, assignedNames: ReadonlySet<string>): void {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
    const list = node.parent;
    const mutable = (list.flags & ts.NodeFlags.Const) === 0;
    if (mutable && isNoopFunction(node.initializer) && assignedNames.has(node.name.text)) {
      addNodeIssue(
        ctx.sf,
        ctx.rel,
        node,
        "mutable-ref-box",
        `mutable noop callback box '${node.name.text}' reassigned later forbidden; return the callback or use an explicit optional`,
        ctx.issues,
      );
      return;
    }
    const init = unwrapExpr(node.initializer);
    if (
      ctx.rel.startsWith("packages/surface/src/") &&
      isOptionalMutableBox(node.type) &&
      ts.isObjectLiteralExpression(init) &&
      init.properties.length === 0 &&
      (node.name.text.endsWith("Ref") || typeHasMember(node.type, "permitId"))
    )
      addNodeIssue(
        ctx.sf,
        ctx.rel,
        node,
        "mutable-ref-box",
        `mutable out-param box '${node.name.text}' forbidden; return the value explicitly`,
        ctx.issues,
      );
  }
  if (
    (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) &&
    node.body !== undefined
  ) {
    for (const param of node.parameters) {
      if (!ts.isIdentifier(param.name) || !isOptionalMutableBox(param.type)) continue;
      const paramName = param.name.text;
      let assigned = false;
      const visit = (curr: ts.Node): void => {
        if (
          ts.isBinaryExpression(curr) &&
          curr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(curr.left) &&
          ts.isIdentifier(curr.left.expression) &&
          curr.left.expression.text === paramName
        )
          assigned = true;
        ts.forEachChild(curr, visit);
      };
      visit(node.body);
      if (assigned || paramName === "authRef")
        addNodeIssue(
          ctx.sf,
          ctx.rel,
          param,
          "mutable-ref-box",
          `mutable out-param box parameter '${paramName}' forbidden; return the value explicitly`,
          ctx.issues,
        );
    }
  }
}

function svcEdgeTargets(fromRel: string, spec: string): string[] {
  if (spec.startsWith(".")) {
    const resolved = resolveRel(fromRel, spec).replace(/\.js$/, ".ts");
    return [resolved, `${resolved.replace(/\.ts$/, "")}.ts`, `${resolved.replace(/\.ts$/, "")}/index.ts`];
  }
  if (spec === "capcli-ext-fs" || spec.startsWith("capcli-ext-fs/")) {
    const sub = spec.slice("capcli-ext-fs".length).replace(/^\//, "");
    return [sub === "" ? "extensions/capcli-ext-fs/src/index.ts" : `extensions/capcli-ext-fs/src/${sub}.ts`];
  }
  if (spec.startsWith("@capcli/")) {
    const rest = spec.slice("@capcli/".length);
    const [pkg, ...subParts] = rest.split("/");
    const sub = subParts.join("/");
    return [sub === "" ? `packages/${pkg}/src/index.ts` : `packages/${pkg}/src/${sub}.ts`, `packages/${pkg}/src/index.ts`];
  }
  return [];
}

interface ClosureLock {
  readonly roots: readonly string[];
  readonly rule: string;
  readonly specsOf: (entry: SourceEntry) => ReadonlySet<string>;
  readonly forbiddenSpec: (spec: string) => string | null;
  readonly forbiddenTarget: (rel: string) => string | null;
  readonly missing: (root: string, byRel: ReadonlyMap<string, SourceEntry>) => string | null;
  readonly message: (forbidden: string, chain: string, via: string) => string;
}

function checkImportClosure(entries: readonly SourceEntry[], issues: GateIssue[], lock: ClosureLock): void {
  const byRel = new Map<string, SourceEntry>();
  for (const entry of entries) if (isProductSrc(entry.rel)) byRel.set(entry.rel, entry);
  const roots = lock.roots.filter((root) => byRel.has(root));
  for (const root of lock.roots) {
    if (byRel.has(root)) continue;
    const message = lock.missing(root, byRel);
    if (message !== null) issues.push({ file: root, line: 1, col: 1, rule: lock.rule, message });
  }
  if (roots.length === 0) return;
  const parent = new Map<string, string>();
  const queue: string[] = [...roots];
  const visited = new Set<string>(roots);
  const flagged = new Set<string>();
  const chainOf = (rel: string): string => {
    const chain = [rel];
    let curr = rel;
    while (parent.has(curr)) {
      curr = parent.get(curr) ?? curr;
      chain.unshift(curr);
    }
    return chain.join(" -> ");
  };
  const flag = (root: string, forbidden: string, rel: string, via: string): void => {
    if (flagged.has(forbidden)) return;
    flagged.add(forbidden);
    issues.push({ file: root, line: 1, col: 1, rule: lock.rule, message: lock.message(forbidden, chainOf(rel), via) });
  };
  while (queue.length > 0) {
    const rel = queue.shift() ?? "";
    const entry = byRel.get(rel);
    if (entry === undefined) continue;
    const root = chainOf(rel).split(" -> ")[0] ?? rel;
    for (const spec of lock.specsOf(entry)) {
      const forbidden = lock.forbiddenSpec(spec);
      if (forbidden !== null) flag(root, forbidden, rel, `'${spec}'`);
      for (const target of svcEdgeTargets(rel, spec)) {
        if (!byRel.has(target) || visited.has(target)) continue;
        const targetForbidden = lock.forbiddenTarget(target);
        if (targetForbidden !== null) flag(root, targetForbidden, rel, target);
        visited.add(target);
        parent.set(target, rel);
        queue.push(target);
      }
    }
  }
}

function allSpecsOf(entry: SourceEntry): ReadonlySet<string> {
  const specs = new Set<string>();
  const visit = (node: ts.Node): void => {
    const spec = moduleSpecifierOf(node, "folded", true);
    if (spec !== null) specs.add(spec);
    ts.forEachChild(node, visit);
  };
  visit(entry.sf);
  return specs;
}

function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (clause === undefined) return false;
  if (clause.isTypeOnly) return true;
  const bindings = clause.namedBindings;
  return (
    clause.name === undefined &&
    bindings !== undefined &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((el) => el.isTypeOnly)
  );
}

function isTypeOnlyExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  return clause !== undefined && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((el) => el.isTypeOnly);
}

function staticSpecsOf(entry: SourceEntry): ReadonlySet<string> {
  const specs = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && !isTypeOnlyImport(node) && ts.isStringLiteral(node.moduleSpecifier))
      specs.add(node.moduleSpecifier.text);
    else if (
      ts.isExportDeclaration(node) &&
      !isTypeOnlyExport(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      specs.add(node.moduleSpecifier.text);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const spec = foldStringExpr(node.moduleReference.expression);
      if (spec !== null) specs.add(spec);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") {
      const arg = node.arguments[0];
      const spec = arg === undefined ? null : foldStringExpr(arg);
      if (spec !== null) specs.add(spec);
    }
    ts.forEachChild(node, visit);
  };
  visit(entry.sf);
  return specs;
}

const DAEMON_ROOTS: readonly string[] = [
  "packages/surface/src/daemon.wire.ts",
  "packages/surface/src/daemon-control.wire.ts",
  "packages/cli/src/channel.wire.ts",
];

function checkSvcIsolation(entries: readonly SourceEntry[], issues: GateIssue[]): void {
  checkImportClosure(entries, issues, {
    roots: ["packages/cli/src/svc.wire.ts"],
    rule: "svc-isolation",
    specsOf: allSpecsOf,
    forbiddenSpec: (spec) => SVC_FORBIDDEN_PACKAGES.find((forbidden) => spec === forbidden || spec.startsWith(`${forbidden}/`)) ?? null,
    forbiddenTarget: (rel) =>
      rel.startsWith("packages/governance/src/")
        ? "@capcli/governance"
        : rel.startsWith("packages/surface/src/")
          ? "@capcli/surface"
          : null,
    missing: (_root, byRel) =>
      [...byRel.keys()].some((rel) => rel.startsWith("packages/cli/src/"))
        ? "__svc entry packages/cli/src/svc.wire.ts missing; the isolated svc path must exist under its canonical name"
        : null,
    message: (forbidden, chain, via) =>
      `__svc import closure reaches '${forbidden}' via ${chain} -> ${via}; svc must stay isolated from governance, surface, and typescript`,
  });
}

function checkDaemonGovernanceClosure(entries: readonly SourceEntry[], issues: GateIssue[]): void {
  checkImportClosure(entries, issues, {
    roots: DAEMON_ROOTS,
    rule: "daemon-governance-closure",
    specsOf: staticSpecsOf,
    forbiddenSpec: (spec) => (spec === "@capcli/governance" || spec.startsWith("@capcli/governance/") ? "@capcli/governance" : null),
    forbiddenTarget: (rel) => (rel.startsWith("packages/governance/src/") ? "@capcli/governance" : null),
    missing: (root, byRel) =>
      [...byRel.keys()].some((rel) => rel.startsWith(root.split("/").slice(0, 3).join("/")))
        ? `daemon boot entry ${root} missing; the governance-free daemon closure must exist under its canonical name`
        : null,
    message: (forbidden, chain, via) =>
      `daemon boot static import closure reaches '${forbidden}' via ${chain} -> ${via}; daemon boot stays governance-free, governance loads only through lazy import() of the bundle/init verbs`,
  });
}

const PROSE_PARSE_METHODS: ReadonlySet<string> = new Set([
  "includes",
  "indexOf",
  "lastIndexOf",
  "startsWith",
  "endsWith",
  "match",
  "matchAll",
  "search",
  "split",
  "replace",
  "replaceAll",
]);
const MACHINE_FACT_RE: RegExp = /[a-z][a-z0-9_]*=/;
const PROSE_NAME_RE: RegExp = /(?:reason|remedy|message)(?:_|$|[A-Z])/i;

function patternTextOf(ctx: LockCtx, expr: ts.Expression, seen = new Set<ts.Symbol>()): string | null {
  const inner = unwrapExpr(expr);
  const folded = foldStringExpr(inner);
  if (folded !== null) return folded;
  if (ts.isRegularExpressionLiteral(inner)) return inner.text;
  if (ts.isTemplateExpression(inner)) return inner.templateSpans.reduce((out, span) => `${out} ${span.literal.text}`, inner.head.text);
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = patternTextOf(ctx, inner.left, seen);
    const right = patternTextOf(ctx, inner.right, seen);
    return left === null && right === null ? null : `${left ?? ""}${right ?? ""}`;
  }
  if (ts.isIdentifier(inner)) {
    const sym = ctx.checker.getSymbolAtLocation(inner);
    if (sym === undefined || seen.has(sym)) return null;
    seen.add(sym);
    for (const decl of sym.getDeclarations() ?? []) {
      if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined) {
        const text = patternTextOf(ctx, decl.initializer, seen);
        if (text !== null) return text;
      }
    }
  }
  return null;
}

function proseTerminalName(expr: ts.Expression): string | null {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner)) return inner.text;
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text;
  if (ts.isElementAccessExpression(inner)) return foldStringExpr(inner.argumentExpression);
  if (ts.isCallExpression(inner)) return proseTerminalName(inner.expression);
  return null;
}

function isProseExpr(expr: ts.Expression): boolean {
  const name = proseTerminalName(expr);
  return name !== null && PROSE_NAME_RE.test(name);
}

function proseScrapingIssue(ctx: LockCtx, node: ts.Node, detail: string): void {
  addNodeIssue(
    ctx.sf,
    ctx.rel,
    node,
    "no-prose-scraping",
    `${detail}; machine facts travel in typed fields, never parsed from reason/remedy/message prose`,
    ctx.issues,
  );
}

function checkProseScraping(ctx: LockCtx, node: ts.Node): void {
  if (ts.isIdentifier(node) && node.text.includes("ConfidenceOfReason")) {
    proseScrapingIssue(ctx, node, `'${node.text}' parses leak confidence from error prose`);
    return;
  }
  if (ts.isElementAccessExpression(node)) {
    const folded = foldStringExpr(node.argumentExpression);
    if (folded?.includes("ConfidenceOfReason") === true)
      proseScrapingIssue(ctx, node, `'${folded}' parses leak confidence from error prose`);
  }
  if (ts.isRegularExpressionLiteral(node) && node.text.includes("confidence=")) {
    proseScrapingIssue(ctx, node, `regex ${node.text} scrapes 'confidence=' from error prose`);
    return;
  }
  if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
  const callee = unwrapExpr(node.expression);
  if (ts.isIdentifier(callee) && callee.text === "RegExp") {
    const arg = node.arguments?.[0];
    const pattern = arg === undefined ? null : patternTextOf(ctx, arg);
    if (pattern?.includes("confidence=") === true)
      proseScrapingIssue(ctx, node, `RegExp '${pattern}' scrapes 'confidence=' from error prose`);
    return;
  }
  if (!ts.isCallExpression(node)) return;
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return;
  const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : foldStringExpr(callee.argumentExpression);
  if (method === null) return;
  const receiver = callee.expression;
  if (method === "test" || method === "exec") {
    if (ts.isRegularExpressionLiteral(unwrapExpr(receiver))) return;
    const arg = node.arguments[0];
    if (arg !== undefined && isProseExpr(arg)) {
      const pattern = patternTextOf(ctx, receiver);
      if (pattern !== null && MACHINE_FACT_RE.test(pattern))
        proseScrapingIssue(ctx, node, `regex '${pattern}' scrapes a machine fact from error prose`);
    }
    return;
  }
  if (!PROSE_PARSE_METHODS.has(method)) return;
  const arg = node.arguments[0];
  if (arg === undefined || ts.isRegularExpressionLiteral(unwrapExpr(arg))) return;
  const pattern = patternTextOf(ctx, arg);
  if (pattern === null) return;
  if (pattern.includes("confidence="))
    proseScrapingIssue(ctx, node, `'${method}' pattern '${pattern}' scrapes 'confidence=' from error prose`);
  else if (isProseExpr(receiver) && MACHINE_FACT_RE.test(pattern))
    proseScrapingIssue(ctx, node, `'${method}' pattern '${pattern}' scrapes a machine fact from error prose`);
}

function checkEntryLocks(
  entry: SourceEntry,
  checker: ts.TypeChecker,
  issues: GateIssue[],
  metaDecls: { rel: string; count: number },
): void {
  if (!isProductSrc(entry.rel)) return;
  const ctx: LockCtx = { sf: entry.sf, rel: entry.rel, checker, issues, seen: new Set<string>() };
  const assignedNames = new Set<string>();
  const collectAssigned = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left))
      assignedNames.add(node.left.text);
    ts.forEachChild(node, collectAssigned);
  };
  collectAssigned(entry.sf);
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) checkSpecifier(ctx, node);
    else if (ts.isBindingElement(node)) checkBindingElement(ctx, node);
    checkMemberAccess(ctx, node);
    checkWrappedAlias(ctx, node);
    checkTypeReference(ctx, node);
    checkDerivedTypeOperator(ctx, node);
    checkProseScraping(ctx, node);
    checkDiagnosticPositional(ctx, node);
    checkStoredModuleRead(ctx, node);
    checkSeamDecl(ctx, node);
    checkRefBox(ctx, node, assignedNames);
    checkExportedFunctionLike(ctx, node);
    if (ts.isTypeAliasDeclaration(node)) {
      checkPassthroughTypeAlias(ctx, node);
      checkModuleStampShape(ctx, node);
      if (MODULE_STAMP_NAMES.has(node.name.text)) checkAcquiredName(ctx, node, node.name.text, node.name.text);
    }
    if (ts.isInterfaceDeclaration(node)) {
      checkPassthroughInterface(ctx, node);
      checkModuleStampShape(ctx, node);
      if (MODULE_STAMP_NAMES.has(node.name.text)) checkAcquiredName(ctx, node, node.name.text, node.name.text);
    }
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && MODULE_STAMP_NAMES.has(node.name.text))
      checkAcquiredName(ctx, node, node.name.text, node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      checkPassthroughConst(ctx, node);
      if (MODULE_STAMP_NAMES.has(node.name.text)) checkAcquiredName(ctx, node, node.name.text, node.name.text);
    }
    if (ts.isExportDeclaration(node)) checkPassthroughExport(ctx, node);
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
  checkSvcIsolation(entries, issues);
  checkDaemonGovernanceClosure(entries, issues);
  checkSizeCeilings(entries, issues);
}
