import ts from "typescript";
import { isExported } from "./ast-shared.core.js";
import { type GateIssue, addNodeIssue, isProductSrc } from "./types.core.js";

const BANNED_REFLECTION_IDENTIFIERS: ReadonlySet<string> = new Set(["applyWithArg", "ownPropValue", "createWithDescriptors"]);
const DYFFR_FREE_PACKAGES: ReadonlySet<string> = new Set([
  "protocol",
  "runtime",
  "sdk",
  "wire",
  "ext-sdk",
  "engine",
  "io-server",
  "sql-view-server",
  "governance",
  "cli",
]);

const TABLE_OWNER_WIRE: ReadonlySet<string> = new Set([
  "packages/engine/src/blob.wire.ts",
  "packages/engine/src/cell.wire.ts",
  "packages/engine/src/journal.wire.ts",
  "packages/engine/src/metrics-table.wire.ts",
  "packages/engine/src/outbox.wire.ts",
  "packages/engine/src/permit-table.wire.ts",
  "packages/engine/src/signal-store.wire.ts",
  "packages/engine/src/store-meta.wire.ts",
  "packages/governance/src/pending-apply.wire.ts",
  "packages/sql-view-server/src/view-table.wire.ts",
]);

const SQL_WRITE_ORCHESTRATOR_WIRE: ReadonlySet<string> = new Set([
  "packages/engine/src/cell-repair.wire.ts",
  "packages/engine/src/cutover.wire.ts",
  "packages/engine/src/instance-sync.wire.ts",
  "packages/engine/src/journal-archive.wire.ts",
  "packages/engine/src/store-boot.wire.ts",
  "packages/engine/src/store-txn.wire.ts",
  "packages/engine/src/turn-commit.wire.ts",
  "packages/surface/src/sync-cache.wire.ts",
]);

const SQL_WRITE_RE = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE)\b/;

const ENGINE_FORBIDDEN_PACKAGES: ReadonlySet<string> = new Set([
  "@capcli/io-server",
  "@capcli/sql-view-server",
  "@capcli/surface",
  "@capcli/client",
  "@capcli/cli",
  "@capcli/governance",
]);
const ENGINE_FORBIDDEN_SYMBOL_RE = /(?:^|[^A-Za-z])(?:[Vv]ault|[Ww]ebhook)(?:[^a-z]|$)|^(?:ioServer|viewServer|IoServer|ViewServer)/;
const VAULT_KEY_LITERAL_PACKAGES: ReadonlySet<string> = new Set([
  "protocol",
  "runtime",
  "sdk",
  "wire",
  "engine",
  "sql-view-server",
  "governance",
  "surface",
]);

function checkKernelImport(sf: ts.SourceFile, relPath: string, pkg: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) return;
  const specifier = node.moduleSpecifier.text;
  if (pkg === "wire" && (specifier.startsWith("node:") || specifier.startsWith("bun:")))
    addNodeIssue(sf, relPath, node, "wire-pure", `packages/wire is pure: zero node:*/bun:* imports, got '${specifier}'`, issues);
  if (pkg === "engine" && ENGINE_FORBIDDEN_PACKAGES.has(specifier))
    addNodeIssue(sf, relPath, node, "kernel-isolation", `capcli-k (engine) must not import '${specifier}'`, issues);
  if (
    pkg === "engine" &&
    specifier !== "@capcli/protocol" &&
    node.importClause?.isTypeOnly !== true &&
    node.importClause?.namedBindings !== undefined &&
    ts.isNamedImports(node.importClause.namedBindings)
  ) {
    for (const el of node.importClause.namedBindings.elements) {
      if (el.isTypeOnly) continue;
      const symbol = (el.propertyName ?? el.name).text;
      if (ENGINE_FORBIDDEN_SYMBOL_RE.test(symbol))
        addNodeIssue(
          sf,
          relPath,
          el,
          "kernel-isolation",
          `capcli-k (engine) holds zero vault/webhook/io-server/view-server symbols, got '${symbol}' from '${specifier}'`,
          issues,
        );
    }
  }
}

function isPathLikeLiteral(text: string): boolean {
  return !/\s/.test(text) && (text.includes("/") || text.startsWith("@"));
}

function checkKernelLiteral(sf: ts.SourceFile, relPath: string, pkg: string, node: ts.Node, issues: GateIssue[]): void {
  if (
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
    (node.text === "vault.key" || (isPathLikeLiteral(node.text) && /(?:^|\/)vault\.key(?:\/|$)/.test(node.text)))
  ) {
    if (VAULT_KEY_LITERAL_PACKAGES.has(pkg))
      addNodeIssue(sf, relPath, node, "vault-key-owner", "io-server is the sole vault.key owner; literal forbidden here", issues);
  }
  if (pkg === "sql-view-server" && ts.isPropertyAssignment(node) && node.name.getText(sf) === "readonly") {
    if (node.initializer.kind === ts.SyntaxKind.FalseKeyword)
      addNodeIssue(sf, relPath, node, "sql-view-ro", "sql-view-server opens capcli.db { readonly: true } only", issues);
  }
}

function checkKernelIsolation(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  const pkg = relPath.split("/")[1] ?? "";
  const visit = (node: ts.Node): void => {
    checkKernelImport(sf, relPath, pkg, node, issues);
    checkKernelLiteral(sf, relPath, pkg, node, issues);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function foldTemplate(node: ts.TemplateExpression): string | null {
  return node.templateSpans.reduce<string | null>((out, span) => {
    if (out === null) return null;
    const part = foldStringExpr(span.expression);
    return part === null ? null : out + part + span.literal.text;
  }, node.head.text);
}

function foldFromCharCode(node: ts.CallExpression): string | null {
  if (!ts.isPropertyAccessExpression(node.expression) || !ts.isIdentifier(node.expression.expression)) return null;
  if (node.expression.expression.text !== "String" || node.expression.name.text !== "fromCharCode") return null;
  const codes = node.arguments.map((a) => (ts.isNumericLiteral(a) ? Number(a.text) : Number.NaN));
  return codes.every((c) => Number.isFinite(c)) ? String.fromCharCode(...codes) : null;
}

function foldJoin(node: ts.CallExpression): string | null {
  if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "join") return null;
  if (!ts.isArrayLiteralExpression(node.expression.expression)) return null;
  const sep = node.arguments[0] === undefined ? "" : foldStringExpr(node.arguments[0]);
  const parts = node.expression.expression.elements.map((el) => foldStringExpr(el));
  return sep !== null && parts.every((part) => part !== null) ? parts.map((part) => part ?? "").join(sep) : null;
}

export function foldStringExpr(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return foldStringExpr(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = foldStringExpr(node.left);
    const right = foldStringExpr(node.right);
    return left !== null && right !== null ? left + right : null;
  }
  if (ts.isTemplateExpression(node)) return foldTemplate(node);
  if (ts.isCallExpression(node)) return foldFromCharCode(node) ?? foldJoin(node);
  return null;
}

function normalizedDyffr(text: string): boolean {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .includes("dyffr");
}

function checkDyffrFree(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  const pkg = relPath.split("/")[1] ?? "";
  if (!DYFFR_FREE_PACKAGES.has(pkg)) return;
  const seen = new Set<number>();
  const flag = (node: ts.Node): void => {
    const pos = node.getStart(sf);
    if (seen.has(pos)) return;
    seen.add(pos);
    addNodeIssue(
      sf,
      relPath,
      node,
      "dyffr-free",
      `'dyffr' identifier/string forbidden in packages/${pkg}/src; the @dyffr edge lives in surface/client only`,
      issues,
    );
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && normalizedDyffr(node.text)) flag(node);
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      normalizedDyffr(node.moduleSpecifier.text)
    )
      flag(node.moduleSpecifier);
    const folded = foldStringExpr(node);
    if (folded !== null && isPathLikeLiteral(folded) && normalizedDyffr(folded)) flag(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function unwrapType(node: ts.TypeNode): ts.TypeNode {
  return ts.isParenthesizedTypeNode(node) ? unwrapType(node.type) : node;
}

function checkParameter(sf: ts.SourceFile, relPath: string, node: ts.ParameterDeclaration, issues: GateIssue[]): void {
  if (node.type !== undefined && unwrapType(node.type).kind === ts.SyntaxKind.NeverKeyword)
    addNodeIssue(sf, relPath, node, "no-never-param", "'(x: never) =>' parameter forbidden; narrow from unknown", issues);
  const innerClockFile = relPath.endsWith(".wire.ts");
  if (!innerClockFile || node.initializer === undefined) return;
  const isNowMsCall =
    ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression) && node.initializer.expression.text === "nowMs";
  const isNowMsName = ts.isIdentifier(node.name) && node.name.text === "nowMs";
  if (isNowMsCall || isNowMsName)
    addNodeIssue(
      sf,
      relPath,
      node,
      "clock-law",
      "inner *.wire.ts require explicit nowMs: number (no nowMs = 0, no = nowMs() default); only top-level wire entrypoints call nowMs()",
      issues,
    );
}

function checkTableOwnerRuntimeBindings(sf: ts.SourceFile, relPath: string, node: ts.ImportDeclaration, issues: GateIssue[]): boolean {
  const bindings = node.importClause?.namedBindings;
  if (bindings === undefined || !ts.isNamedImports(bindings)) return false;
  for (const el of bindings.elements) {
    const name = (el.propertyName ?? el.name).text;
    if (name !== "SqliteSession")
      addNodeIssue(
        sf,
        relPath,
        el,
        "table-owner-import",
        `table-owner wire may import only SqliteSession from @capcli/runtime, not '${name}'`,
        issues,
      );
  }
  return true;
}

function checkTableOwnerImport(sf: ts.SourceFile, relPath: string, node: ts.ImportDeclaration, issues: GateIssue[]): void {
  if (!TABLE_OWNER_WIRE.has(relPath) || !ts.isStringLiteral(node.moduleSpecifier)) return;
  const specifier = node.moduleSpecifier.text;
  if (specifier === "@capcli/protocol") return;
  if (specifier.startsWith("./") && (specifier.endsWith(".types.js") || specifier.endsWith(".core.js"))) return;
  if (specifier === "@capcli/runtime" && checkTableOwnerRuntimeBindings(sf, relPath, node, issues)) return;
  addNodeIssue(
    sf,
    relPath,
    node,
    "table-owner-import",
    `table-owner wire imports local *.types.ts/*.core.ts, @capcli/protocol, and { SqliteSession } from @capcli/runtime only, got '${specifier}'`,
    issues,
  );
}

function checkTypesRuntimeValues(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  if (!relPath.endsWith(".types.ts")) return;
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt) || ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt))
      addNodeIssue(
        sf,
        relPath,
        stmt,
        "types-runtime-value",
        "*.types.ts holds zero runtime values; move implementation to *.core.ts/*.wire.ts",
        issues,
      );
  }
}

function checkIdentifierNode(sf: ts.SourceFile, relPath: string, _pkg: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isIdentifier(node)) return;
  if (BANNED_REFLECTION_IDENTIFIERS.has(node.text))
    addNodeIssue(sf, relPath, node, "banned-reflection", `'${node.text}' forbidden; narrow from unknown with explicit decoders`, issues);
}

function checkClockCall(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!TABLE_OWNER_WIRE.has(relPath) || !ts.isCallExpression(node)) return;
  if (ts.isIdentifier(node.expression) && node.expression.text === "nowMs")
    addNodeIssue(sf, relPath, node, "clock-law", "table-owner wire must not call nowMs(); require explicit nowMs: number", issues);
}

const EXT_SDK_SPECIFIER_RE = /^@capcli\/ext-sdk(?:\/|$)/;
const EXT_SDK_FORBIDDEN_IMPORT_RE = /^(?:node:|bun:|cbor|blake3|@dyffr\/|dyffr)/;

function isAssetsPayloadPath(relPath: string): boolean {
  return /^packages\/[^/]+\/assets-src\//.test(relPath);
}

function checkExtSdkSpecifier(sf: ts.SourceFile, relPath: string, node: ts.Node, specifier: string, issues: GateIssue[]): void {
  const inExtSdk = relPath.startsWith("packages/ext-sdk/");
  const inPackage = relPath.startsWith("packages/");
  if (!inExtSdk && inPackage && !isAssetsPayloadPath(relPath) && EXT_SDK_SPECIFIER_RE.test(specifier))
    addNodeIssue(
      sf,
      relPath,
      node,
      "ext-sdk-leaf",
      `@capcli/ext-sdk is a strict leaf: zero imports from the other 11 packages, got '${specifier}' in ${relPath}; profile payloads under assets-src are the sole exception`,
      issues,
    );
  if (inExtSdk && !relPath.startsWith("packages/ext-sdk/test/") && EXT_SDK_FORBIDDEN_IMPORT_RE.test(specifier))
    addNodeIssue(
      sf,
      relPath,
      node,
      "ext-sdk-pure",
      `packages/ext-sdk is pure: zero node:*/bun:*/dyffr/cbor/blake3 imports, got '${specifier}'`,
      issues,
    );
}

function checkExtSdkImports(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      checkExtSdkSpecifier(sf, relPath, node, node.moduleSpecifier.text, issues);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg !== undefined && ts.isStringLiteral(arg)) checkExtSdkSpecifier(sf, relPath, node, arg.text, issues);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

const COLLECTION_CTORS: ReadonlySet<string> = new Set(["Map", "Set", "WeakMap", "WeakSet"]);
const SUBSCRIBER_NAME_RE = /(?:subscribers|listeners|waiters|handlers|callbacks)$/i;
const REGISTRY_PARSE_OWNERS: ReadonlySet<string> = new Set([
  "packages/engine/src/store.wire.ts",
  "packages/engine/src/registry.core.ts",
  "packages/governance/src/bundle.wire.ts",
]);
const BUMP_MUTATION_OWNER = "packages/engine/src/store-txn.wire.ts";

const NAME_PARENT_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.PropertyAccessExpression,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.MethodSignature,
]);

function hasNameNode(node: ts.Node): node is ts.Node & { readonly name: ts.Node } {
  return NAME_PARENT_KINDS.has(node.kind);
}

function isNamePosition(node: ts.Identifier): boolean {
  return hasNameNode(node.parent) && node.parent.name === node;
}

const ASYNC_GLOBALS: ReadonlySet<string> = new Set(["Promise", "queueMicrotask", "WeakRef", "FinalizationRegistry"]);
const SESSION_TYPE_NAMES: ReadonlySet<string> = new Set(["SqliteSession", "StoreSession", "SyncDbHandle"]);

function symbolDeclName(node: ts.Node, checker: ts.TypeChecker): string | null {
  const sym = checker.getSymbolAtLocation(node);
  if (sym === undefined) return null;
  const target = (sym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(sym) : sym;
  return target.name;
}

function isLibDecl(decl: ts.Declaration): boolean {
  const file = decl.getSourceFile().fileName.replaceAll("\\", "/");
  return file.includes("/typescript/lib/") || file.includes("/node_modules/@types/");
}

function globalNameOfIdent(node: ts.Identifier, checker: ts.TypeChecker, seen = new Set<ts.Symbol>()): string | null {
  const sym = checker.getSymbolAtLocation(node);
  if (sym === undefined) return node.text;
  if (seen.has(sym)) return null;
  seen.add(sym);
  const decls = sym.getDeclarations() ?? [];
  if (decls.length === 0) return node.text;
  for (const decl of decls) {
    if (isLibDecl(decl)) return sym.name;
    if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined) {
      const inner = globalNameOfExpr(decl.initializer, checker, seen);
      if (inner !== null) return inner;
    }
    if (ts.isImportSpecifier(decl)) return (decl.propertyName ?? decl.name).text;
  }
  return null;
}

function memberNameOf(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | null {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return foldStringExpr(node.argumentExpression);
}

function globalNameOfExpr(expr: ts.Expression, checker: ts.TypeChecker, seen = new Set<ts.Symbol>()): string | null {
  if (ts.isIdentifier(expr)) return globalNameOfIdent(expr, checker, seen);
  if (ts.isParenthesizedExpression(expr)) return globalNameOfExpr(expr.expression, checker, seen);
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
    const base = globalNameOfExpr(expr.expression, checker, seen);
    if (base === "globalThis" || base === "window" || base === "global") return memberNameOf(expr);
  }
  return null;
}

function isTypePosition(node: ts.Node): boolean {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined) {
    if (ts.isTypeNode(curr)) return true;
    if (ts.isStatement(curr) || ts.isSourceFile(curr)) return false;
    curr = curr.parent;
  }
  return false;
}

function typeRefNames(node: ts.Node, out: Set<string>): void {
  if (ts.isTypeReferenceNode(node)) out.add(ts.isIdentifier(node.typeName) ? node.typeName.text : node.typeName.right.text);
  node.forEachChild((child) => {
    typeRefNames(child, out);
  });
}

function checkCoreAsync(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  const kinds: readonly ts.SyntaxKind[] = [
    ts.SyntaxKind.FunctionDeclaration,
    ts.SyntaxKind.FunctionExpression,
    ts.SyntaxKind.ArrowFunction,
    ts.SyntaxKind.MethodDeclaration,
    ts.SyntaxKind.GetAccessor,
    ts.SyntaxKind.SetAccessor,
    ts.SyntaxKind.Constructor,
  ];
  if (!kinds.includes(node.kind) || !ts.isFunctionLike(node)) return;
  if (node.type !== undefined) {
    const names = new Set<string>();
    typeRefNames(node.type, names);
    if (names.has("Promise"))
      addNodeIssue(
        sf,
        relPath,
        node,
        "core-async",
        "*.core.ts is 100% synchronous; Promise return type forbidden, move to *.wire.ts",
        issues,
      );
  }
  const modifiers = ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : [];
  if (modifiers.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))
    addNodeIssue(
      sf,
      relPath,
      node,
      "core-async",
      "*.core.ts is 100% synchronous; async function/method forbidden, move to *.wire.ts",
      issues,
    );
}

function checkCoreSqlSession(sf: ts.SourceFile, relPath: string, node: ts.Node, checker: ts.TypeChecker, issues: GateIssue[]): void {
  if (!ts.isIdentifier(node) || isNamePosition(node)) return;
  const resolved = SESSION_TYPE_NAMES.has(node.text) ? node.text : symbolDeclName(node, checker);
  if (resolved === null || !SESSION_TYPE_NAMES.has(resolved)) return;
  addNodeIssue(
    sf,
    relPath,
    node,
    "core-sql-session",
    `*.core.ts must not reference ${resolved}; SQL/session access belongs in *.wire.ts`,
    issues,
  );
}

function checkCoreDbAccess(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
  const member = memberNameOf(node);
  if (member === "prepare" || member === "db")
    addNodeIssue(
      sf,
      relPath,
      node,
      "core-sql-session",
      `*.core.ts must not access .${member}; SQL/session access belongs in *.wire.ts table owners`,
      issues,
    );
  if (
    (member === "then" || member === "catch" || member === "finally") &&
    ts.isCallExpression(node.parent) &&
    node.parent.expression === node
  )
    addNodeIssue(
      sf,
      relPath,
      node,
      "core-async",
      `*.core.ts is 100% synchronous; .${member}() chaining forbidden, move to *.wire.ts`,
      issues,
    );
}

function checkCoreAsyncGlobal(sf: ts.SourceFile, relPath: string, node: ts.Node, checker: ts.TypeChecker, issues: GateIssue[]): void {
  if (!ts.isIdentifier(node) || isNamePosition(node) || isTypePosition(node)) return;
  const globalName = globalNameOfIdent(node, checker);
  if (globalName === null || !ASYNC_GLOBALS.has(globalName)) return;
  addNodeIssue(
    sf,
    relPath,
    node,
    "core-async",
    `*.core.ts is 100% synchronous; ${globalName} value use forbidden (aliases resolved), move to *.wire.ts`,
    issues,
  );
}

function checkCoreAsyncAndSql(sf: ts.SourceFile, relPath: string, node: ts.Node, checker: ts.TypeChecker, issues: GateIssue[]): void {
  if (!relPath.endsWith(".core.ts")) return;
  checkCoreAsync(sf, relPath, node, issues);
  checkCoreSqlSession(sf, relPath, node, checker, issues);
  checkCoreDbAccess(sf, relPath, node, issues);
  checkCoreAsyncGlobal(sf, relPath, node, checker, issues);
}

function containsCollectionNew(node: ts.Node, checker: ts.TypeChecker): boolean {
  if (ts.isFunctionLike(node)) return false;
  if (ts.isNewExpression(node)) {
    const ctor = globalNameOfExpr(node.expression, checker);
    if (ctor !== null && COLLECTION_CTORS.has(ctor)) return true;
  }
  let found = false;
  node.forEachChild((child) => {
    if (!found && containsCollectionNew(child, checker)) found = true;
  });
  return found;
}

function isCallbackCollectionType(typeNode: ts.TypeNode | undefined): boolean {
  if (typeNode === undefined) return false;
  const inner = unwrapType(typeNode);
  if (ts.isArrayTypeNode(inner)) return ts.isFunctionTypeNode(unwrapType(inner.elementType));
  if (!ts.isTypeReferenceNode(inner)) return false;
  const name = ts.isIdentifier(inner.typeName) ? inner.typeName.text : inner.typeName.right.text;
  if (name !== "Array" && name !== "ReadonlyArray" && name !== "Set" && name !== "Map") return false;
  return (inner.typeArguments ?? []).some((arg) => ts.isFunctionTypeNode(unwrapType(arg)));
}

function isCallbackCollectionInit(name: string, initializer: ts.Expression | undefined, typeNode: ts.TypeNode | undefined): boolean {
  if (isCallbackCollectionType(typeNode)) return true;
  if (initializer === undefined) return false;
  if (ts.isArrayLiteralExpression(initializer) && initializer.elements.some((el) => ts.isFunctionLike(el))) return true;
  return SUBSCRIBER_NAME_RE.test(name) && ts.isArrayLiteralExpression(initializer);
}

function isMutableCollectionType(typeNode: ts.TypeNode | undefined, checker: ts.TypeChecker): boolean {
  if (typeNode === undefined || !ts.isTypeReferenceNode(typeNode)) return false;
  const name = ts.isIdentifier(typeNode.typeName) ? typeNode.typeName.text : typeNode.typeName.right.text;
  if (COLLECTION_CTORS.has(name)) return true;
  const resolved = checker.getTypeFromTypeNode(typeNode).symbol?.name;
  return resolved !== undefined && COLLECTION_CTORS.has(resolved);
}

function isSubscriberCollectionInit(name: string, initializer: ts.Expression | undefined, checker: ts.TypeChecker): boolean {
  if (initializer === undefined || !SUBSCRIBER_NAME_RE.test(name)) return false;
  return containsCollectionNew(initializer, checker) || ts.isArrayLiteralExpression(initializer);
}

function enclosingFunctionLike(node: ts.Node): ts.Node | null {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined) {
    if (ts.isFunctionLike(curr)) return curr;
    curr = curr.parent;
  }
  return null;
}

function referencesName(node: ts.Node, name: string): boolean {
  if (ts.isIdentifier(node) && node.text === name && !isNamePosition(node)) return true;
  let found = false;
  node.forEachChild((child) => {
    if (!found && referencesName(child, name)) found = true;
  });
  return found;
}

function escapingFunctionReferences(node: ts.Node, name: string): boolean {
  if (ts.isFunctionLike(node)) return referencesName(node, name);
  if (ts.isParenthesizedExpression(node)) return escapingFunctionReferences(node.expression, name);
  if (ts.isConditionalExpression(node))
    return escapingFunctionReferences(node.whenTrue, name) || escapingFunctionReferences(node.whenFalse, name);
  if (ts.isObjectLiteralExpression(node))
    return node.properties.some((prop) => {
      if (ts.isPropertyAssignment(prop)) return escapingFunctionReferences(prop.initializer, name);
      if (ts.isMethodDeclaration(prop)) return referencesName(prop, name);
      return false;
    });
  if (ts.isArrayLiteralExpression(node)) return node.elements.some((el) => escapingFunctionReferences(el, name));
  return false;
}

function functionBodyOf(fn: ts.Node): ts.Block | ts.Expression | undefined {
  if (ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) return fn.body;
  if (ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn) || ts.isSetAccessorDeclaration(fn)) return fn.body;
  if (ts.isConstructorDeclaration(fn)) return fn.body;
  return undefined;
}

function collectCapturingLocals(fn: ts.Node, body: ts.Node, name: string): Set<string> {
  const capturingLocals = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (node !== fn && ts.isFunctionLike(node)) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      if (ts.isFunctionLike(node.initializer) && referencesName(node.initializer, name)) capturingLocals.add(node.name.text);
    }
    node.forEachChild(visit);
  };
  visit(body);
  return capturingLocals;
}

function isEscapingAssignment(node: ts.Node, name: string): boolean {
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
  if (!ts.isPropertyAccessExpression(node.left) && !ts.isElementAccessExpression(node.left)) return false;
  return ts.isFunctionLike(node.right) && referencesName(node.right, name);
}

function closureEscapes(decl: ts.VariableDeclaration, name: string): boolean {
  const fn = enclosingFunctionLike(decl);
  if (fn === null) return false;
  const body = functionBodyOf(fn);
  if (body === undefined) return false;
  const capturingLocals = collectCapturingLocals(fn, body, name);
  let escaped = false;
  const visitBody = (node: ts.Node): void => {
    if (escaped || (node !== fn && ts.isFunctionLike(node))) return;
    if (ts.isReturnStatement(node) && node.expression !== undefined) {
      const expr = node.expression;
      escaped = escapingFunctionReferences(expr, name) || [...capturingLocals].some((local) => referencesName(expr, local));
      return;
    }
    if (isEscapingAssignment(node, name)) {
      escaped = true;
      return;
    }
    node.forEachChild(visitBody);
  };
  visitBody(body);
  return escaped;
}

function mutableCollectionIssue(sf: ts.SourceFile, relPath: string, node: ts.Node, message: string, issues: GateIssue[]): void {
  addNodeIssue(sf, relPath, node, "core-mutable-collection", message, issues);
}

function checkClassFieldCollection(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.PropertyDeclaration,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  if (node.initializer === undefined) return;
  const name = node.name.getText(sf);
  const mutable =
    containsCollectionNew(node.initializer, checker) ||
    isSubscriberCollectionInit(name, node.initializer, checker) ||
    isMutableCollectionType(node.type, checker) ||
    isCallbackCollectionInit(name, node.initializer, node.type);
  if (mutable)
    mutableCollectionIssue(
      sf,
      relPath,
      node,
      `*.core.ts class field '${name}' holds a mutable Map/Set/subscriber collection; mutable state belongs in *.wire.ts`,
      issues,
    );
}

function checkVariableCollection(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.VariableDeclaration,
  name: string,
  initializer: ts.Expression,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  const stmt = node.parent.parent;
  const moduleScope = ts.isVariableStatement(stmt) && ts.isSourceFile(stmt.parent);
  if (moduleScope) {
    const mutable =
      containsCollectionNew(initializer, checker) ||
      isSubscriberCollectionInit(name, initializer, checker) ||
      isMutableCollectionType(node.type, checker) ||
      isCallbackCollectionInit(name, initializer, node.type);
    if (mutable)
      mutableCollectionIssue(
        sf,
        relPath,
        node,
        `*.core.ts module-scope '${name}' holds a mutable Map/Set/subscriber collection; zero module state in core`,
        issues,
      );
    return;
  }
  const mutable =
    containsCollectionNew(initializer, checker) ||
    isSubscriberCollectionInit(name, initializer, checker) ||
    isCallbackCollectionInit(name, initializer, node.type);
  if (mutable && closureEscapes(node, name))
    mutableCollectionIssue(
      sf,
      relPath,
      node,
      `*.core.ts closure '${name}' captures a mutable Map/Set/subscriber collection in an escaping function; mutable state belongs in *.wire.ts`,
      issues,
    );
}

function checkCoreMutableCollection(sf: ts.SourceFile, relPath: string, node: ts.Node, checker: ts.TypeChecker, issues: GateIssue[]): void {
  if (!relPath.endsWith(".core.ts")) return;
  if (ts.isPropertyDeclaration(node)) {
    checkClassFieldCollection(sf, relPath, node, checker, issues);
    return;
  }
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || node.initializer === undefined) return;
  checkVariableCollection(sf, relPath, node, node.name.text, node.initializer, checker, issues);
}

const DERIVED_TYPE_UTILS: ReadonlySet<string> = new Set(["ReturnType", "Awaited", "Parameters", "InstanceType", "ConstructorParameters"]);

function aliasScopeApplies(relPath: string, node: ts.TypeAliasDeclaration): boolean {
  if (relPath.endsWith(".wire.ts") || relPath.endsWith(".types.ts")) return true;
  const coreOrAdapter = relPath.endsWith(".core.ts") || relPath.endsWith(".adapter.ts");
  return coreOrAdapter && isExported(node);
}

function checkDerivedAlias(sf: ts.SourceFile, relPath: string, node: ts.TypeAliasDeclaration, issues: GateIssue[]): boolean {
  const names = new Set<string>();
  typeRefNames(unwrapType(node.type), names);
  const derived = [...names].find((name) => DERIVED_TYPE_UTILS.has(name));
  if (derived === undefined) return false;
  addNodeIssue(
    sf,
    relPath,
    node,
    "wire-type-alias",
    `type alias '${node.name.text}' derived via ${derived}<...> forbidden; declare the canonical type in *.types.ts`,
    issues,
  );
  return true;
}

function checkEmptyInterfaceAlias(sf: ts.SourceFile, relPath: string, node: ts.InterfaceDeclaration, issues: GateIssue[]): void {
  if (node.members.length === 0 && (node.heritageClauses?.length ?? 0) > 0)
    addNodeIssue(
      sf,
      relPath,
      node,
      "wire-type-alias",
      `empty interface '${node.name.text}' extending another type is a pass-through alias; use the canonical type directly`,
      issues,
    );
}

function checkWireAndTypesAlias(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (ts.isInterfaceDeclaration(node)) {
    checkEmptyInterfaceAlias(sf, relPath, node, issues);
    return;
  }
  if (!ts.isTypeAliasDeclaration(node) || !aliasScopeApplies(relPath, node)) return;
  if (checkDerivedAlias(sf, relPath, node, issues)) return;
  const rhs = unwrapType(node.type);
  if (!ts.isTypeReferenceNode(rhs)) return;
  const target = ts.isIdentifier(rhs.typeName) ? rhs.typeName.text : rhs.typeName.right.text;
  if (rhs.typeArguments === undefined || rhs.typeArguments.length === 0)
    addNodeIssue(
      sf,
      relPath,
      node,
      "wire-type-alias",
      `pass-through type alias '${node.name.text} = ${target}' forbidden in ${relPath.split("/").pop() ?? relPath}; use the canonical type directly`,
      issues,
    );
}

function createCapcliErrorAliases(sf: ts.SourceFile): Set<string> {
  const aliases = new Set<string>(["createCapcliError"]);
  const collect = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === "createCapcliError") aliases.add(node.name.text);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      ts.isIdentifier(node.initializer) &&
      aliases.has(node.initializer.text)
    )
      aliases.add(node.name.text);
    ts.forEachChild(node, collect);
  };
  collect(sf);
  collect(sf);
  return aliases;
}

function isCreateCapcliErrorCall(node: ts.Node, aliases: ReadonlySet<string>): boolean {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && aliases.has(node.expression.text);
}

function isTwoStmtWrapperBody(body: ts.Block, aliases: ReadonlySet<string>): boolean {
  const [decl, exit] = body.statements;
  if (decl === undefined || exit === undefined || !ts.isVariableStatement(decl)) return false;
  if (!ts.isThrowStatement(exit) && !ts.isReturnStatement(exit)) return false;
  const list = decl.declarationList.declarations;
  const only = list.length === 1 ? list[0] : undefined;
  if (only === undefined || !ts.isIdentifier(only.name) || only.initializer === undefined) return false;
  if (!isCreateCapcliErrorCall(only.initializer, aliases)) return false;
  return exit.expression !== undefined && ts.isIdentifier(exit.expression) && exit.expression.text === only.name.text;
}

function isErrorWrapperBody(body: ts.Block | ts.Expression, aliases: ReadonlySet<string>): boolean {
  if (isCreateCapcliErrorCall(body, aliases)) return true;
  if (!ts.isBlock(body)) return false;
  if (body.statements.length === 2) return isTwoStmtWrapperBody(body, aliases);
  if (body.statements.length !== 1) return false;
  const stmt = body.statements[0];
  if (stmt === undefined || (!ts.isThrowStatement(stmt) && !ts.isReturnStatement(stmt))) return false;
  return stmt.expression !== undefined && isCreateCapcliErrorCall(stmt.expression, aliases);
}

function checkErrorWrapper(sf: ts.SourceFile, relPath: string, node: ts.Node, aliases: ReadonlySet<string>, issues: GateIssue[]): void {
  if (relPath === "packages/protocol/src/diagnostics.core.ts") return;
  let name: string | null = null;
  let body: ts.Block | ts.Expression | undefined;
  if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
    name = node.name.text;
    body = node.body;
  } else if (ts.isMethodDeclaration(node) && node.name !== undefined) {
    name = node.name.getText(sf);
    body = node.body;
  } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    const init = node.initializer;
    if (init === undefined || (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init))) return;
    name = node.name.text;
    body = init.body;
  } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    if (ts.isVariableDeclaration(node.parent)) return;
    if (ts.isPropertyAssignment(node.parent) && node.parent.name.getText(sf) === "fail") return;
    name = "<callback>";
    body = node.body;
  } else return;
  if (body === undefined || !isErrorWrapperBody(body, aliases)) return;
  addNodeIssue(
    sf,
    relPath,
    node,
    "error-wrapper",
    `1-statement '${name}' wrapper around createCapcliError forbidden regardless of name; throw createCapcliError directly`,
    issues,
  );
}

interface OwnerNameState {
  seen: Set<string>;
}

const OWNER_NAMES: ReadonlySet<string> = new Set(["bumpWriteSeq", "bumpCommitSeq", "parseRegistryJsonCore", "bumpMutationSeq"]);

function isDeclDefinitionName(node: ts.Identifier): boolean {
  const parent = node.parent;
  const declKinds: readonly ts.SyntaxKind[] = [
    ts.SyntaxKind.FunctionDeclaration,
    ts.SyntaxKind.VariableDeclaration,
    ts.SyntaxKind.ClassDeclaration,
    ts.SyntaxKind.MethodDeclaration,
    ts.SyntaxKind.GetAccessor,
    ts.SyntaxKind.SetAccessor,
  ];
  if (declKinds.includes(parent.kind)) return "name" in parent && parent.name === node;
  if (ts.isExportSpecifier(parent) || ts.isBindingElement(parent)) return parent.name === node && parent.propertyName !== undefined;
  return false;
}

function isPropertyDefinitionName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return ts.isFunctionLike(parent.initializer);
  if (ts.isPropertyDeclaration(parent) && parent.name === node)
    return parent.initializer !== undefined && ts.isFunctionLike(parent.initializer);
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    const grand = parent.parent;
    return ts.isBinaryExpression(grand) && grand.operatorToken.kind === ts.SyntaxKind.EqualsToken && grand.left === parent;
  }
  return false;
}

function isDefinitionName(node: ts.Identifier): boolean {
  return isDeclDefinitionName(node) || isPropertyDefinitionName(node);
}

function isRenameSpecifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isImportSpecifier(parent)) return parent.propertyName === node && parent.name.text !== node.text;
  if (ts.isExportSpecifier(parent)) return parent.propertyName === node && parent.name.text !== node.text;
  if (ts.isBindingElement(parent)) return parent.propertyName === node && ts.isIdentifier(parent.name) && parent.name.text !== node.text;
  return false;
}

function checkBumpMutationDefinition(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Identifier,
  state: OwnerNameState,
  issues: GateIssue[],
): void {
  if (!isDefinitionName(node) || relPath === BUMP_MUTATION_OWNER || state.seen.has(node.text)) return;
  state.seen.add(node.text);
  addNodeIssue(sf, relPath, node, "seq-bump-owner", `bumpMutationSeq is defined solely in ${BUMP_MUTATION_OWNER}`, issues);
}

function checkRegistryParseOwner(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Identifier,
  state: OwnerNameState,
  issues: GateIssue[],
): void {
  if (REGISTRY_PARSE_OWNERS.has(relPath) || relPath.includes("/test/") || state.seen.has(node.text)) return;
  state.seen.add(node.text);
  addNodeIssue(
    sf,
    relPath,
    node,
    "registry-parse-owner",
    "parseRegistryJsonCore allowed solely in engine store.wire.ts/registry.core.ts (governance bundle.wire.ts staged-candidate parse allowlisted) and test/; use engine readActiveRegistry(store)",
    issues,
  );
}

function checkBannedBumpName(sf: ts.SourceFile, relPath: string, node: ts.Identifier, state: OwnerNameState, issues: GateIssue[]): void {
  if (state.seen.has(node.text)) return;
  state.seen.add(node.text);
  addNodeIssue(
    sf,
    relPath,
    node,
    "seq-bump-owner",
    `'${node.text}' forbidden; sole sequence bump is bumpMutationSeq in ${BUMP_MUTATION_OWNER}`,
    issues,
  );
}

function checkOwnerIdentifiers(sf: ts.SourceFile, relPath: string, node: ts.Node, state: OwnerNameState, issues: GateIssue[]): void {
  if (!ts.isIdentifier(node) || !OWNER_NAMES.has(node.text)) return;
  if (isRenameSpecifier(node)) {
    if (!state.seen.has(`rename:${node.text}`)) {
      state.seen.add(`rename:${node.text}`);
      addNodeIssue(
        sf,
        relPath,
        node,
        "seq-bump-owner",
        `'${node.text}' must not be import/export-renamed; use the canonical owner name`,
        issues,
      );
    }
    return;
  }
  if (node.text === "bumpMutationSeq") checkBumpMutationDefinition(sf, relPath, node, state, issues);
  else if (node.text === "parseRegistryJsonCore") checkRegistryParseOwner(sf, relPath, node, state, issues);
  else checkBannedBumpName(sf, relPath, node, state, issues);
}

export function checkLawInSourceFile(sf: ts.SourceFile, relPath: string, checker: ts.TypeChecker, issues: GateIssue[]): void {
  checkExtSdkImports(sf, relPath, issues);
  const ownerState: OwnerNameState = { seen: new Set<string>() };
  if (!isProductSrc(relPath)) {
    if (/^(?:packages|extensions)\/[^/]+\/(?:src|test)\//.test(relPath)) {
      const visitTest = (node: ts.Node): void => {
        checkOwnerIdentifiers(sf, relPath, node, ownerState, issues);
        ts.forEachChild(node, visitTest);
      };
      visitTest(sf);
    }
    return;
  }
  checkDyffrFree(sf, relPath, issues);
  checkKernelIsolation(sf, relPath, issues);
  const errorAliases = createCapcliErrorAliases(sf);
  let hasSqlWrite = false;
  const scanSql = (node: ts.Node): void => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)) && SQL_WRITE_RE.test(node.text))
      hasSqlWrite = true;
    ts.forEachChild(node, scanSql);
  };
  scanSql(sf);
  if (relPath.endsWith(".wire.ts") && !TABLE_OWNER_WIRE.has(relPath) && !SQL_WRITE_ORCHESTRATOR_WIRE.has(relPath) && hasSqlWrite)
    issues.push({
      file: relPath,
      line: 1,
      col: 1,
      rule: "table-owner-unlisted",
      message:
        "sqlite write wire is neither a classified TABLE_OWNER_WIRE nor a classified SQL-write orchestrator; classify it in law-checks",
    });
  checkTypesRuntimeValues(sf, relPath, issues);
  const pkg = relPath.split("/")[1] ?? "";
  const visit = (node: ts.Node): void => {
    checkIdentifierNode(sf, relPath, pkg, node, issues);
    if (node.kind === ts.SyntaxKind.ObjectKeyword)
      addNodeIssue(
        sf,
        relPath,
        node,
        "no-object-type",
        "'object' type forbidden (incl. JcsValue | object); use unknown with narrowing or a named type",
        issues,
      );
    if (ts.isParameter(node)) checkParameter(sf, relPath, node, issues);
    if (ts.isImportDeclaration(node)) checkTableOwnerImport(sf, relPath, node, issues);
    checkClockCall(sf, relPath, node, issues);
    checkCoreAsyncAndSql(sf, relPath, node, checker, issues);
    checkCoreMutableCollection(sf, relPath, node, checker, issues);
    checkWireAndTypesAlias(sf, relPath, node, issues);
    checkErrorWrapper(sf, relPath, node, errorAliases, issues);
    checkOwnerIdentifiers(sf, relPath, node, ownerState, issues);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
