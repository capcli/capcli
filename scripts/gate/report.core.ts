import type { GateIssue } from "./types.core.js";

export function formatBulkReport(issues: readonly GateIssue[]): string {
  const byRule = new Map<string, GateIssue[]>();
  for (const issue of issues) {
    const list = byRule.get(issue.rule) ?? [];
    list.push(issue);
    byRule.set(issue.rule, list);
  }
  const errors = issues.filter((issue) => issue.severity !== "warn").length;
  const lines: string[] = [`FAIL ${errors} error(s), ${issues.length - errors} warning(s) across ${byRule.size} rule(s)`];
  for (const [rule, list] of [...byRule.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    lines.push(`[${rule}] ${list.length}`);
    for (const issue of list.toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line))
      lines.push(`  ${issue.file}:${issue.line}:${issue.col} ${issue.message}`);
  }
  return lines.join("\n");
}
