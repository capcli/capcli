import ts from "typescript";
import { FORBIDDEN_PROTO_KEYS, type GateIssue, TRANSPORT_CONSOLE_ALLOW, addNodeIssue, isProductSrc, isTestPath } from "./types.js";

const STUB_PATTERN = /\b(?:TODO|FIXME|XXX|HACK)\b|not implemented/i;
const SSOT_DIRS: readonly string[] = ["packages/protocol/src/", "packages/contracts/src/"];
const SSOT_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set(["E_PERMIT_INVALID", "E_SECRET_LEAK", "E_VERIFY_AST"]);

function isFuncLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node)
  );
}

function isLogicalBinary(node: ts.Node): boolean {
  if (!ts.isBinaryExpression(node)) return false;
  const k = node.operatorToken.kind;
  return k === ts.SyntaxKind.AmpersandAmpersandToken || k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.QuestionQuestionToken;
}

function isBranchNode(node: ts.Node): boolean {
  if (ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isCaseClause(node) || ts.isCatchClause(node)) return true;
  return (
    ts.isForStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    isLogicalBinary(node)
  );
}

function countFnMetrics(body: ts.Node): { statements: number; branches: number } {
  let statements = 0;
  let branches = 1;
  const walk = (node: ts.Node): void => {
    if (isFuncLike(node)) return;
    if (ts.isStatement(node) && !ts.isBlock(node)) statements++;
    if (isBranchNode(node)) branches++;
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(body, walk);
  return { statements, branches };
}

function endsWithReturnOrThrow(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
  if (!ts.isBlock(stmt) || stmt.statements.length === 0) return false;
  const last = stmt.statements[stmt.statements.length - 1];
  return last !== undefined && (ts.isReturnStatement(last) || ts.isThrowStatement(last));
}

function isSingleBoolReturn(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) {
    return stmt.expression.kind === ts.SyntaxKind.TrueKeyword || stmt.expression.kind === ts.SyntaxKind.FalseKeyword;
  }
  if (!ts.isBlock(stmt) || stmt.statements.length !== 1) return false;
  const only = stmt.statements[0];
  return only !== undefined && isSingleBoolReturn(only);
}

function checkStatementPair(sf: ts.SourceFile, relPath: string, curr: ts.Statement, next: ts.Statement, issues: GateIssue[]): void {
  if (!ts.isVariableStatement(curr) || !ts.isReturnStatement(next) || next.expression === undefined) return;
  const decl = curr.declarationList.declarations[0];
  if (curr.declarationList.declarations.length !== 1 || decl === undefined || !ts.isIdentifier(decl.name) || decl.initializer === undefined)
    return;
  if (ts.isIdentifier(next.expression) && next.expression.text === decl.name.text) {
    addNodeIssue(sf, relPath, curr, "fewest-loc", `inline return of '${decl.name.text}'`, issues);
  }
}

function checkBlockControl(sf: ts.SourceFile, relPath: string, block: ts.Block, issues: GateIssue[]): void {
  for (let i = 0; i + 1 < block.statements.length; i++) {
    const curr = block.statements[i];
    const next = block.statements[i + 1];
    if (curr === undefined || next === undefined) continue;
    checkStatementPair(sf, relPath, curr, next, issues);
  }
}

function checkArrowOneline(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isArrowFunction(node) || !ts.isBlock(node.body) || node.body.statements.length !== 1) return;
  const only = node.body.statements[0];
  if (only !== undefined && ts.isReturnStatement(only) && only.expression !== undefined) {
    addNodeIssue(sf, relPath, node, "oneline-first", "use concise arrow expression without { return }", issues);
  }
}

function checkTernaryNesting(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  const nested =
    ts.isConditionalExpression(node) &&
    (ts.isConditionalExpression(node.whenTrue) || ts.isConditionalExpression(node.whenFalse) || ts.isConditionalExpression(node.condition));
  if (nested) addNodeIssue(sf, relPath, node, "no-nested-ternary", "nested ternary forbidden", issues);
}

function checkIfStatementHygiene(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isIfStatement(node) || node.elseStatement === undefined) return;
  if (isSingleBoolReturn(node.thenStatement) && isSingleBoolReturn(node.elseStatement)) {
    addNodeIssue(sf, relPath, node, "fewest-loc", "return boolean expression directly", issues);
  } else if (endsWithReturnOrThrow(node.thenStatement)) {
    addNodeIssue(sf, relPath, node.elseStatement, "fewest-loc", "redundant else after return/throw", issues);
  }
}

function checkControlHygiene(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (ts.isBlock(node)) checkBlockControl(sf, relPath, node, issues);
  checkArrowOneline(sf, relPath, node, issues);
  checkTernaryNesting(sf, relPath, node, issues);
  checkIfStatementHygiene(sf, relPath, node, issues);
}

function checkNewExpressionSink(sf: ts.SourceFile, relPath: string, node: ts.NewExpression, issues: GateIssue[]): void {
  if (!ts.isIdentifier(node.expression)) return;
  if (node.expression.text === "Function") addNodeIssue(sf, relPath, node, "security-sink", "new Function forbidden", issues);
  if (node.expression.text !== "RegExp") return;
  const arg = node.arguments?.[0];
  if (arg === undefined || (!ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg))) {
    addNodeIssue(sf, relPath, node, "security-static-regex", "dynamic RegExp forbidden", issues);
  }
}

function checkSecuritySinks(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "eval") {
    addNodeIssue(sf, relPath, node, "security-sink", "eval forbidden", issues);
    return;
  }
  if (ts.isNewExpression(node)) {
    checkNewExpressionSink(sf, relPath, node, issues);
    return;
  }
  if (
    ts.isPropertyAssignment(node) &&
    ts.isIdentifier(node.name) &&
    node.name.text === "shell" &&
    node.initializer.kind === ts.SyntaxKind.TrueKeyword
  ) {
    addNodeIssue(sf, relPath, node, "security-sink", "shell: true forbidden", issues);
  }
}

function checkProtoAndCatch(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (ts.isCatchClause(node) && node.block.statements.length === 0)
    addNodeIssue(sf, relPath, node, "observability", "empty catch block forbidden", issues);
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteral(node.argumentExpression) &&
    FORBIDDEN_PROTO_KEYS.has(node.argumentExpression.text)
  ) {
    addNodeIssue(sf, relPath, node, "security-proto", `forbidden proto key '${node.argumentExpression.text}'`, issues);
  }
  if (
    ts.isPropertyAssignment(node) &&
    (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
    FORBIDDEN_PROTO_KEYS.has(node.name.text)
  ) {
    addNodeIssue(sf, relPath, node, "security-proto", `forbidden proto key '${node.name.text}'`, issues);
  }
}

function isTrivialExpression(e: ts.Expression): boolean {
  if (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined")) return true;
  if (ts.isObjectLiteralExpression(e) && e.properties.length === 0) return true;
  return ts.isArrayLiteralExpression(e) && e.elements.length === 0;
}

function isTrivialStubReturn(body: ts.ConciseBody): boolean {
  if (!ts.isBlock(body)) return body.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(body) && body.text === "undefined");
  if (body.statements.length === 0) return true;
  if (body.statements.length !== 1) return false;
  const only = body.statements[0];
  if (only === undefined || !ts.isReturnStatement(only) || only.expression === undefined) return false;
  return isTrivialExpression(only.expression);
}

function checkConsoleChannel(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression) || TRANSPORT_CONSOLE_ALLOW.has(relPath)) return;
  const isStdout = (node.expression.text === "process" || node.expression.text === "Bun") && node.name.text === "stdout";
  if (node.expression.text === "console" || isStdout)
    addNodeIssue(sf, relPath, node, "observability-channel", "console/stdout restricted to transport adapters", issues);
}

function checkThrowObservability(sf: ts.SourceFile, relPath: string, node: ts.Node, inScaffold: boolean, issues: GateIssue[]): void {
  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression)) return;
  const errName = node.expression.text;
  if (errName === "Error" && ts.isThrowStatement(node.parent))
    addNodeIssue(sf, relPath, node, "observability-error", "throw typed domain error instead of raw Error", issues);
  if (errName === "UnimplementedError" && !(inScaffold && (relPath.endsWith(".core.ts") || relPath.endsWith(".adapter.ts")))) {
    const msg = inScaffold ? "UnimplementedError only allowed in *.core.ts/*.adapter.ts" : "UnimplementedError forbidden outside scaffold";
    addNodeIssue(sf, relPath, node, "no-stubs", msg, issues);
  }
}

function checkSsotEnums(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  const isLiteral = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
  let code: string | null = null;
  if (isLiteral) code = node.text;
  else if ((ts.isPropertyAssignment(node) || ts.isEnumMember(node)) && ts.isIdentifier(node.name)) code = node.name.text;
  if (SSOT_DIRS.some((dir) => relPath.startsWith(dir)) || code === null || !SSOT_DIAGNOSTIC_CODES.has(code)) return;
  addNodeIssue(sf, relPath, node, "ssot-magic", `diagnostic code '${code}' belongs solely in @capcli/contracts src`, issues);
}

function checkStubMarkers(sf: ts.SourceFile, relPath: string, node: ts.Node, inScaffold: boolean, issues: GateIssue[]): void {
  const isLiteral = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
  if (!inScaffold && isLiteral && STUB_PATTERN.test(node.text)) {
    addNodeIssue(sf, relPath, node, "no-stubs", "stub marker literal forbidden", issues);
  }
  checkSsotEnums(sf, relPath, node, issues);
}

function checkSrcObservabilityAndStubs(sf: ts.SourceFile, relPath: string, node: ts.Node, inScaffold: boolean, issues: GateIssue[]): void {
  checkConsoleChannel(sf, relPath, node, issues);
  checkThrowObservability(sf, relPath, node, inScaffold, issues);
  checkStubMarkers(sf, relPath, node, inScaffold, issues);
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined && isTrivialStubReturn(node.body)) {
    addNodeIssue(
      sf,
      relPath,
      node,
      "no-silent-stubs",
      "silent stub/empty function forbidden; implement or throw UnimplementedError in scaffold",
      issues,
    );
  }
}

export function checkQualityInSourceFile(sf: ts.SourceFile, relPath: string, scaffoldDirs: ReadonlySet<string>, issues: GateIssue[]): void {
  const lineLimit = isTestPath(relPath) ? 400 : 250;
  const lines = sf.text.split("\n").length;
  if (lines > lineLimit)
    issues.push({ file: relPath, line: lineLimit + 1, col: 1, rule: "srp-file-size", message: `file ${lines} lines exceeds ${lineLimit}` });
  const inSrc = isProductSrc(relPath);
  const inScaffold = [...scaffoldDirs].some((dir) => relPath.startsWith(`${dir}/`));
  const visit = (node: ts.Node): void => {
    if (isFuncLike(node) && node.body !== undefined) {
      const { statements, branches } = countFnMetrics(node.body);
      if (statements > 35) addNodeIssue(sf, relPath, node, "srp-fn-size", `function has ${statements} statements (max 35)`, issues);
      if (branches > 12) addNodeIssue(sf, relPath, node, "srp-complexity", `function has ${branches} branches (max 12)`, issues);
    }
    checkControlHygiene(sf, relPath, node, issues);
    checkSecuritySinks(sf, relPath, node, issues);
    checkProtoAndCatch(sf, relPath, node, issues);
    if (inSrc) checkSrcObservabilityAndStubs(sf, relPath, node, inScaffold, issues);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
