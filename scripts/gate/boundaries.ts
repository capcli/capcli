import { existsSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { isPropertyOrDeclName } from "./type-core";
import {
  ALLOWED_WORKSPACE_DEPS,
  FORBIDDEN_NODE_BARE,
  FORBIDDEN_PURE_GLOBALS,
  type GateIssue,
  NATIVE_REPLACED_NODE_IMPORTS,
  PURE_PACKAGE_DIRS,
  type PackageContext,
  addNodeIssue,
  isForbiddenPkgDep,
  isNoIoProductTarget,
  isPackageAsset,
  isProductSrc,
} from "./types";

const SDK_STDIO_ADAPTER_PATH = "packages/sdk/src/stdio.adapter.ts";
const SDK_ADAPTER_FORBIDDEN_GLOBALS: ReadonlySet<string> = new Set(["Date", "crypto", "fetch"]);
const SDK_ADAPTER_FORBIDDEN_IMPORTS: ReadonlySet<string> = new Set(["crypto", "node:crypto"]);

interface BoundaryCtx {
  sf: ts.SourceFile;
  rootDir: string;
  relPath: string;
  pkg: PackageContext | null;
  inSrc: boolean;
  edges: Map<string, Set<string>>;
  valueEdges: Map<string, Set<string>>;
  issues: GateIssue[];
}

function ioViolationRule(relPath: string): string {
  return relPath.endsWith(".wire.ts") ? "wire-zero-io" : "pure-core-zero-io";
}

function isSdkStdioAdapter(relPath: string): boolean {
  return relPath === SDK_STDIO_ADAPTER_PATH;
}

export function resolvePackageContext(rootDir: string, filePath: string): PackageContext | null {
  const rel = relative(rootDir, filePath).replaceAll("\\", "/");
  const [group, pkgDir] = rel.split("/");
  if (group === "packages" && pkgDir !== undefined) {
    return {
      key: `@capcli/${pkgDir}`,
      dirPrefix: `packages/${pkgDir}`,
      root: resolve(rootDir, "packages", pkgDir),
      isPure: PURE_PACKAGE_DIRS.has(pkgDir),
    };
  }
  return null;
}

function isTypeOnlyPosition(node: ts.Node): boolean {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined) {
    if (ts.isTypeNode(curr)) return true;
    curr = curr.parent;
  }
  return false;
}

export function resolveLocalTarget(rootDir: string, fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const nodeNextBase = base.endsWith(".js") ? base.slice(0, -3) : base;
  for (const candidate of [
    base,
    nodeNextBase,
    `${nodeNextBase}.ts`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.d.ts`,
    `${base}.js`,
    `${nodeNextBase}/index.ts`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ]) {
    if (existsSync(candidate)) return relative(rootDir, candidate).replaceAll("\\", "/");
  }
  return null;
}

function addEdge(graph: Map<string, Set<string>>, from: string, to: string): void {
  const set = graph.get(from) ?? new Set<string>();
  set.add(to);
  graph.set(from, set);
}

function isTypeOnlyDecl(
  clauseOrDecl: ts.ImportClause | ts.ExportDeclaration | undefined,
  named: ts.NamedImports | ts.NamedExports | undefined,
): boolean {
  if (clauseOrDecl === undefined) return false;
  if (clauseOrDecl.isTypeOnly) return true;
  if (ts.isImportClause(clauseOrDecl) && clauseOrDecl.name !== undefined) return false;
  return named !== undefined && named.elements.length > 0 && named.elements.every((el) => el.isTypeOnly);
}

function validateLocalImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string, typeOnly: boolean): void {
  const target = resolveLocalTarget(ctx.rootDir, ctx.sf.fileName, specifier);
  if (target !== null) {
    addEdge(ctx.edges, ctx.relPath, target);
    if (!typeOnly) addEdge(ctx.valueEdges, ctx.relPath, target);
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

function validateWorkspaceImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
  if (specifier.split("/").length > 2)
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `subpath import '${specifier}' forbidden`, ctx.issues);
  if (ctx.pkg === null) return;
  if (specifier === ctx.pkg.key) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `self-import '${specifier}' forbidden`, ctx.issues);
    return;
  }
  const allowed = ALLOWED_WORKSPACE_DEPS[ctx.pkg.key];
  if (allowed !== undefined && !allowed.includes(specifier)) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `${ctx.pkg.key} must not depend on ${specifier}`, ctx.issues);
  }
  const reason = isForbiddenPkgDep(ctx.pkg.key, specifier);
  if (reason !== null) addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", reason, ctx.issues);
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
  if (ctx.inSrc && NATIVE_REPLACED_NODE_IMPORTS.has(specifier)) {
    addNodeIssue(ctx.sf, ctx.relPath, specNode, "native-first", `use native Bun/Web API instead of '${specifier}'`, ctx.issues);
  }
}

function validateSpecifier(ctx: BoundaryCtx, specNode: ts.Node, specifier: string, typeOnly: boolean): void {
  if (specifier.startsWith(".")) validateLocalImport(ctx, specNode, specifier, typeOnly);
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
  const isLocal = pkg !== null && (decls?.some((d) => !relative(pkg.root, d.getSourceFile().fileName).startsWith("..")) ?? false);
  if (!isLocal) {
    const rule = forbidden !== null ? ioViolationRule(ctx.relPath) : "native-first";
    addNodeIssue(ctx.sf, ctx.relPath, node, rule, `forbidden global '${node.text}'`, ctx.issues);
  }
}

function checkDynamicLoad(ctx: BoundaryCtx, node: ts.CallExpression): void {
  const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isReq = ts.isIdentifier(node.expression) && node.expression.text === "require";
  if (!isDynImport && !isReq) return;
  const arg = node.arguments[0];
  if (arg !== undefined && ts.isStringLiteral(arg)) validateSpecifier(ctx, arg, arg.text, false);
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
  const named = node.importClause?.namedBindings;
  const typeOnly = isTypeOnlyDecl(node.importClause, named !== undefined && ts.isNamedImports(named) ? named : undefined);
  validateSpecifier(ctx, node.moduleSpecifier, node.moduleSpecifier.text, typeOnly);
}

function checkExportDeclaration(ctx: BoundaryCtx, node: ts.ExportDeclaration): void {
  if (node.moduleSpecifier === undefined || !ts.isStringLiteral(node.moduleSpecifier)) return;
  const clause = node.exportClause;
  const typeOnly = isTypeOnlyDecl(node, clause !== undefined && ts.isNamedExports(clause) ? clause : undefined);
  validateSpecifier(ctx, node.moduleSpecifier, node.moduleSpecifier.text, typeOnly);
}

export function checkBoundariesInSourceFile(
  sf: ts.SourceFile,
  rootDir: string,
  relPath: string,
  checker: ts.TypeChecker,
  edges: Map<string, Set<string>>,
  valueEdges: Map<string, Set<string>>,
  issues: GateIssue[],
): void {
  const pkg = resolvePackageContext(rootDir, sf.fileName);
  const relPkg = pkg !== null ? relative(pkg.root, sf.fileName).replaceAll("\\", "/") : "";
  const inSrc = pkg !== null && (relPkg === "src" || relPkg.startsWith("src/"));
  const ctx: BoundaryCtx = { sf, rootDir, relPath, pkg, inSrc, edges, valueEdges, issues };
  const visit = (node: ts.Node): void => {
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
