import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type ts from "typescript";
import type { SourceEntry } from "./ast-shared.core.js";
import { OWNER_RULES, declaredSymbolNames } from "./owners.core.js";
import { type GateIssue, listFilesByExtension, relPosix } from "./types.core.js";

const DEMO_GENERATED_HEADINGS: ReadonlySet<string> = new Set(["tsconfig.json"]);
const JSCPD_IGNORE_LOCK: readonly string[] = [
  "**/node_modules/**",
  "**/dist/**",
  "**/coverage/**",
  "**/.git/**",
  "**/docs/**",
  "**/packages/*/assets/**",
  "**/*.test.ts",
  "**/*.spec.ts",
  "**/assets-src/**",
  "**/contracts.d.ts",
];

function checkGhostDocRefs(rootDir: string, issues: GateIssue[]): void {
  for (const file of listFilesByExtension(join(rootDir, "docs"), ".md")) {
    const rel = relPosix(rootDir, file);
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      for (const match of (lines[i] ?? "").matchAll(/docs\/[A-Za-z0-9_./-]+\.md/g)) {
        if (!existsSync(join(rootDir, match[0])))
          issues.push({ file: rel, line: i + 1, col: 1, rule: "docs-ghost-ref", message: `referenced doc '${match[0]}' does not exist` });
      }
    }
  }
}

function demoBlockAt(lines: readonly string[], headingLine: number): { fence: number; end: number } | null {
  let fence = headingLine + 1;
  while (fence < lines.length && !(lines[fence] ?? "").startsWith("```") && !(lines[fence] ?? "").startsWith("#")) fence++;
  if (fence >= lines.length || !(lines[fence] ?? "").startsWith("```")) return null;
  let end = fence + 1;
  while (end < lines.length && !(lines[end] ?? "").startsWith("```")) end++;
  return { fence, end };
}

function checkDemoHeading(rootDir: string, lines: readonly string[], i: number, issues: GateIssue[]): number {
  const heading = /^#{2,4} [^`]*`([^`]+)`/.exec(lines[i] ?? "");
  if (heading === null) return i;
  const target = heading[1] ?? "";
  if (DEMO_GENERATED_HEADINGS.has(target)) return i;
  const sourcePath = join(rootDir, "examples", "escrow-system", target);
  if (!existsSync(sourcePath)) {
    if (/^(?:lib|resources|views|cells|scenarios|server)\/[^*]+\.(?:ts|sql|json|md)$/.test(target))
      issues.push({
        file: "docs/capcli.demo.md",
        line: i + 1,
        col: 1,
        rule: "demo-heading-unbacked",
        message: `demo heading '${target}' has no backing file examples/escrow-system/${target}`,
      });
    return i;
  }
  const block = demoBlockAt(lines, i);
  if (block === null) return i;
  const text = lines
    .slice(block.fence + 1, block.end)
    .join("\n")
    .trim();
  if (text !== readFileSync(sourcePath, "utf8").trim())
    issues.push({
      file: "docs/capcli.demo.md",
      line: block.fence + 1,
      col: 1,
      rule: "demo-drift",
      message: `demo block for '${target}' drifts from examples/escrow-system/${target}; copy the source verbatim`,
    });
  return block.end;
}

function checkDemoDrift(rootDir: string, issues: GateIssue[]): void {
  const demoPath = join(rootDir, "docs", "capcli.demo.md");
  if (!existsSync(demoPath)) return;
  const lines = readFileSync(demoPath, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) i = checkDemoHeading(rootDir, lines, i, issues);
}

function checkJscpdIgnoreLock(rootDir: string, issues: GateIssue[]): void {
  const configPath = join(rootDir, ".jscpd.json");
  if (!existsSync(configPath)) return;
  const parsed: { ignore?: unknown } = JSON.parse(readFileSync(configPath, "utf8"));
  const ignore = Array.isArray(parsed.ignore) ? parsed.ignore.filter((entry): entry is string => typeof entry === "string") : [];
  if (JSON.stringify(ignore) !== JSON.stringify(JSCPD_IGNORE_LOCK))
    issues.push({
      file: ".jscpd.json",
      line: 1,
      col: 1,
      rule: "jscpd-ignore-lock",
      message:
        "jscpd ignore list is locked; assets-src payloads are shipped standalone and duplicate example shapes by design (7 known clones), any ignore change requires updating the lock in scripts/gate/docs-check.wire.ts with the clone count",
    });
}

function checkGateAllowlistPathsExist(rootDir: string, issues: GateIssue[]): void {
  const gateDir = join(rootDir, "scripts", "gate");
  for (const entry of readdirSync(gateDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
    const rel = `scripts/gate/${entry.name}`;
    const lines = readFileSync(join(gateDir, entry.name), "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      for (const match of (lines[i] ?? "").matchAll(/"(packages\/[A-Za-z0-9_./-]+\.ts)"/g)) {
        const target = match[1] ?? "";
        if (!existsSync(join(rootDir, target)))
          issues.push({
            file: rel,
            line: i + 1,
            col: 1,
            rule: "gate-allowlist-stale",
            message: `gate allowlist/owner path '${target}' does not exist; stale entries are resurrectable, delete or repoint`,
          });
      }
    }
  }
}

function checkOwnerRulesLive(programSfs: ReadonlyMap<string, ts.SourceFile>, issues: GateIssue[]): void {
  const entries: SourceEntry[] = [...programSfs.entries()].map(([rel, sf]) => ({ rel, sf }));
  const names = declaredSymbolNames(entries);
  for (const rule of OWNER_RULES) {
    if (![...names].some((name) => rule.pattern.test(name)))
      issues.push({
        file: "scripts/gate/owners.core.ts",
        line: 1,
        col: 1,
        rule: "owner-rule-dead",
        message: `owner pattern ${rule.pattern} matches zero live symbols (${rule.reason}); delete or repoint the dead rule`,
      });
  }
}

export function checkDocsAndGateLocks(rootDir: string, programSfs: ReadonlyMap<string, ts.SourceFile>, issues: GateIssue[]): void {
  checkGhostDocRefs(rootDir, issues);
  checkDemoDrift(rootDir, issues);
  checkJscpdIgnoreLock(rootDir, issues);
  checkGateAllowlistPathsExist(rootDir, issues);
  checkOwnerRulesLive(programSfs, issues);
}
