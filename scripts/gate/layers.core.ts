import { extname } from "node:path";
import { CODE_EXTS, type GateIssue, isProductSrc, relPosix } from "./types.core.js";

type SrcRole = "index" | "types" | "wire" | "core" | "adapter";

export function classifySrcRole(relPath: string): SrcRole | null {
  if (/^(?:packages|extensions)\/[^/]+\/src\/index\.ts$/.test(relPath)) return "index";
  if (relPath === "packages/ext-sdk/src/test.ts") return "index";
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
  core: ["types", "core", "wire"],
  adapter: ["types", "adapter"],
  wire: ["types", "core", "adapter", "wire"],
  index: ["types", "core", "adapter", "wire"],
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

export function collectProductSrcFiles(rootDir: string, allFiles: readonly string[]): string[] {
  const out: string[] = [];
  for (const filePath of allFiles) {
    const rel = relPosix(rootDir, filePath);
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
      pushLayerIssue(relPath, "layer-naming", "src file must be src/index.ts, *.types.ts, *.core.ts, *.adapter.ts, or *.wire.ts", issues);
      continue;
    }
    checkRoleEdges(relPath, role, edges.get(relPath), issues);
  }
}

const CANONICAL_CODE_PATHS: readonly RegExp[] = [
  /^packages\/[^/]+\/src\/index\.ts$/,
  /^packages\/[^/]+\/src\/(?:[^/]+\/)*[^/]+\.(?:types|core|adapter|wire)\.ts$/,
  /^packages\/[^/]+\/test\/(?:[^/]+\/)*[^/]+\.test\.ts$/,
  /^packages\/[^/]+\/test\/fixtures\/(?:[^/]+\/)*[^/]+\.ts$/,
  /^extensions\/[^/]+\/src\/index\.ts$/,
  /^extensions\/[^/]+\/src\/(?:[^/]+\/)*[^/]+\.(?:types|core|adapter|wire)\.ts$/,
  /^extensions\/[^/]+\/test\/(?:[^/]+\/)*[^/]+\.test\.ts$/,
  /^extensions\/[^/]+\/test\/fixtures\/(?:[^/]+\/)*[^/]+\.ts$/,
  /^extensions\/[^/]+\/scripts\/[^/]+\.wire\.ts$/,
  /^packages\/surface\/assets-src\/sdk\/examples\/[^/]+\.cell\.ts$/,
  /^packages\/ext-sdk\/src\/test\.ts$/,
  /^packages\/ext-sdk\/examples\/[^/.]+\.ext\.ts$/,
  /^packages\/surface\/assets-src\/profiles\/[^/]+\/(?:cells|contracts\/views)\/[^/.]+\.ts$/,
  /^packages\/surface\/assets-src\/profiles\/[^/]+\/extensions\/[^/.]+\.ext\.ts$/,
  /^examples\/[^/]+\/extensions\/[^/.]+\.ext\.ts$/,
  /^scripts\/(?:gate\/)?[^/]+\.(?:types|core|wire)\.ts$/,
  /^scripts\/gate\/[^/]+\.test\.ts$/,
  /^examples\/[^/]+\/cells\/[^/.]+\.ts$/,
  /^examples\/[^/]+\/cells\/[^/]+\/index\.ts$/,
  /^examples\/[^/]+\/cells\/[^/]+\/(?:src|fixtures)\/[^/]+\.core\.ts$/,
  /^examples\/[^/]+\/resources\/[^/.]+\.ts$/,
  /^examples\/[^/]+\/contracts\/views\/[^/.]+\.ts$/,
  /^examples\/[^/]+\/contracts\.d\.ts$/,
  /^examples\/[^/]+\/scenarios\/[^/.]+\.ts$/,
  /^examples\/[^/]+\/server\/[^/]+\.wire\.ts$/,
  /^examples\/[^/]+\/lib\/[^/]+\.core\.ts$/,
  /^examples\/[^/]+\/test\/[^/]+\.test\.ts$/,
  /^examples\/[^/]+\/views\/[^/]+\.sql$/,
  /^examples\/[^/]+\/e2e\.sh$/,
  /^\.githooks\/[^/]+$/,
];

const ALLOWED_FILE_EXTS: ReadonlySet<string> = new Set([
  ".ts",
  ".md",
  ".json",
  ".sql",
  ".manifest",
  ".capcli-root",
  ".yml",
  ".yaml",
  ".sh",
  ".toml",
  ".lock",
  ".txt",
]);
const ALLOWED_BASENAMES: ReadonlySet<string> = new Set([".gitignore", ".gitattributes", "CODEOWNERS", ".capcli-root"]);

function checkSuffixFile(rootDir: string, filePath: string, issues: GateIssue[]): void {
  const rel = relPosix(rootDir, filePath);
  const ext = extname(rel);
  const base = rel.split("/").pop() ?? "";
  if (rel.startsWith(".githooks/") || rel.endsWith(".tsbuildinfo") || base.includes(".tmp.")) return;
  if (/^(?:packages|extensions)\/[^/]+\/test\//.test(rel) && [".txt", ".json", ".md", ".sql"].includes(ext)) return;
  if (!ALLOWED_FILE_EXTS.has(ext) && !ALLOWED_BASENAMES.has(base)) {
    pushLayerIssue(rel, "foreign-suffix", `file type '${ext === "" ? base : ext}' is outside the closed suffix whitelist`, issues);
    return;
  }
  if (!CODE_EXTS.has(ext) && ext !== ".sh" && ext !== ".sql") return;
  if (!CANONICAL_CODE_PATHS.some((pattern) => pattern.test(rel)))
    pushLayerIssue(rel, "foreign-suffix", "code file path is outside the canonical suffix whitelist", issues);
}

export function checkSuffixWhitelist(rootDir: string, files: readonly string[], issues: GateIssue[]): void {
  for (const filePath of files) checkSuffixFile(rootDir, filePath, issues);
}
