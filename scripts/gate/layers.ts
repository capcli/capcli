import { existsSync } from "node:fs";
import { extname, join, relative } from "node:path";
import ts from "typescript";
import { getJsonProp, parseJsonObject } from "./scaffolds.js";
import { CODE_EXTS, type GateIssue, isProductSrc } from "./types.js";

type SrcRole = "index" | "types" | "wire" | "core" | "adapter";

export function classifySrcRole(relPath: string): SrcRole | null {
  if (/^packages\/[^/]+\/src\/index\.ts$/.test(relPath)) return "index";
  if (relPath.endsWith(".types.ts")) return "types";
  if (relPath.endsWith(".wire.ts")) return "wire";
  if (relPath.endsWith(".core.ts")) return "core";
  if (relPath.endsWith(".adapter.ts")) return "adapter";
  return null;
}

function pushLayerIssue(file: string, rule: string, message: string, issues: GateIssue[]): void {
  issues.push({ file, line: 1, col: 1, rule, message });
}

const ALLOWED_ROLE_IMPORTS: Record<SrcRole, readonly SrcRole[]> = {
  types: ["types"],
  core: ["types", "core"],
  adapter: ["types"],
  wire: ["types", "core", "adapter", "wire"],
  index: ["types", "wire"],
};

const ROLE_RULE_MAP: Record<SrcRole, string> = {
  types: "layer-boundary",
  core: "core-isolation",
  adapter: "adapter-isolation",
  wire: "layer-boundary",
  index: "layer-boundary",
};

function validatePair(fromFile: string, role: SrcRole, target: string, targetRole: SrcRole, issues: GateIssue[]): void {
  const allowed = ALLOWED_ROLE_IMPORTS[role];
  if (allowed.includes(targetRole)) return;
  const label = role === "index" ? "src/index.ts" : `*.${role}.ts`;
  const allowedText = allowed.map((r) => `*.${r}.ts`).join(", ");
  pushLayerIssue(fromFile, ROLE_RULE_MAP[role], `${label} cannot import '${target}' (allowed: ${allowedText})`, issues);
}

function checkRoleEdges(relPath: string, role: SrcRole, targets: ReadonlySet<string> | undefined, issues: GateIssue[]): void {
  if (targets === undefined) return;
  for (const target of targets) {
    if (!isProductSrc(target)) continue;
    const targetRole = classifySrcRole(target);
    if (targetRole !== null) validatePair(relPath, role, target, targetRole, issues);
  }
}

function collectReachable(seeds: readonly string[], valueEdges: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const seen = new Set<string>(seeds);
  const queue = [...seeds];
  while (queue.length > 0) {
    const curr = queue.pop();
    if (curr === undefined) continue;
    for (const next of valueEdges.get(curr) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

export function collectProductSrcFiles(rootDir: string, allFiles: readonly string[]): string[] {
  const out: string[] = [];
  for (const filePath of allFiles) {
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    if (isProductSrc(rel) && CODE_EXTS.has(extname(rel))) out.push(rel);
  }
  return out;
}

function collectExportStrings(expr: ts.Expression, out: string[]): void {
  if (ts.isStringLiteral(expr)) {
    out.push(expr.text);
    return;
  }
  if (ts.isArrayLiteralExpression(expr)) {
    for (const item of expr.elements) collectExportStrings(item, out);
    return;
  }
  if (ts.isObjectLiteralExpression(expr)) {
    for (const prop of expr.properties) {
      if (ts.isPropertyAssignment(prop)) collectExportStrings(prop.initializer, out);
    }
  }
}

function packageDirsOf(productFiles: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const file of productFiles) {
    const match = /^(packages\/[^/]+)\/src\//.exec(file);
    if (match?.[1] !== undefined) dirs.add(match[1]);
  }
  return [...dirs];
}

function exportEntrySeeds(rootDir: string, productFiles: readonly string[]): string[] {
  const known = new Set(productFiles);
  const seeds: string[] = [];
  for (const pkgDir of packageDirsOf(productFiles)) {
    const pkgJsonPath = join(rootDir, pkgDir, "package.json");
    if (!existsSync(pkgJsonPath)) continue;
    const obj = parseJsonObject(pkgJsonPath);
    if (obj === null) continue;
    const entries: string[] = [];
    const exportsExpr = getJsonProp(obj, "exports");
    if (exportsExpr !== null) collectExportStrings(exportsExpr, entries);
    const binExpr = getJsonProp(obj, "bin");
    if (binExpr !== null) collectExportStrings(binExpr, entries);
    for (const entry of entries) {
      const rel = `${pkgDir}/${entry.replace(/^\.\//, "")}`;
      if (known.has(rel)) seeds.push(rel);
      const srcRel = rel.replace(/\/dist\//, "/src/").replace(/\.js$/, ".ts");
      if (srcRel !== rel && known.has(srcRel)) seeds.push(srcRel);
    }
  }
  return seeds;
}

export function checkLayerArchitecture(
  rootDir: string,
  productFiles: readonly string[],
  edges: ReadonlyMap<string, ReadonlySet<string>>,
  valueEdges: ReadonlyMap<string, ReadonlySet<string>>,
  issues: GateIssue[],
): void {
  const seeds = [...productFiles.filter((f) => classifySrcRole(f) === "index"), ...exportEntrySeeds(rootDir, productFiles)];
  const reachable = collectReachable(seeds, valueEdges);
  for (const relPath of productFiles) {
    const role = classifySrcRole(relPath);
    if (role === null) {
      pushLayerIssue(relPath, "layer-naming", "src file must be src/index.ts, *.types.ts, *.wire.ts, *.core.ts, or *.adapter.ts", issues);
      continue;
    }
    checkRoleEdges(relPath, role, edges.get(relPath), issues);
    if ((role === "core" || role === "wire" || role === "adapter") && !reachable.has(relPath)) {
      pushLayerIssue(
        relPath,
        `unused-${role}`,
        `unused *.${role}.ts; unreachable from src/index.ts, package.json exports, or package.json bin`,
        issues,
      );
    }
  }
}
