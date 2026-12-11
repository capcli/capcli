import { extname, relative } from "node:path";
import { CODE_EXTS, type GateIssue, isProductSrc } from "./types";

type SrcRole = "index" | "types" | "wire" | "core";

export function classifySrcRole(relPath: string): SrcRole | null {
  if (/^packages\/[^/]+\/src\/index\.ts$/.test(relPath)) return "index";
  if (relPath.endsWith(".types.ts")) return "types";
  if (relPath.endsWith(".wire.ts")) return "wire";
  if (relPath.endsWith(".core.ts")) return "core";
  return null;
}

function pushLayerIssue(file: string, rule: string, message: string, issues: GateIssue[]): void {
  issues.push({ file, line: 1, col: 1, rule, message });
}

function validatePair(fromFile: string, role: SrcRole, target: string, targetRole: SrcRole, issues: GateIssue[]): void {
  switch (role) {
    case "types":
      if (targetRole !== "types") pushLayerIssue(fromFile, "layer-boundary", `*.types.ts cannot import '${target}'`, issues);
      return;
    case "core":
      if (targetRole !== "types")
        pushLayerIssue(fromFile, "core-isolation", `*.core.ts cannot import '${target}' (only *.types.ts allowed)`, issues);
      return;
    case "wire":
      if (targetRole === "index") pushLayerIssue(fromFile, "layer-boundary", `*.wire.ts cannot import '${target}'`, issues);
      return;
    case "index":
      if (targetRole === "core")
        pushLayerIssue(fromFile, "layer-boundary", `src/index.ts cannot import '${target}' directly; expose via *.wire.ts`, issues);
  }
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

export function checkLayerArchitecture(
  productFiles: readonly string[],
  edges: ReadonlyMap<string, ReadonlySet<string>>,
  valueEdges: ReadonlyMap<string, ReadonlySet<string>>,
  issues: GateIssue[],
): void {
  const reachable = collectReachable(
    productFiles.filter((f) => classifySrcRole(f) === "index"),
    valueEdges,
  );
  for (const relPath of productFiles) {
    const role = classifySrcRole(relPath);
    if (role === null) {
      pushLayerIssue(relPath, "layer-naming", "src file must be src/index.ts, *.types.ts, *.wire.ts, or *.core.ts", issues);
      continue;
    }
    checkRoleEdges(relPath, role, edges.get(relPath), issues);
    if ((role === "core" || role === "wire") && !reachable.has(relPath)) {
      const rule = role === "core" ? "unused-core" : "unused-wire";
      pushLayerIssue(relPath, rule, `unused *.${role}.ts; unreachable from src/index.ts`, issues);
    }
  }
}
