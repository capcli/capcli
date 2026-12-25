import { existsSync, readFileSync } from "node:fs";
import { extname, relative } from "node:path";
import ts from "typescript";
import { CODE_EXTS, type GateIssue, lineColAt } from "./types.js";

export function checkNonTsComments(rootDir: string, files: readonly string[], issues: GateIssue[]): void {
  for (const filePath of files) {
    if (extname(filePath) !== ".json" || !existsSync(filePath)) continue;
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    try {
      JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
      issues.push({ file: rel, line: 1, col: 1, rule: "invalid-json", message: "invalid JSON or comment in .json file" });
    }
  }
}

function isBinEntryFile(rel: string): boolean {
  const base = rel.split("/").pop() ?? "";
  return /(?:^|[-_.])bin(?:\.|$)/.test(base);
}

export function checkSourceFileComments(sf: ts.SourceFile, rel: string, issues: GateIssue[]): void {
  if (sf.text.startsWith("#!") && !isBinEntryFile(rel)) {
    issues.push({ file: rel, line: 1, col: 1, rule: "shebang-scope", message: "shebang allowed only in bin entry files" });
  }
  const visit = (node: ts.Node): void => {
    if (ts.isExpressionStatement(node) && (ts.isStringLiteral(node.expression) || ts.isNoSubstitutionTemplateLiteral(node.expression))) {
      const pos = lineColAt(sf.text, node.getStart(sf));
      issues.push({
        file: rel,
        line: pos.line,
        col: pos.col,
        rule: "no-standalone-string",
        message: "standalone string statement forbidden",
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

export function checkExtraTsComments(rootDir: string, files: readonly string[], checked: ReadonlySet<string>, issues: GateIssue[]): void {
  for (const filePath of files) {
    if (!CODE_EXTS.has(extname(filePath)) || !existsSync(filePath)) continue;
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    if (!checked.has(rel))
      checkSourceFileComments(ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.ESNext, true), rel, issues);
  }
}
