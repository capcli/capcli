import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { resolvePackageContext } from "./resolve.wire.js";
import {
  ALLOWED_WORKSPACE_DEPS,
  BANNED_NPM_DEPS,
  type GateIssue,
  PACKAGE_TIER_RANK,
  ZERO_EXT_DEP_PKGS,
  isForbiddenPkgDep,
  relPosix,
} from "./types.core.js";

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

function depEntriesInSections(
  obj: ts.ObjectLiteralExpression,
  sections: readonly string[],
): readonly { readonly name: string; readonly version: string | null }[] {
  const entries: { readonly name: string; readonly version: string | null }[] = [];
  for (const section of sections) {
    const val = getJsonProp(obj, section);
    if (val === null || !ts.isObjectLiteralExpression(val)) continue;
    for (const dep of val.properties) {
      if (ts.isPropertyAssignment(dep) && ts.isStringLiteral(dep.name))
        entries.push({ name: dep.name.text, version: ts.isStringLiteral(dep.initializer) ? dep.initializer.text : null });
    }
  }
  return entries;
}

function readDepVersions(obj: ts.ObjectLiteralExpression, sections: readonly string[]): Map<string, string> {
  const deps = new Map<string, string>();
  for (const entry of depEntriesInSections(obj, sections)) if (entry.version !== null) deps.set(entry.name, entry.version);
  return deps;
}

function readDepsInSections(obj: ts.ObjectLiteralExpression, sections: readonly string[]): string[] {
  return depEntriesInSections(obj, sections).map((entry) => entry.name);
}

function isWorkspaceSpecifier(dep: string): boolean {
  return dep.startsWith("@capcli/") || dep.startsWith("@dyffr/");
}

export interface PackageMetadata {
  scaffoldDirs: Set<string>;
  pkgExports: Map<string, Set<string>>;
  pkgEdges: Map<string, Set<string>>;
  declaredDeps: Map<string, Set<string>>;
  pkgJsonRel: Map<string, string>;
}

const DECLARED_DEP_ASSET_ALLOWLIST: ReadonlySet<string> = new Set(["@capcli/surface\u0000@capcli/sdk"]);

export function checkDeclaredDepsMatchAst(
  meta: PackageMetadata,
  astPkgEdges: ReadonlyMap<string, ReadonlySet<string>>,
  issues: GateIssue[],
): void {
  for (const [pkgKey, declared] of meta.declaredDeps) {
    const imported = astPkgEdges.get(pkgKey) ?? new Set<string>();
    const file = meta.pkgJsonRel.get(pkgKey) ?? "package.json";
    const mismatch = (message: string): void => {
      issues.push({ file, line: 1, col: 1, rule: "pkg-deps-ast-mismatch", message });
    };
    for (const dep of imported) {
      if (!declared.has(dep))
        mismatch(`${pkgKey} src imports '${dep}' but package.json does not declare it; declared deps must match AST edges 1:1`);
    }
    for (const dep of declared) {
      if (!imported.has(dep) && !DECLARED_DEP_ASSET_ALLOWLIST.has(`${pkgKey}\u0000${dep}`))
        mismatch(
          `${pkgKey} declares '${dep}' but src never imports it; declared deps must match AST edges 1:1 (sole asset allowlist: @capcli/surface -> @capcli/sdk)`,
        );
    }
  }
}

function checkCliTsconfigDyffr(rootDir: string, rel: string, issues: GateIssue[]): void {
  if (rel !== "packages/cli/tsconfig.json") return;
  const lines = readFileSync(join(rootDir, rel), "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").includes("@dyffr"))
      issues.push({
        file: rel,
        line: i + 1,
        col: 1,
        rule: "cli-dyffr-tsconfig",
        message: "'@dyffr' forbidden in packages/cli/tsconfig.json; cli is @dyffr-free, delete the paths override",
      });
  }
}

function collectPkgExports(obj: ts.ObjectLiteralExpression): Set<string> {
  const out = new Set<string>();
  const expr = getJsonProp(obj, "exports");
  if (expr === null) return out;
  if (ts.isStringLiteral(expr)) {
    out.add(".");
    return out;
  }
  if (!ts.isObjectLiteralExpression(expr)) return out;
  for (const prop of expr.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name) ? prop.name.text : "";
    if (key.startsWith(".")) out.add(key);
  }
  if (out.size === 0 && expr.properties.length > 0) out.add(".");
  return out;
}

function checkDevDeps(rel: string, pkgKey: string, obj: ts.ObjectLiteralExpression, issues: GateIssue[]): void {
  const fromRank = PACKAGE_TIER_RANK[pkgKey];
  for (const devDep of readDepsInSections(obj, ["devDependencies"])) {
    if (BANNED_NPM_DEPS.has(devDep)) {
      issues.push({ file: rel, line: 1, col: 1, rule: "native-first", message: `banned non-native devDep ${devDep}` });
      continue;
    }
    const toRank = PACKAGE_TIER_RANK[devDep];
    if (fromRank !== undefined && toRank !== undefined && fromRank < toRank) {
      issues.push({ file: rel, line: 1, col: 1, rule: "pkg-tier-inversion", message: `${pkgKey} devDep ${devDep} inverts tier DAG` });
    }
  }
}

function checkRuntimeDep(rel: string, pkgKey: string, dep: string, allowed: readonly string[] | undefined, issues: GateIssue[]): void {
  if (BANNED_NPM_DEPS.has(dep)) {
    issues.push({ file: rel, line: 1, col: 1, rule: "native-first", message: `banned non-native dep ${dep}` });
  } else if (ZERO_EXT_DEP_PKGS.has(pkgKey) && !isWorkspaceSpecifier(dep)) {
    issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} must declare zero external dependencies` });
  } else if (isForbiddenPkgDep(pkgKey, dep) !== null) {
    issues.push({ file: rel, line: 1, col: 1, rule: "forbidden-pkg-dep", message: `${pkgKey} must not depend on ${dep}` });
  } else if (allowed !== undefined && isWorkspaceSpecifier(dep) && !allowed.includes(dep)) {
    issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} must not depend on ${dep}` });
  }
}

function expectedDepVersion(dep: string): string | null {
  if (dep.startsWith("@capcli/") || dep.startsWith("@dyffr/")) return "1.0.0";
  return dep === "typescript" ? "5.9.3" : null;
}

function checkDepVersions(rel: string, pkgKey: string, obj: ts.ObjectLiteralExpression, issues: GateIssue[]): void {
  for (const [dep, version] of readDepVersions(obj, ["dependencies", "peerDependencies", "optionalDependencies"])) {
    const expected = expectedDepVersion(dep);
    if (expected !== null && version !== expected)
      issues.push({
        file: rel,
        line: 1,
        col: 1,
        rule: "pkg-deps-version",
        message: `${pkgKey} dependency '${dep}' must be exact-pinned ${expected}, got '${version}'; declared versions must match the workspace/AST edge`,
      });
  }
}

function checkPkgDeps(
  rel: string,
  pkgKey: string,
  obj: ts.ObjectLiteralExpression,
  pkgEdges: Map<string, Set<string>>,
  declaredDeps: Map<string, Set<string>>,
  issues: GateIssue[],
): void {
  const allowed = ALLOWED_WORKSPACE_DEPS[pkgKey];
  if (allowed === undefined && isWorkspaceSpecifier(pkgKey)) {
    issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} missing from ALLOWED_WORKSPACE_DEPS` });
  }
  const edges = pkgEdges.get(pkgKey) ?? new Set<string>();
  pkgEdges.set(pkgKey, edges);
  const declared = declaredDeps.get(pkgKey) ?? new Set<string>();
  declaredDeps.set(pkgKey, declared);
  for (const dep of readDepsInSections(obj, ["dependencies", "peerDependencies", "optionalDependencies"])) {
    declared.add(dep);
    if (isWorkspaceSpecifier(dep)) edges.add(dep);
    checkRuntimeDep(rel, pkgKey, dep, allowed, issues);
  }
  checkDepVersions(rel, pkgKey, obj, issues);
  checkDevDeps(rel, pkgKey, obj, issues);
}

export function collectPackageMetadata(rootDir: string, files: readonly string[], strict: boolean, issues: GateIssue[]): PackageMetadata {
  const scaffoldDirs = new Set<string>();
  const pkgExports = new Map<string, Set<string>>();
  const pkgEdges = new Map<string, Set<string>>();
  const declaredDeps = new Map<string, Set<string>>();
  const pkgJsonRel = new Map<string, string>();
  for (const filePath of files) {
    const rel = relPosix(rootDir, filePath);
    checkCliTsconfigDyffr(rootDir, rel, issues);
    if (!/^(?:packages|extensions)\/[^/]+\/package\.json$/.test(rel)) continue;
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
    pkgExports.set(pkg.key, collectPkgExports(obj));
    pkgJsonRel.set(pkg.key, rel);
    checkPkgDeps(rel, pkg.key, obj, pkgEdges, declaredDeps, issues);
  }
  return { scaffoldDirs, pkgExports, pkgEdges, declaredDeps, pkgJsonRel };
}

function visitCycle(
  node: string,
  edges: ReadonlyMap<string, ReadonlySet<string>>,
  color: Map<string, number>,
  rule: string,
  issues: GateIssue[],
): void {
  color.set(node, 1);
  for (const next of edges.get(node) ?? []) {
    const c = color.get(next) ?? 0;
    if (c === 1) issues.push({ file: node, line: 1, col: 1, rule, message: `circular dependency -> ${next}` });
    else if (c === 0) visitCycle(next, edges, color, rule, issues);
  }
  color.set(node, 2);
}

export function checkCycles(edges: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[], rule = "no-circular-imports"): void {
  const color = new Map<string, number>();
  for (const file of edges.keys()) if ((color.get(file) ?? 0) === 0) visitCycle(file, edges, color, rule, issues);
}

export function checkPkgCyclesAndTiers(pkgEdges: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[]): void {
  checkCycles(pkgEdges, issues, "no-circular-pkg-deps");
  for (const [fromPkg, targets] of pkgEdges) {
    const fromRank = PACKAGE_TIER_RANK[fromPkg];
    if (fromRank === undefined) continue;
    for (const toPkg of targets) {
      const toRank = PACKAGE_TIER_RANK[toPkg];
      if (toRank !== undefined && fromRank < toRank) {
        issues.push({
          file: fromPkg,
          line: 1,
          col: 1,
          rule: "pkg-tier-inversion",
          message: `${fromPkg} (tier ${fromRank}) cannot depend on ${toPkg} (tier ${toRank})`,
        });
      }
    }
  }
}
