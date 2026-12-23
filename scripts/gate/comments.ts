import { readFileSync, writeFileSync } from "node:fs";
import { extname, relative } from "node:path";
import ts from "typescript";
import { filterNonShebang, findHashComments, stripHashComments } from "./hash-comments.js";
import { CODE_EXTS, type GateIssue, lineColAt } from "./types.js";

interface CommentSpan {
  pos: number;
  end: number;
}

const HASH_EXTS: ReadonlySet<string> = new Set([".yml", ".yaml", ".toml"]);

function collectLeafTokens(node: ts.Node, sf: ts.SourceFile, out: ts.Node[]): void {
  if (ts.isJSDoc(node)) return;
  const children = node.getChildren(sf);
  if (children.length === 0) {
    if (node.kind !== ts.SyntaxKind.SyntaxList) out.push(node);
    return;
  }
  for (const child of children) collectLeafTokens(child, sf, out);
}

function isAllowedContractComment(raw: string): boolean {
  if (/^\/\*\*(?!\*)[\s\S]*\*\/$/.test(raw) && raw.split("\n").length <= 3) return true;
  return /^\/\/\s*(?:INVARIANT|OWNER):\s+\S/.test(raw);
}

function findTsCommentsInSourceFile(sf: ts.SourceFile): CommentSpan[] {
  const tokens: ts.Node[] = [];
  collectLeafTokens(sf, sf, tokens);
  const byPos = new Map<number, CommentSpan>();
  const addRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
    if (ranges === undefined) return;
    for (const range of ranges) {
      if (byPos.has(range.pos) || isAllowedContractComment(sf.text.slice(range.pos, range.end))) continue;
      byPos.set(range.pos, { pos: range.pos, end: range.end });
    }
  };
  for (const token of tokens) {
    addRanges(ts.getLeadingCommentRanges(sf.text, token.pos));
    addRanges(ts.getTrailingCommentRanges(sf.text, token.end));
  }
  return [...byPos.values()].toSorted((a, b) => a.pos - b.pos);
}

function needsSpaceBetween(prevChar: string | undefined, nextChar: string | undefined): boolean {
  const isIdent = (ch: string | undefined): boolean => ch !== undefined && /^[A-Za-z0-9_$]$/.test(ch);
  if (isIdent(prevChar) && isIdent(nextChar)) return true;
  if ((prevChar === "+" && nextChar === "+") || (prevChar === "-" && nextChar === "-")) return true;
  return (prevChar === "/" && (nextChar === "/" || nextChar === "*")) || (prevChar === "*" && nextChar === "/");
}

function cleanupTouchedLines(joined: string, touchedLines: ReadonlySet<number>): string {
  const lines = joined.split("\n");
  const out: string[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line === undefined) continue;
    if (!touchedLines.has(idx)) {
      out.push(line);
      continue;
    }
    const hasCr = line.endsWith("\r");
    const trimmed = (hasCr ? line.slice(0, -1) : line).replace(/[ \t]+$/, "");
    if (trimmed !== "") out.push(hasCr ? `${trimmed}\r` : trimmed);
  }
  return out.join("\n");
}

function stripTsComments(content: string, spans: readonly CommentSpan[]): string {
  if (spans.length === 0) return content;
  const chunks: string[] = [];
  const touchedLines = new Set<number>();
  let cursor = 0;
  let currentLine = 0;
  for (const span of spans) {
    if (span.pos < cursor) continue;
    const kept = content.slice(cursor, span.pos);
    chunks.push(kept);
    for (let i = 0; i < kept.length; i++) if (kept.charCodeAt(i) === 10) currentLine++;
    touchedLines.add(currentLine);
    if (!content.slice(span.pos, span.end).includes("\n") && needsSpaceBetween(content[span.pos - 1], content[span.end])) chunks.push(" ");
    cursor = span.end;
  }
  chunks.push(content.slice(cursor));
  return cleanupTouchedLines(chunks.join(""), touchedLines);
}

function checkHashHits(rel: string, content: string, shell: boolean, issues: GateIssue[]): void {
  const raw = findHashComments(content);
  const hits = shell ? filterNonShebang(raw, content) : raw;
  for (const hit of hits) issues.push({ file: rel, line: hit.line, col: hit.col, rule: "no-comments", message: "comments forbidden" });
}

export function checkNonTsComments(rootDir: string, files: readonly string[], issues: GateIssue[]): void {
  for (const filePath of files) {
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    const ext = extname(filePath);
    const shell = ext === ".sh" || rel.startsWith(".githooks/");
    if (CODE_EXTS.has(ext) || (ext !== ".json" && !HASH_EXTS.has(ext) && !shell)) continue;
    const content = readFileSync(filePath, "utf8");
    if (ext === ".json") {
      try {
        JSON.parse(content);
      } catch {
        issues.push({ file: rel, line: 1, col: 1, rule: "no-comments", message: "invalid JSON or comment in .json file" });
      }
      continue;
    }
    checkHashHits(rel, content, shell, issues);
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
  for (const span of findTsCommentsInSourceFile(sf)) {
    const pos = lineColAt(sf.text, span.pos);
    issues.push({ file: rel, line: pos.line, col: pos.col, rule: "no-comments", message: "comments forbidden" });
  }
  const visit = (node: ts.Node): void => {
    if (ts.isExpressionStatement(node) && (ts.isStringLiteral(node.expression) || ts.isNoSubstitutionTemplateLiteral(node.expression))) {
      const pos = lineColAt(sf.text, node.getStart(sf));
      issues.push({ file: rel, line: pos.line, col: pos.col, rule: "no-comments", message: "standalone string statement forbidden" });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

export function checkExtraTsComments(rootDir: string, files: readonly string[], checked: ReadonlySet<string>, issues: GateIssue[]): void {
  for (const filePath of files) {
    if (!CODE_EXTS.has(extname(filePath))) continue;
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    if (!checked.has(rel))
      checkSourceFileComments(ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.ESNext, true), rel, issues);
  }
}

export function fixRepoComments(rootDir: string, files: readonly string[], issues: GateIssue[]): number {
  let cleaned = 0;
  for (const filePath of files) {
    const rel = relative(rootDir, filePath).replaceAll("\\", "/");
    const ext = extname(filePath);
    const content = readFileSync(filePath, "utf8");
    if (CODE_EXTS.has(ext)) {
      const spans = findTsCommentsInSourceFile(ts.createSourceFile(filePath, content, ts.ScriptTarget.ESNext, true));
      if (spans.length === 0) continue;
      const stripped = stripTsComments(content, spans);
      if (stripped !== content) {
        writeFileSync(filePath, stripped, "utf8");
        cleaned++;
      }
      checkSourceFileComments(ts.createSourceFile(filePath, stripped, ts.ScriptTarget.ESNext, true), rel, issues);
      continue;
    }
    const shell = ext === ".sh" || rel.startsWith(".githooks/");
    if (!HASH_EXTS.has(ext) && !shell) continue;
    const hits = shell ? filterNonShebang(findHashComments(content), content) : findHashComments(content);
    if (hits.length === 0) continue;
    const stripped = stripHashComments(content, shell);
    if (stripped !== content) {
      writeFileSync(filePath, stripped, "utf8");
      cleaned++;
    }
    checkHashHits(rel, stripped, shell, issues);
  }
  return cleaned;
}
