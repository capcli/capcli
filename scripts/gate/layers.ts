import { extname, relative } from "node:path";
import { CODE_EXTS, type GateIssue, isProductSrc } from "./types.js";

type SrcRole = "index" | "types" | "wire" | "core" | "adapter" | "repo";

export function classifySrcRole(relPath: string): SrcRole | null {
  if (/^packages\/[^/]+\/src\/index\.ts$/.test(relPath)) return "index";
  if (relPath.endsWith(".types.ts")) return "types";
  if (relPath.endsWith(".wire.ts")) return "wire";
  if (relPath.endsWith(".core.ts")) return "core";
  if (relPath.endsWith(".adapter.ts")) return "adapter";
  if (relPath.endsWith(".repo.ts")) return "repo";
  return null;
}

function pushLayerIssue(file: string, rule: string, message: string, issues: GateIssue[]): void {
  issues.push({ file, line: 1, col: 1, rule, message });
}

const ALLOWED_ROLE_IMPORTS: Record<SrcRole, readonly SrcRole[]> = {
  types: ["types"],
  core: ["types", "core"],
  adapter: ["types"],
  repo: ["types", "core"],
  wire: ["types", "core", "adapter", "repo", "wire"],
  index: ["types", "core", "adapter", "repo", "wire"],
};

const ROLE_RULE_MAP: Record<SrcRole, string> = {
  types: "layer-boundary",
  core: "core-isolation",
  adapter: "adapter-isolation",
  repo: "layer-boundary",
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
  issues: GateIssue[],
): void {
  for (const relPath of productFiles) {
    const role = classifySrcRole(relPath);
    if (role === null) {
      pushLayerIssue(
        relPath,
        "layer-naming",
        "src file must be src/index.ts, *.types.ts, *.core.ts, *.adapter.ts, *.repo.ts, or *.wire.ts",
        issues,
      );
      continue;
    }
    checkRoleEdges(relPath, role, edges.get(relPath), issues);
  }
}
