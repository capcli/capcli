import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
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

interface DocFile {
  readonly rel: string;
  readonly lines: readonly string[];
}

function docFiles(rootDir: string): DocFile[] {
  return listFilesByExtension(join(rootDir, "docs"), ".md").map((file) => ({
    rel: relPosix(rootDir, file),
    lines: readFileSync(file, "utf8").split("\n"),
  }));
}

const GHOST_REF_SPECS: readonly {
  readonly pattern: RegExp;
  readonly col: (match: RegExpMatchArray) => number;
  readonly message: (ref: string) => string;
}[] = [
  { pattern: /docs\/[A-Za-z0-9_./-]+\.md/g, col: () => 1, message: (ref) => `referenced doc '${ref}' does not exist` },
  {
    pattern: /(?:packages|extensions)\/[A-Za-z0-9_-]+\/src\/[A-Za-z0-9_./-]+\.ts/g,
    col: (match) => (match.index ?? 0) + 1,
    message: (ref) => `cited source path '${ref}' does not exist on disk`,
  },
];

function checkGhostDocRefs(rootDir: string, issues: GateIssue[]): void {
  for (const { rel, lines } of docFiles(rootDir)) {
    for (const [i, line] of lines.entries()) {
      for (const spec of GHOST_REF_SPECS) {
        for (const match of line.matchAll(spec.pattern)) {
          if (!existsSync(join(rootDir, match[0])))
            issues.push({ file: rel, line: i + 1, col: spec.col(match), rule: "docs-ghost-ref", message: spec.message(match[0]) });
        }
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

function demoMessageCount(rootDir: string): number | null {
  const indexPath = join(rootDir, "examples", "escrow-system", "cells", "escrow_order", "index.ts");
  if (!existsSync(indexPath)) return null;
  const sf = ts.createSourceFile(indexPath, readFileSync(indexPath, "utf8"), ts.ScriptTarget.ESNext, true);
  let count: number | null = null;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "messages" &&
      node.arguments[0] !== undefined &&
      ts.isObjectLiteralExpression(node.arguments[0])
    )
      count = node.arguments[0].properties.length;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

function checkDemoCoverage(rootDir: string, lines: readonly string[], issues: GateIssue[]): void {
  const text = lines.join("\n");
  const viewsDir = join(rootDir, "examples", "escrow-system", "views");
  if (existsSync(viewsDir)) {
    for (const entry of readdirSync(viewsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".sql") && !text.includes(`views/${entry.name}`))
        issues.push({
          file: "docs/capcli.demo.md",
          line: 1,
          col: 1,
          rule: "demo-drift",
          message: `demo never cites examples/escrow-system/views/${entry.name}; view coverage drifted`,
        });
    }
  }
  const messages = demoMessageCount(rootDir);
  if (messages === null) return;
  for (let i = 0; i < lines.length; i++) {
    for (const match of (lines[i] ?? "").matchAll(/can_invoke (\d+)\/(\d+)/g)) {
      const numerator = Number(match[1]);
      const denominator = Number(match[2]);
      if (denominator !== messages || numerator > denominator)
        issues.push({
          file: "docs/capcli.demo.md",
          line: i + 1,
          col: 1,
          rule: "demo-drift",
          message: `demo can_invoke ${numerator}/${denominator} drifts from escrow_order message count ${messages}`,
        });
    }
  }
}

function checkDemoDrift(rootDir: string, issues: GateIssue[]): void {
  const demoPath = join(rootDir, "docs", "capcli.demo.md");
  if (!existsSync(demoPath)) return;
  const lines = readFileSync(demoPath, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) i = checkDemoHeading(rootDir, lines, i, issues);
  checkDemoCoverage(rootDir, lines, issues);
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
      for (const match of (lines[i] ?? "").matchAll(/["']((?:packages|extensions)\/[A-Za-z0-9_./-]+\.ts)["']/g)) {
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

function interfaceFields(programSfs: ReadonlyMap<string, ts.SourceFile>, rel: string, name: string): string[] | null {
  const sf = programSfs.get(rel);
  if (sf === undefined) return null;
  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === name)
      return stmt.members.flatMap((member) =>
        member.name !== undefined && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) ? [member.name.text] : [],
      );
  }
  return null;
}

function setDiff(expected: readonly string[], actual: readonly string[]): string {
  const missing = expected.filter((field) => !actual.includes(field));
  const extra = actual.filter((field) => !expected.includes(field));
  return `missing [${missing.join(", ")}] extra [${extra.join(", ")}]`;
}

function docTableColumns(line: string, table: string): string[] | null {
  if (!line.startsWith(`| \`${table}\` |`)) return null;
  const paren = /\`\(([^)]*)\)\`/.exec(line);
  if (paren === null) return null;
  return (paren[1] ?? "")
    .split(",")
    .map((segment) => /^\s*([a-z_][a-z0-9_]*)/.exec(segment)?.[1] ?? "")
    .filter((column) => column.length > 0);
}

function pushSchemaDrift(issues: GateIssue[], rel: string, line: number, message: string): void {
  issues.push({ file: rel, line, col: 1, rule: "docs-schema-drift", message });
}

function checkFieldCountClaims(
  rel: string,
  lines: readonly string[],
  label: string,
  pattern: RegExp,
  expected: number,
  issues: GateIssue[],
): void {
  for (const [i, line] of lines.entries()) {
    for (const match of line.matchAll(pattern)) {
      const claimed = Number(match[1] ?? match[2]);
      if (claimed !== expected)
        pushSchemaDrift(issues, rel, i + 1, `${label} field count ${claimed} in docs drifts from ${expected} fields in code`);
    }
  }
}

function checkSignalTable(rel: string, lines: readonly string[], signalFields: readonly string[], issues: GateIssue[]): void {
  let inSignalSection = false;
  let rows: string[] = [];
  let startLine = 1;
  const flush = (): void => {
    if (rows.length >= 5 && setDiff(signalFields, rows) !== "missing [] extra []")
      pushSchemaDrift(issues, rel, startLine, `SignalRecord field table drifts from code: ${setDiff(signalFields, rows)}`);
    rows = [];
  };
  for (const [i, line] of lines.entries()) {
    if (/^#{1,4} /.test(line)) {
      flush();
      inSignalSection = /Signal/.test(line);
      startLine = i + 1;
      continue;
    }
    if (!inSignalSection) continue;
    const row = /^\| `([a-z_][a-z0-9_]*)` \|/.exec(line);
    if (row !== null && row[1] !== undefined) rows.push(row[1]);
  }
  flush();
}

function checkDocsSchema(rootDir: string, programSfs: ReadonlyMap<string, ts.SourceFile>, issues: GateIssue[]): void {
  const signalFields = interfaceFields(programSfs, "packages/protocol/src/wire.types.ts", "SignalRecord");
  const metaFields = interfaceFields(programSfs, "packages/protocol/src/engine.types.ts", "RuntimeMetaRow");
  if (signalFields === null || metaFields === null) {
    issues.push({
      file: "packages/protocol/src/wire.types.ts",
      line: 1,
      col: 1,
      rule: "docs-schema-drift",
      message: "SignalRecord/RuntimeMetaRow not found in gate program; docs schema check cannot verify, failing closed",
    });
    return;
  }
  const signalColumns = signalFields.map((field) => (field === "precondition" ? "precondition_json" : field));
  const expectedSignalColumns = [...signalColumns, "attempts", "leased_until", "status"];
  const expectedMetaColumns = [...metaFields, "cutover_locked", "mirror_fenced"];
  for (const { rel, lines } of docFiles(rootDir)) {
    checkFieldCountClaims(
      rel,
      lines,
      "SignalRecord",
      /(\d+) fields[^\n]*SignalRecord|SignalRecord[^\n]*(\d+) fields/g,
      signalFields.length,
      issues,
    );
    checkFieldCountClaims(rel, lines, "Signal", /Signal fields \| \*\*(\d+)\*\*/g, signalFields.length, issues);
    checkFieldCountClaims(
      rel,
      lines,
      "RuntimeMetaRow",
      /(\d+) fields[^\n]*RuntimeMetaRow|RuntimeMetaRow[^\n]*(\d+) fields/g,
      metaFields.length,
      issues,
    );
    checkSignalTable(rel, lines, signalFields, issues);
    const tableSpecs = [
      { table: "signals", expected: expectedSignalColumns, label: "signals table columns drift from SignalRecord" },
      { table: "runtime_meta", expected: expectedMetaColumns, label: "runtime_meta table columns drift from RuntimeMetaRow" },
    ];
    for (const [i, line] of lines.entries()) {
      for (const spec of tableSpecs) {
        const columns = docTableColumns(line, spec.table);
        if (columns !== null && setDiff(spec.expected, columns) !== "missing [] extra []")
          pushSchemaDrift(issues, rel, i + 1, `${spec.label}: ${setDiff(spec.expected, columns)}`);
      }
    }
  }
}

function workflowJobs(lines: readonly string[]): Map<string, string[]> {
  const jobs = new Map<string, string[]>();
  let inJobs = false;
  let job: string | null = null;
  let inNeedsList = false;
  for (const line of lines) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
    if (/^\S/.test(line)) break;
    const jobMatch = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (jobMatch !== null) {
      job = jobMatch[1] ?? null;
      inNeedsList = false;
      if (job !== null && !jobs.has(job)) jobs.set(job, []);
      continue;
    }
    if (job === null) continue;
    const needsMatch = /^ {4}needs:\s*(.*)$/.exec(line);
    if (needsMatch !== null) {
      const inline = (needsMatch[1] ?? "").trim();
      inNeedsList = inline.length === 0;
      const names = inline
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((name) => name.trim().replace(/^["']|["']$/g, ""))
        .filter((name) => name.length > 0);
      jobs.get(job)?.push(...names);
      continue;
    }
    if (inNeedsList) {
      const item = /^ {6}- +["']?([A-Za-z0-9_-]+)["']?\s*$/.exec(line);
      if (item !== null && item[1] !== undefined) {
        jobs.get(job)?.push(item[1]);
        continue;
      }
      inNeedsList = false;
    }
  }
  return jobs;
}

function pushCiNeedsLock(issues: GateIssue[], message: string): void {
  issues.push({ file: ".github/workflows/ci.yml", line: 1, col: 1, rule: "ci-needs-lock", message });
}

function checkWorkflowNeedsLock(rootDir: string, issues: GateIssue[]): void {
  const workflowPath = join(rootDir, ".github", "workflows", "ci.yml");
  if (!existsSync(workflowPath)) return;
  const jobs = workflowJobs(readFileSync(workflowPath, "utf8").split("\n"));
  if (!jobs.has("gate")) pushCiNeedsLock(issues, "CI gate job missing; the gate job must exist and run independently");
  for (const job of ["test", "build"]) {
    if ((jobs.get(job) ?? []).includes("gate"))
      pushCiNeedsLock(issues, `CI job '${job}' must not need gate; test and build run independently of the gate job`);
  }
}

export function checkDocsAndGateLocks(rootDir: string, programSfs: ReadonlyMap<string, ts.SourceFile>, issues: GateIssue[]): void {
  checkGhostDocRefs(rootDir, issues);
  checkDocsSchema(rootDir, programSfs, issues);
  checkDemoDrift(rootDir, issues);
  checkJscpdIgnoreLock(rootDir, issues);
  checkGateAllowlistPathsExist(rootDir, issues);
  checkOwnerRulesLive(programSfs, issues);
  checkWorkflowNeedsLock(rootDir, issues);
}
