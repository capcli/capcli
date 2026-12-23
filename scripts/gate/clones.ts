import { createHash } from "node:crypto";
import ts from "typescript";
import { type GateIssue, isProductSrc } from "./types.js";

interface SourceEntry {
  readonly rel: string;
  readonly sf: ts.SourceFile;
}

interface CodeUnit {
  readonly rel: string;
  readonly line: number;
  readonly label: string;
  readonly hash: string;
  readonly shingles: ReadonlySet<string>;
}

const SHINGLE_SIZE = 5;

function countStatements(body: ts.Node): number {
  let count = 0;
  const walk = (n: ts.Node): void => {
    if (ts.isStatement(n) && !ts.isBlock(n)) count++;
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(body, walk);
  return count;
}

function normalizeToken(node: ts.Node, out: string[]): void {
  if (ts.isIdentifier(node)) out.push("ID");
  else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push("STR");
  else if (ts.isNumericLiteral(node)) out.push("NUM");
  else if (ts.isBinaryExpression(node)) out.push(`BIN_${ts.SyntaxKind[node.operatorToken.kind]}`);
  else out.push(ts.SyntaxKind[node.kind]);
  ts.forEachChild(node, (child) => normalizeToken(child, out));
}

function buildUnit(rel: string, line: number, label: string, tokens: readonly string[]): CodeUnit {
  const shingles = new Set<string>();
  for (let i = 0; i + SHINGLE_SIZE <= tokens.length; i++) {
    shingles.add(tokens.slice(i, i + SHINGLE_SIZE).join(" "));
  }
  const hash = createHash("sha256").update(tokens.join("\0")).digest("hex");
  return { rel, line, label, hash, shingles };
}

function unitLabel(node: ts.FunctionLikeDeclaration): string {
  if (node.name !== undefined && ts.isIdentifier(node.name)) return node.name.text;
  if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) return node.parent.name.text;
  return "<anon>";
}

function isCandidateFn(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function collectUnits(entry: SourceEntry, fnUnits: CodeUnit[], fileUnits: CodeUnit[]): void {
  if (!isProductSrc(entry.rel) || entry.rel.endsWith(".types.ts") || entry.rel.endsWith("/src/index.ts")) return;
  const fileTokens: string[] = [];
  normalizeToken(entry.sf, fileTokens);
  if (fileTokens.length >= 80) fileUnits.push(buildUnit(entry.rel, 1, entry.rel, fileTokens));
  const visit = (node: ts.Node): void => {
    if (isCandidateFn(node) && node.body !== undefined && countStatements(node.body) >= 8) {
      const tokens: string[] = [];
      normalizeToken(node.body, tokens);
      if (tokens.length >= 40) {
        const line = entry.sf.getLineAndCharacterOfPosition(node.getStart(entry.sf)).line + 1;
        fnUnits.push(buildUnit(entry.rel, line, unitLabel(node), tokens));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(entry.sf);
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let inter = 0;
  for (const s of a) if (b.has(s)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function reportClonePair(a: CodeUnit, b: CodeUnit, sim: number, issues: GateIssue[]): void {
  const pct = Math.round(sim * 100);
  issues.push({
    file: b.rel,
    line: b.line,
    col: 1,
    rule: "duplicate-code",
    message: `${pct}% structural clone of ${a.label} (${a.rel}:${a.line}); extract shared owner`,
  });
}

function compareUnits(units: readonly CodeUnit[], issues: GateIssue[]): void {
  const sorted = [...units].toSorted((a, b) => a.shingles.size - b.shingles.size);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    if (a === undefined) continue;
    const maxSize = a.shingles.size / 0.85;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j];
      if (b === undefined || b.shingles.size > maxSize) break;
      if (a.rel === b.rel) continue;
      const sim = a.hash === b.hash ? 1 : jaccard(a.shingles, b.shingles);
      if (sim >= 0.85) reportClonePair(a, b, sim, issues);
    }
  }
}

export function checkDuplicateCode(activeSfs: readonly SourceEntry[], issues: GateIssue[]): void {
  const fnUnits: CodeUnit[] = [];
  const fileUnits: CodeUnit[] = [];
  for (const entry of activeSfs) collectUnits(entry, fnUnits, fileUnits);
  compareUnits(fileUnits, issues);
  compareUnits(fnUnits, issues);
}
