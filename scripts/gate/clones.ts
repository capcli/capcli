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

const COMPOUND_ASSIGN_OPS: ReadonlyMap<ts.SyntaxKind, ts.SyntaxKind> = new Map([
  [ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.PlusToken],
  [ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.MinusToken],
  [ts.SyntaxKind.AsteriskEqualsToken, ts.SyntaxKind.AsteriskToken],
  [ts.SyntaxKind.SlashEqualsToken, ts.SyntaxKind.SlashToken],
  [ts.SyntaxKind.PercentEqualsToken, ts.SyntaxKind.PercentToken],
]);

function isLoopNode(node: ts.Node): boolean {
  return (
    ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)
  );
}

function normalizeToken(node: ts.Node, out: string[]): void {
  if (ts.isIdentifier(node)) out.push("ID");
  else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push("STR");
  else if (ts.isNumericLiteral(node)) out.push("NUM");
  else if (isLoopNode(node)) out.push("LOOP");
  else if (ts.isBinaryExpression(node)) {
    const op = COMPOUND_ASSIGN_OPS.get(node.operatorToken.kind) ?? node.operatorToken.kind;
    out.push(`BIN_${ts.SyntaxKind[op]}`);
  } else out.push(ts.SyntaxKind[node.kind]);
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
  if (!isProductSrc(entry.rel) || entry.rel.endsWith("/src/index.ts")) return;
  if (!entry.rel.endsWith(".types.ts")) {
    const fileTokens: string[] = [];
    normalizeToken(entry.sf, fileTokens);
    if (fileTokens.length >= 80) fileUnits.push(buildUnit(entry.rel, 1, entry.rel, fileTokens));
  }
  const visit = (node: ts.Node): void => {
    if (isCandidateFn(node) && node.body !== undefined && countStatements(node.body) >= 3) {
      const tokens: string[] = [];
      normalizeToken(node.body, tokens);
      if (tokens.length >= 25) {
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

const DISTINCTIVE_LITERAL_RE = /^[A-Za-z0-9+/=_-]{40,}$/;

function checkDistinctiveLiterals(activeSfs: readonly SourceEntry[], issues: GateIssue[]): void {
  const seen = new Map<string, { rel: string; line: number }>();
  const reported = new Set<string>();
  for (const entry of activeSfs) {
    if (!isProductSrc(entry.rel) || entry.rel.endsWith("/src/index.ts")) continue;
    const visit = (node: ts.Node): void => {
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && DISTINCTIVE_LITERAL_RE.test(node.text)) {
        const line = entry.sf.getLineAndCharacterOfPosition(node.getStart(entry.sf)).line + 1;
        const first = seen.get(node.text);
        if (first === undefined) seen.set(node.text, { rel: entry.rel, line });
        else if (first.rel !== entry.rel && !reported.has(`${node.text}\0${entry.rel}`)) {
          reported.add(`${node.text}\0${entry.rel}`);
          issues.push({
            file: entry.rel,
            line,
            col: 1,
            rule: "duplicate-code",
            message: `distinctive literal duplicated from ${first.rel}:${first.line}; extract shared owner`,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(entry.sf);
  }
}

export function checkDuplicateCode(activeSfs: readonly SourceEntry[], issues: GateIssue[]): void {
  const fnUnits: CodeUnit[] = [];
  const fileUnits: CodeUnit[] = [];
  for (const entry of activeSfs) collectUnits(entry, fnUnits, fileUnits);
  compareUnits(fileUnits, issues);
  compareUnits(fnUnits, issues);
  checkDistinctiveLiterals(activeSfs, issues);
}
