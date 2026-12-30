import { createHash } from "node:crypto";
import ts from "typescript";
import { type SourceEntry, walkDescendants } from "./ast-shared.core.js";
import { type GateIssue, isProductSrc } from "./types.core.js";

interface CodeUnit {
  readonly rel: string;
  readonly line: number;
  readonly endLine: number;
  readonly label: string;
  readonly hash: string;
  readonly shingles: ReadonlySet<string>;
  readonly small: boolean;
}

const SHINGLE_SIZE = 5;

function countStatements(body: ts.Node): number {
  let count = 0;
  walkDescendants(body, (n) => {
    if (ts.isStatement(n) && !ts.isBlock(n)) count++;
  });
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

function normalizeToken(node: ts.Node, out: string[], named = false): void {
  if (named && ts.isPropertyAccessExpression(node)) {
    normalizeToken(node.expression, out, named);
    out.push(`PROP_${node.name.text}`);
    return;
  }
  if (named && ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    out.push(`CALL_${node.expression.text}`);
    for (const arg of node.arguments) normalizeToken(arg, out, named);
    return;
  }
  if (ts.isIdentifier(node)) out.push("ID");
  else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(named ? `STR_${node.text}` : "STR");
  else if (ts.isNumericLiteral(node)) out.push(named ? `NUM_${node.text}` : "NUM");
  else if (isLoopNode(node)) out.push("LOOP");
  else if (ts.isBinaryExpression(node)) {
    const op = COMPOUND_ASSIGN_OPS.get(node.operatorToken.kind) ?? node.operatorToken.kind;
    out.push(`BIN_${ts.SyntaxKind[op]}`);
  } else out.push(ts.SyntaxKind[node.kind]);
  ts.forEachChild(node, (child) => normalizeToken(child, out, named));
}

function buildUnit(rel: string, line: number, endLine: number, label: string, tokens: readonly string[], small = false): CodeUnit {
  const shingles = new Set<string>();
  for (let i = 0; i + SHINGLE_SIZE <= tokens.length; i++) {
    shingles.add(tokens.slice(i, i + SHINGLE_SIZE).join(" "));
  }
  const hash = createHash("sha256").update(tokens.join("\0")).digest("hex");
  return { rel, line, endLine, label, hash, shingles, small };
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
  const fileTokens: string[] = [];
  normalizeToken(entry.sf, fileTokens);
  if (fileTokens.length >= 80) fileUnits.push(buildUnit(entry.rel, 1, entry.sf.text.split("\n").length, entry.rel, fileTokens));
  const visit = (node: ts.Node): void => {
    if (isCandidateFn(node) && node.body !== undefined) {
      const stmts = ts.isBlock(node.body) ? countStatements(node.body) : 1;
      const line = entry.sf.getLineAndCharacterOfPosition(node.getStart(entry.sf)).line + 1;
      const endLine = entry.sf.getLineAndCharacterOfPosition(node.end).line + 1;
      if (stmts >= 3) {
        const tokens: string[] = [];
        normalizeToken(node.body, tokens);
        if (tokens.length >= 18) fnUnits.push(buildUnit(entry.rel, line, endLine, unitLabel(node), tokens));
      } else if (stmts >= 1) {
        const tokens: string[] = [];
        normalizeToken(node.body, tokens, true);
        const distinctive = tokens.filter((t) => /^(?:CALL|PROP)_[A-Za-z_$][A-Za-z0-9_$]{3,}$/.test(t)).length;
        if (tokens.length >= 4 && distinctive >= 2) fnUnits.push(buildUnit(entry.rel, line, endLine, unitLabel(node), tokens, true));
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
      if (a.rel === b.rel && a.line <= b.endLine && b.line <= a.endLine) continue;
      if (a.small || b.small) {
        if (a.hash === b.hash && a.label !== b.label) reportClonePair(a, b, 1, issues);
        continue;
      }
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
