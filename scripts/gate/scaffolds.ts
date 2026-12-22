import { readFileSync } from "node:fs";
import { relative } from "node:path";
import ts from "typescript";
import { resolvePackageContext } from "./resolve.js";
import { ALLOWED_WORKSPACE_DEPS, BANNED_NPM_DEPS, type GateIssue, ZERO_EXT_DEP_PKGS, isForbiddenPkgDep } from "./types.js";

export function parseJsonObject(filePath: string): ts.ObjectLiteralExpression | null {
  const sf = ts.parseJsonText(filePath, readFileSync(filePath, "utf8"));
  const stmt = sf.statements[0];
  return stmt !== undefined && ts.isExpressionStatement(stmt) && ts.isObjectLiteralExpression(stmt.expression) ? stmt.expression : null;
}

export function getJsonProp(obj: ts.ObjectLiteralExpression, key: string): ts.Expression | null {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.name) && prop.name.text === key) return prop.initializer;
  }
  return null;
}

function readAllDepsFromPkgJson(obj: ts.ObjectLiteralExpression): string[] {
  const deps: string[] = [];
  for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const val = getJsonProp(obj, section);
    if (val === null || !ts.isObjectLiteralExpression(val)) continue;
    for (const dep of val.properties) if (ts.isPropertyAssignment(dep) && ts.isStringLiteral(dep.name)) deps.push(dep.name.text);
  }
  return deps;
}

function isWorkspaceSpecifier(dep: string): boolean {
  return dep.startsWith("@capcli/") || dep.startsWith("@dyffr/");
}

function checkPkgDeps(rel: string, pkgKey: string, obj: ts.ObjectLiteralExpression, issues: GateIssue[]): void {
  const allowed = ALLOWED_WORKSPACE_DEPS[pkgKey];
  for (const dep of readAllDepsFromPkgJson(obj)) {
    if (BANNED_NPM_DEPS.has(dep)) {
      issues.push({ file: rel, line: 1, col: 1, rule: "native-first", message: `banned non-native dep ${dep}` });
      continue;
    }
    if (ZERO_EXT_DEP_PKGS.has(pkgKey) && !isWorkspaceSpecifier(dep)) {
      issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} must declare zero external dependencies` });
      continue;
    }
    if (isForbiddenPkgDep(pkgKey, dep) !== null) {
      issues.push({ file: rel, line: 1, col: 1, rule: "forbidden-pkg-dep", message: `${pkgKey} must not depend on ${dep}` });
      continue;
    }
    if (allowed !== undefined && isWorkspaceSpecifier(dep) && !allowed.includes(dep)) {
      issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} must not depend on ${dep}` });
    }
  }
}

export function collectScaffoldsAndCheckPkgJson(
  rootDir: string,
  files: readonly string[],
  strict: boolean,
  issues: GateIssue[],
): Set<string> {
  const scaffoldDirs = new Set<string>();
  for (const filePath of files) {
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    if (!rel.endsWith("/package.json")) continue;
    const pkg = resolvePackageContext(rootDir, filePath);
    const obj = parseJsonObject(filePath);
    if (pkg === null || obj === null) continue;
    const hasScaffold = getJsonProp(obj, "capcliScaffold")?.kind === ts.SyntaxKind.TrueKeyword;
    if (hasScaffold) {
      if (strict)
        issues.push({
          file: rel,
          line: 1,
          col: 1,
          rule: "scaffold-not-allowed",
          message: `${pkg.key} retains capcliScaffold under --strict`,
        });
      scaffoldDirs.add(pkg.dirPrefix);
    }
    checkPkgDeps(rel, pkg.key, obj, issues);
  }
  return scaffoldDirs;
}

function visitCycle(node: string, edges: ReadonlyMap<string, ReadonlySet<string>>, color: Map<string, number>, issues: GateIssue[]): void {
  color.set(node, 1);
  for (const next of edges.get(node) ?? []) {
    const c = color.get(next) ?? 0;
    if (c === 1) issues.push({ file: node, line: 1, col: 1, rule: "no-circular-imports", message: `circular dependency -> ${next}` });
    else if (c === 0) visitCycle(next, edges, color, issues);
  }
  color.set(node, 2);
}

export function checkCycles(edges: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[]): void {
  const color = new Map<string, number>();
  for (const file of edges.keys()) if ((color.get(file) ?? 0) === 0) visitCycle(file, edges, color, issues);
}
