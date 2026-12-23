import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { resolveLocalTarget, resolvePackageContext } from "./resolve.js";
import { isPropertyOrDeclName } from "./type-core.js";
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
} from "./types.js";

const SDK_STDIO_ADAPTER_PATH = "packages/sdk/src/stdio.adapter.ts";
const SDK_ADAPTER_FORBIDDEN_GLOBALS: ReadonlySet<string> = new Set(["Date", "crypto", "fetch"]);
const SDK_ADAPTER_FORBIDDEN_IMPORTS: ReadonlySet<string> = new Set(["crypto", "node:crypto"]);

export interface BoundaryGraph {
  rootDir: string;
  edges: Map<string, Set<string>>;
  pkgEdges: Map<string, Set<string>>;
  pkgExports: ReadonlyMap<string, ReadonlySet<string>>;
}

interface BoundaryCtx {
  sf: ts.SourceFile;
  rootDir: string;
  relPath: string;
  pkg: PackageContext | null;
  inSrc: boolean;
  edges: Map<string, Set<string>>;
  pkgEdges: Map<string, Set<string>>;
  pkgExports: ReadonlyMap<string, ReadonlySet<string>>;
  issues: GateIssue[];
}

function ioViolationRule(relPath: string): string {
  return relPath.endsWith(".wire.ts") ? "wire-zero-io" : "pure-core-zero-io";
}

function isSdkStdioAdapter(relPath: string): boolean {
  return relPath === SDK_STDIO_ADAPTER_PATH;
}

function isTypeOnlyPosition(node: ts.Node): boolean {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined) {
    if (ts.isTypeNode(curr)) return true;
    curr = curr.parent;
  }
  return false;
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
  if (
    ctx.pkg !== null &&
    relative(ctx.pkg.root, resolve(dirname(ctx.sf.fileName), specifier))
      .replaceAll("\\", "/")
      .startsWith("..")
  ) {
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
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `self-import '${specifier}' forbidden`, ctx.issues);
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
  if (ctx.inSrc && pkgKey === "@capcli/contracts") {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `@capcli/contracts must not import '${specifier}'`, ctx.issues);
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
  if (!ctx.inSrc || !NATIVE_REPLACED_NODE_IMPORTS.has(specifier)) return;
  addNodeIssue(ctx.sf, ctx.relPath, specNode, "native-first", `use native Bun/Web API instead of '${specifier}'`, ctx.issues);
}

function validatePackageImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
  if (ctx.pkg !== null && checkPkgExternalRule(ctx, ctx.pkg.key, specNode, specifier)) return;
  if (isNoIoProductTarget(ctx.pkg, ctx.relPath)) {
    const isNodeOrBun = specifier.startsWith("node:") || specifier === "bun" || specifier.startsWith("bun:");
    if (isNodeOrBun || FORBIDDEN_NODE_BARE.has(specifier)) {
      addNodeIssue(ctx.sf, ctx.relPath, specNode, ioViolationRule(ctx.relPath), `forbidden I/O import '${specifier}'`, ctx.issues);
      return;
    }
  }
  if (isSdkStdioAdapter(ctx.relPath) && SDK_ADAPTER_FORBIDDEN_IMPORTS.has(specifier)) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "pure-core-zero-io", `forbidden import '${specifier}' in sdk stdio adapter`, ctx.issues);
  }
  if (checkSingleOwnerImport(ctx, specNode, specifier)) return;
  checkNativeFirst(ctx, specNode, specifier);
}

function validateSpecifier(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
  if (specifier.startsWith(".")) validateLocalImport(ctx, specNode, specifier);
  else if (specifier.startsWith("@capcli/") || specifier.startsWith("@dyffr/")) validateWorkspaceImport(ctx, specNode, specifier);
  else validatePackageImport(ctx, specNode, specifier);
}

function forbiddenGlobalSet(ctx: BoundaryCtx): ReadonlySet<string> | null {
  if (isNoIoProductTarget(ctx.pkg, ctx.relPath)) return FORBIDDEN_PURE_GLOBALS;
  if (isSdkStdioAdapter(ctx.relPath)) return SDK_ADAPTER_FORBIDDEN_GLOBALS;
  return null;
}

function checkGlobalIdentifier(ctx: BoundaryCtx, node: ts.Identifier, checker: ts.TypeChecker): void {
  if (!ctx.inSrc || isTypeOnlyPosition(node) || isPropertyOrDeclName(node)) return;
  const forbidden = forbiddenGlobalSet(ctx);
  const isForbiddenGlobal = forbidden?.has(node.text) ?? false;
  if (!isForbiddenGlobal && node.text !== "Buffer") return;
  const decls = checker.getSymbolAtLocation(node)?.getDeclarations();
  const pkg = ctx.pkg;
  const isLocal =
    pkg !== null && (decls?.some((d) => !relative(pkg.root, d.getSourceFile().fileName).replaceAll("\\", "/").startsWith("..")) ?? false);
  if (!isLocal) {
    const rule = forbidden !== null ? ioViolationRule(ctx.relPath) : "native-first";
    addNodeIssue(ctx.sf, ctx.relPath, node, rule, `forbidden global '${node.text}'`, ctx.issues);
  }
}

function checkSingleOwnerKey(ctx: BoundaryCtx, node: ts.Node, table: Readonly<Record<string, readonly string[]>>, key: string): void {
  const owners = table[key];
  if (!ctx.inSrc || owners === undefined || owners.includes(ctx.relPath)) return;
  addNodeIssue(ctx.sf, ctx.relPath, node, "single-owner-sink", `'${key}' restricted to ${owners.join(", ")}`, ctx.issues);
}

function stripGlobalPrefix(exprText: string): string {
  return exprText.replace(/^(?:globalThis|window)\./, "");
}

function checkSingleOwnerSink(ctx: BoundaryCtx, node: ts.Node): void {
  if (!ctx.inSrc) return;
  if (ts.isCallExpression(node)) {
    if (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression)) {
      checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, stripGlobalPrefix(node.expression.getText(ctx.sf)));
    }
    return;
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, `new ${node.expression.text}`);
    return;
  }
  if (ts.isPropertyAccessExpression(node)) {
    const text = stripGlobalPrefix(node.getText(ctx.sf));
    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_MEMBER_READS, text);
    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, text);
    return;
  }
  if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && /(?:^|\/)SKILL\.md$/.test(node.text)) {
    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_LITERALS, "SKILL.md");
  }
}

function isLocalBunShadow(ctx: BoundaryCtx, node: ts.Identifier, checker: ts.TypeChecker): boolean {
  const decls = checker.getSymbolAtLocation(node)?.getDeclarations() ?? [];
  return decls.some((d) => {
    const file = relative(ctx.rootDir, d.getSourceFile().fileName).replaceAll("\\", "/");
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
  if (!ctx.inSrc || ctx.relPath.startsWith("packages/runtime/src/")) return;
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
  if (arg !== undefined && ts.isStringLiteral(arg)) validateSpecifier(ctx, arg, arg.text);
  else if (isNoIoProductTarget(ctx.pkg, ctx.relPath)) {
    addNodeIssue(ctx.sf, ctx.relPath, node, ioViolationRule(ctx.relPath), "dynamic import/require forbidden", ctx.issues);
  }
}

function checkMathRandomInPure(ctx: BoundaryCtx, node: ts.Node): boolean {
  if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) return false;
  if (node.expression.text !== "Math" || node.name.text !== "random") return false;
  if (isNoIoProductTarget(ctx.pkg, ctx.relPath) || isSdkStdioAdapter(ctx.relPath)) {
    addNodeIssue(ctx.sf, ctx.relPath, node, ioViolationRule(ctx.relPath), "Math.random forbidden", ctx.issues);
  }
  return true;
}

function checkImportDeclaration(ctx: BoundaryCtx, node: ts.ImportDeclaration): void {
  if (!ts.isStringLiteral(node.moduleSpecifier)) return;
  validateSpecifier(ctx, node.moduleSpecifier, node.moduleSpecifier.text);
}

function checkExportDeclaration(ctx: BoundaryCtx, node: ts.ExportDeclaration): void {
  if (node.moduleSpecifier === undefined || !ts.isStringLiteral(node.moduleSpecifier)) return;
  validateSpecifier(ctx, node.moduleSpecifier, node.moduleSpecifier.text);
}

export function checkBoundariesInSourceFile(
  sf: ts.SourceFile,
  relPath: string,
  checker: ts.TypeChecker,
  graph: BoundaryGraph,
  issues: GateIssue[],
): void {
  const pkg = resolvePackageContext(graph.rootDir, sf.fileName);
  const relPkg = pkg !== null ? relative(pkg.root, sf.fileName).replaceAll("\\", "/") : "";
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
    issues,
  };
  const visit = (node: ts.Node): void => {
    checkSingleOwnerSink(ctx, node);
    checkBunGlobal(ctx, node, checker);
    if (ts.isImportDeclaration(node)) checkImportDeclaration(ctx, node);
    else if (ts.isExportDeclaration(node)) checkExportDeclaration(ctx, node);
    else if (ts.isCallExpression(node)) checkDynamicLoad(ctx, node);
    else if (ctx.inSrc && ts.isImportTypeNode(node))
      addNodeIssue(ctx.sf, ctx.relPath, node, "no-reexport", "inline import() type forbidden", ctx.issues);
    else if (!checkMathRandomInPure(ctx, node) && ts.isIdentifier(node)) checkGlobalIdentifier(ctx, node, checker);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
