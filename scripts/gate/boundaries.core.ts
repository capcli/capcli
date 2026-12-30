import { dirname, resolve } from "node:path";
import ts from "typescript";
import { findAncestor } from "./ast-shared.core.js";
import { foldStringExpr } from "./law-checks.core.js";
import { resolveLocalTarget, resolvePackageContext } from "./resolve.wire.js";
import { isPropertyOrDeclName } from "./type-core.core.js";
import {
  ALLOWED_WORKSPACE_DEPS,
  FORBIDDEN_NODE_BARE,
  FORBIDDEN_PURE_GLOBALS,
  type GateIssue,
  NATIVE_REPLACED_NODE_IMPORTS,
  PACKAGE_TIER_RANK,
  type PackageContext,
  SINGLE_OWNER_CALLS,
  SINGLE_OWNER_IMPORTS,
  SINGLE_OWNER_LITERALS,
  SINGLE_OWNER_MEMBER_READS,
  addNodeIssue,
  isForbiddenPkgDep,
  isNoIoProductTarget,
  isPackageAsset,
  isProductSrc,
  isRuntimeAdapterPath,
  relPosix,
} from "./types.core.js";

const IO_GLOBAL_ALLOW: Readonly<Record<string, ReadonlySet<string>>> = {};
const RUNTIME_ADAPTER_SINK_KEYS: ReadonlySet<string> = new Set(["Date.now", "setTimeout", "randomUUID"]);

export interface BoundaryGraph {
  rootDir: string;
  edges: Map<string, Set<string>>;
  pkgEdges: Map<string, Set<string>>;
  pkgExports: ReadonlyMap<string, ReadonlySet<string>>;
  astPkgEdges: Map<string, Set<string>>;
}

interface BoundaryCtx extends BoundaryGraph {
  sf: ts.SourceFile;
  relPath: string;
  pkg: PackageContext | null;
  inSrc: boolean;
  issues: GateIssue[];
}

function ioViolationRule(relPath: string): string {
  return relPath.endsWith(".wire.ts") ? "wire-zero-io" : "pure-core-zero-io";
}

function isTypeOnlyPosition(node: ts.Node): boolean {
  return findAncestor(node, (ancestor) => ts.isTypeNode(ancestor)) !== null;
}

function addEdge(graph: Map<string, Set<string>>, from: string, to: string): void {
  const set = graph.get(from) ?? new Set<string>();
  set.add(to);
  graph.set(from, set);
}

function validateLocalImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
  const target = resolveLocalTarget(ctx.rootDir, ctx.sf.fileName, specifier);
  if (target !== null) {
    addEdge(ctx.edges, ctx.relPath, target);
    if (isPackageAsset(target)) {
      if (!ctx.relPath.endsWith(".adapter.ts"))
        addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `asset import '${target}' allowed only from *.adapter.ts`, ctx.issues);
      return;
    }
    if (ctx.inSrc && (!isProductSrc(target) || target.endsWith(".d.ts"))) {
      addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `forbidden import target '${target}'`, ctx.issues);
    }
  }
  if (ctx.pkg !== null && relPosix(ctx.pkg.root, resolve(dirname(ctx.sf.fileName), specifier)).startsWith("..")) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `cross-package relative import '${specifier}' forbidden`, ctx.issues);
  }
}

function checkWorkspacePkgPolicy(ctx: BoundaryCtx, specNode: ts.Node, pkgKey: string): void {
  const pkg = ctx.pkg;
  if (pkg === null) return;
  addEdge(ctx.pkgEdges, pkg.key, pkgKey);
  const fromRank = PACKAGE_TIER_RANK[pkg.key];
  const toRank = PACKAGE_TIER_RANK[pkgKey];
  if (fromRank !== undefined && toRank !== undefined && fromRank < toRank) {
    addNodeIssue(
      ctx.sf,
      ctx.relPath,
      specNode,
      "pkg-tier-inversion",
      `${pkg.key} (tier ${fromRank}) cannot import ${pkgKey} (tier ${toRank})`,
      ctx.issues,
    );
  }
  const allowed = ALLOWED_WORKSPACE_DEPS[pkg.key];
  if (allowed === undefined || !allowed.includes(pkgKey)) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `${pkg.key} must not depend on ${pkgKey}`, ctx.issues);
  }
  const reason = isForbiddenPkgDep(pkg.key, pkgKey);
  if (reason !== null) addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", reason, ctx.issues);
}

function validateWorkspaceImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
  const [scope, name, ...rest] = specifier.split("/");
  const pkgKey = scope !== undefined && name !== undefined ? `${scope}/${name}` : specifier;
  if (rest.length > 0 && !(ctx.pkgExports.get(pkgKey)?.has(`./${rest.join("/")}`) ?? false)) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `undeclared subpath import '${specifier}'`, ctx.issues);
  }
  if (ctx.pkg === null) return;
  if (pkgKey === ctx.pkg.key) {
    const consumerSurface = ctx.relPath.startsWith("packages/ext-sdk/examples/") || ctx.relPath.startsWith("packages/ext-sdk/test/");
    if (!consumerSurface) addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `self-import '${specifier}' forbidden`, ctx.issues);
    return;
  }
  checkWorkspacePkgPolicy(ctx, specNode, pkgKey);
}

function checkPkgExternalRule(ctx: BoundaryCtx, pkgKey: string, specNode: ts.Node, specifier: string): boolean {
  const reason = isForbiddenPkgDep(pkgKey, specifier);
  if (reason !== null) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", reason, ctx.issues);
    return true;
  }
  return false;
}

function checkSingleOwnerImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): boolean {
  const owners = SINGLE_OWNER_IMPORTS[specifier];
  if (!ctx.inSrc || owners === undefined) return false;
  if (!owners.includes(ctx.relPath)) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "single-owner-import", `'${specifier}' restricted to ${owners.join(", ")}`, ctx.issues);
  }
  return true;
}

function checkNativeFirst(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
  if (!ctx.inSrc || isRuntimeAdapterPath(ctx.relPath) || !NATIVE_REPLACED_NODE_IMPORTS.has(specifier)) return;
  addNodeIssue(ctx.sf, ctx.relPath, specNode, "native-first", `use native Bun/Web API instead of '${specifier}'`, ctx.issues);
}

function isBuiltinSpecifier(specifier: string): boolean {
  return specifier.startsWith("node:") || specifier === "bun" || specifier.startsWith("bun:") || FORBIDDEN_NODE_BARE.has(specifier);
}

function validatePackageImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
  if (ctx.pkg !== null && checkPkgExternalRule(ctx, ctx.pkg.key, specNode, specifier)) return;
  if (ctx.inSrc && isBuiltinSpecifier(specifier)) {
    if (specifier === "bun:sqlite" && ctx.relPath !== "packages/runtime/src/sqlite.adapter.ts") {
      addNodeIssue(
        ctx.sf,
        ctx.relPath,
        specNode,
        "io-owner",
        "'bun:sqlite' restricted to packages/runtime/src/sqlite.adapter.ts",
        ctx.issues,
      );
      return;
    }
    if (!isRuntimeAdapterPath(ctx.relPath)) {
      addNodeIssue(
        ctx.sf,
        ctx.relPath,
        specNode,
        "io-owner",
        `builtin import '${specifier}' restricted to packages/runtime/src/*.adapter.ts; route via @capcli/runtime`,
        ctx.issues,
      );
      return;
    }
  }
  if (checkSingleOwnerImport(ctx, specNode, specifier)) return;
  checkNativeFirst(ctx, specNode, specifier);
}

function recordAstPkgEdge(ctx: BoundaryCtx, specifier: string): void {
  if (!ctx.inSrc || ctx.pkg === null || specifier.startsWith(".") || isBuiltinSpecifier(specifier)) return;
  const parts = specifier.split("/");
  const pkgRoot = specifier.startsWith("@") ? `${parts[0] ?? ""}/${parts[1] ?? ""}` : (parts[0] ?? specifier);
  if (pkgRoot.length === 0 || pkgRoot === ctx.pkg.key) return;
  addEdge(ctx.astPkgEdges, ctx.pkg.key, pkgRoot);
}

function validateSpecifier(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
  recordAstPkgEdge(ctx, specifier);
  if (specifier.startsWith(".")) validateLocalImport(ctx, specNode, specifier);
  else if (specifier.startsWith("@capcli/") || specifier.startsWith("@dyffr/")) validateWorkspaceImport(ctx, specNode, specifier);
  else validatePackageImport(ctx, specNode, specifier);
}

function forbiddenGlobalSet(ctx: BoundaryCtx): ReadonlySet<string> | null {
  if (!ctx.inSrc || isRuntimeAdapterPath(ctx.relPath)) return null;
  const allowed = IO_GLOBAL_ALLOW[ctx.relPath];
  if (allowed === undefined) return FORBIDDEN_PURE_GLOBALS;
  return new Set([...FORBIDDEN_PURE_GLOBALS].filter((name) => !allowed.has(name)));
}

function isLocalDeclaration(ctx: BoundaryCtx, node: ts.Identifier, checker: ts.TypeChecker): boolean {
  const pkg = ctx.pkg;
  if (pkg === null) return false;
  const decls = checker.getSymbolAtLocation(node)?.getDeclarations() ?? [];
  return decls.some((d) => !relPosix(pkg.root, d.getSourceFile().fileName).startsWith(".."));
}

function checkGlobalIdentifier(ctx: BoundaryCtx, node: ts.Identifier, checker: ts.TypeChecker): void {
  if (!ctx.inSrc || isTypeOnlyPosition(node) || isPropertyOrDeclName(node)) return;
  const forbidden = forbiddenGlobalSet(ctx);
  const isForbiddenGlobal = forbidden?.has(node.text) ?? false;
  if (!isForbiddenGlobal && node.text !== "Buffer") return;
  if (node.text === "Buffer" && isRuntimeAdapterPath(ctx.relPath)) return;
  if (isLocalDeclaration(ctx, node, checker)) return;
  const rule = forbidden !== null ? ioViolationRule(ctx.relPath) : "native-first";
  addNodeIssue(ctx.sf, ctx.relPath, node, rule, `forbidden global '${node.text}'`, ctx.issues);
}

function checkSingleOwnerKey(ctx: BoundaryCtx, node: ts.Node, table: Readonly<Record<string, readonly string[]>>, key: string): void {
  const owners = table[key];
  if (!ctx.inSrc || owners === undefined || owners.includes(ctx.relPath)) return;
  if (isRuntimeAdapterPath(ctx.relPath) && RUNTIME_ADAPTER_SINK_KEYS.has(key)) return;
  addNodeIssue(ctx.sf, ctx.relPath, node, "single-owner-sink", `'${key}' restricted to ${owners.join(", ")}`, ctx.issues);
}

function stripGlobalPrefix(exprText: string): string {
  return exprText.replace(/^(?:globalThis|window)\./, "");
}

const ARGV_OWNER = "packages/runtime/src/process.adapter.ts";

function isProcessOrBunBase(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr) && (expr.text === "process" || expr.text === "Bun")) return expr.text;
  if (
    (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) &&
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === "globalThis" || expr.expression.text === "window")
  ) {
    const member = ts.isPropertyAccessExpression(expr) ? expr.name.text : foldStringExpr(expr.argumentExpression);
    if (member === "process" || member === "Bun") return member;
  }
  return null;
}

function argvIssue(ctx: BoundaryCtx, node: ts.Node, label: string): void {
  addNodeIssue(ctx.sf, ctx.relPath, node, "single-owner-sink", `${label} restricted to ${ARGV_OWNER} (readProcessArgv)`, ctx.issues);
}

function checkArgvMember(ctx: BoundaryCtx, node: ts.PropertyAccessExpression | ts.ElementAccessExpression): void {
  const member = ts.isPropertyAccessExpression(node) ? node.name.text : foldStringExpr(node.argumentExpression);
  const base = isProcessOrBunBase(node.expression);
  if (member === "argv" && base !== null) argvIssue(ctx, node, `'${base}.argv'`);
}

function checkArgvDestructure(ctx: BoundaryCtx, node: ts.VariableDeclaration): void {
  if (!ts.isObjectBindingPattern(node.name) || node.initializer === undefined) return;
  if (isProcessOrBunBase(node.initializer) === null) return;
  for (const el of node.name.elements) {
    const prop = el.propertyName !== undefined && ts.isIdentifier(el.propertyName) ? el.propertyName.text : null;
    const local = ts.isIdentifier(el.name) ? el.name.text : null;
    if (prop === "argv" || (prop === null && local === "argv")) argvIssue(ctx, el, "destructured argv");
  }
}

function checkArgvAccess(ctx: BoundaryCtx, node: ts.Node): void {
  if (!ctx.inSrc || ctx.relPath === ARGV_OWNER) return;
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) checkArgvMember(ctx, node);
  else if (ts.isVariableDeclaration(node)) checkArgvDestructure(ctx, node);
}

function checkSinkMember(ctx: BoundaryCtx, node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    const text = stripGlobalPrefix(node.getText(ctx.sf));
    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_MEMBER_READS, text);
    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, text);
    return true;
  }
  if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const member = foldStringExpr(node.argumentExpression);
    if (member !== null) {
      checkSingleOwnerKey(ctx, node, SINGLE_OWNER_MEMBER_READS, `${node.expression.text}.${member}`);
      checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, `${node.expression.text}.${member}`);
    }
    return true;
  }
  return false;
}

function checkSingleOwnerSink(ctx: BoundaryCtx, node: ts.Node): void {
  if (!ctx.inSrc) return;
  checkArgvAccess(ctx, node);
  if (ts.isCallExpression(node)) {
    if (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression))
      checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, stripGlobalPrefix(node.expression.getText(ctx.sf)));
    return;
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, `new ${node.expression.text}`);
    return;
  }
  if (checkSinkMember(ctx, node)) return;
  const folded = foldStringExpr(node);
  if (folded !== null && !/\s/.test(folded) && /(?:^|\/)SKILL\.md$/.test(folded))
    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_LITERALS, "SKILL.md");
}

function isLocalBunShadow(ctx: BoundaryCtx, node: ts.Identifier, checker: ts.TypeChecker): boolean {
  const decls = checker.getSymbolAtLocation(node)?.getDeclarations() ?? [];
  return decls.some((d) => {
    const file = relPosix(ctx.rootDir, d.getSourceFile().fileName);
    return !file.startsWith("..") && !file.includes("node_modules");
  });
}

function isGlobalObjectName(expr: ts.Expression): boolean {
  return ts.isIdentifier(expr) && (expr.text === "globalThis" || expr.text === "window");
}

function isBunIdentifierNode(node: ts.Node): node is ts.Identifier {
  return ts.isIdentifier(node) && node.text === "Bun" && !isTypeOnlyPosition(node) && !isPropertyOrDeclName(node);
}

function isGlobalBunAccess(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "Bun" && isGlobalObjectName(node.expression);
  if (!ts.isElementAccessExpression(node) || !ts.isStringLiteral(node.argumentExpression)) return false;
  return node.argumentExpression.text === "Bun" && isGlobalObjectName(node.expression);
}

function checkBunGlobal(ctx: BoundaryCtx, node: ts.Node, checker: ts.TypeChecker): void {
  if (!ctx.inSrc || isRuntimeAdapterPath(ctx.relPath)) return;
  const message = "'Bun' global restricted to @capcli/runtime; route via runtime owner";
  if (isBunIdentifierNode(node)) {
    if (!isLocalBunShadow(ctx, node, checker)) addNodeIssue(ctx.sf, ctx.relPath, node, "single-owner-sink", message, ctx.issues);
    return;
  }
  if (isGlobalBunAccess(node)) addNodeIssue(ctx.sf, ctx.relPath, node, "single-owner-sink", message, ctx.issues);
}

function checkDynamicLoad(ctx: BoundaryCtx, node: ts.CallExpression): void {
  const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isReq = ts.isIdentifier(node.expression) && node.expression.text === "require";
  if (!isDynImport && !isReq) return;
  const arg = node.arguments[0];
  const folded = arg === undefined ? null : foldStringExpr(arg);
  if (arg !== undefined && folded !== null) {
    validateSpecifier(ctx, arg, folded);
    return;
  }
  const pkgDir = ctx.relPath.split("/")[1] ?? "";
  const dyffrFreePkg = [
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
  ].includes(pkgDir);
  if (isNoIoProductTarget(ctx.pkg, ctx.relPath) || (ctx.inSrc && dyffrFreePkg)) {
    addNodeIssue(
      ctx.sf,
      ctx.relPath,
      node,
      ioViolationRule(ctx.relPath),
      "dynamic import/require with non-literal specifier forbidden outside surface/client",
      ctx.issues,
    );
  }
}

function checkMathRandomInPure(ctx: BoundaryCtx, node: ts.Node): boolean {
  if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) return false;
  if (node.expression.text !== "Math" || node.name.text !== "random") return false;
  if (ctx.inSrc && !isRuntimeAdapterPath(ctx.relPath)) {
    addNodeIssue(ctx.sf, ctx.relPath, node, ioViolationRule(ctx.relPath), "Math.random forbidden outside runtime adapters", ctx.issues);
  }
  return true;
}

function checkModuleSpecifier(ctx: BoundaryCtx, specifier: ts.Expression | undefined): void {
  if (specifier === undefined || !ts.isStringLiteral(specifier)) return;
  validateSpecifier(ctx, specifier, specifier.text);
}

export function checkBoundariesInSourceFile(
  sf: ts.SourceFile,
  relPath: string,
  checker: ts.TypeChecker,
  graph: BoundaryGraph,
  issues: GateIssue[],
): void {
  const pkg = resolvePackageContext(graph.rootDir, sf.fileName);
  const relPkg = pkg !== null ? relPosix(pkg.root, sf.fileName) : "";
  const inSrc = pkg !== null && (relPkg === "src" || relPkg.startsWith("src/"));
  const ctx: BoundaryCtx = {
    sf,
    rootDir: graph.rootDir,
    relPath,
    pkg,
    inSrc,
    edges: graph.edges,
    pkgEdges: graph.pkgEdges,
    pkgExports: graph.pkgExports,
    astPkgEdges: graph.astPkgEdges,
    issues,
  };
  const visit = (node: ts.Node): void => {
    checkSingleOwnerSink(ctx, node);
    checkBunGlobal(ctx, node, checker);
    if (ts.isImportDeclaration(node)) checkModuleSpecifier(ctx, node.moduleSpecifier);
    else if (ts.isExportDeclaration(node)) checkModuleSpecifier(ctx, node.moduleSpecifier);
    else if (ts.isCallExpression(node)) checkDynamicLoad(ctx, node);
    else if (ctx.inSrc && ts.isImportTypeNode(node))
      addNodeIssue(ctx.sf, ctx.relPath, node, "no-reexport", "inline import() type forbidden", ctx.issues);
    else if (!checkMathRandomInPure(ctx, node) && ts.isIdentifier(node)) checkGlobalIdentifier(ctx, node, checker);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
