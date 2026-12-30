import ts from "typescript";
import { FORBIDDEN_PROTO_KEYS, type GateIssue, TRANSPORT_CONSOLE_ALLOW, addNodeIssue, isProductSrc } from "./types.core.js";

const STUB_IDENTIFIER_PATTERN = /^(?:TODO|FIXME|XXX|HACK)(?:_|$|[A-Z0-9])|notImplemented/;
const SSOT_DIRS: readonly string[] = ["packages/protocol/src/"];

export interface QualityOpts {
  scaffoldDirs: ReadonlySet<string>;
  ssotCodes: ReadonlySet<string>;
  ssotConstants: ReadonlySet<string>;
}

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

function countBranches(body: ts.Node): number {
  let branches = 1;
  const walk = (node: ts.Node): void => {
    if (isFuncLike(node)) return;
    if (isBranchNode(node)) branches++;
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(body, walk);
  return branches;
}

function checkControlHygiene(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  const nested =
    ts.isConditionalExpression(node) &&
    (ts.isConditionalExpression(node.whenTrue) || ts.isConditionalExpression(node.whenFalse) || ts.isConditionalExpression(node.condition));
  if (nested) addNodeIssue(sf, relPath, node, "no-nested-ternary", "nested ternary forbidden", issues);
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
  return e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined");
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

function checkThrowObservability(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression)) return;
  if (node.expression.text === "Error" && ts.isThrowStatement(node.parent))
    addNodeIssue(sf, relPath, node, "observability-error", "throw typed domain error instead of raw Error", issues);
}

function checkSsotEnums(sf: ts.SourceFile, relPath: string, node: ts.Node, opts: QualityOpts, issues: GateIssue[]): void {
  if (SSOT_DIRS.some((dir) => relPath.startsWith(dir))) return;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && opts.ssotConstants.has(node.name.text)) {
    addNodeIssue(sf, relPath, node, "ssot-magic", `constant '${node.name.text}' belongs solely in @capcli/protocol`, issues);
    return;
  }
  const isLiteral = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
  let code: string | null = null;
  if (isLiteral) code = node.text;
  else if ((ts.isPropertyAssignment(node) || ts.isEnumMember(node)) && ts.isIdentifier(node.name)) code = node.name.text;
  if (code === null || !opts.ssotCodes.has(code)) return;
  addNodeIssue(sf, relPath, node, "ssot-magic", `diagnostic code '${code}' belongs solely in @capcli/protocol src`, issues);
}

function checkStubMarkers(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Node,
  inScaffold: boolean,
  opts: QualityOpts,
  issues: GateIssue[],
): void {
  if (!inScaffold && ts.isIdentifier(node) && STUB_IDENTIFIER_PATTERN.test(node.text)) {
    addNodeIssue(sf, relPath, node, "no-stubs", "stub marker identifier forbidden", issues);
  }
  checkSsotEnums(sf, relPath, node, opts, issues);
}

function checkSrcObservabilityAndStubs(sf: ts.SourceFile, relPath: string, node: ts.Node, opts: QualityOpts, issues: GateIssue[]): void {
  const inScaffold = [...opts.scaffoldDirs].some((dir) => relPath.startsWith(`${dir}/`));
  checkConsoleChannel(sf, relPath, node, issues);
  checkThrowObservability(sf, relPath, node, issues);
  checkStubMarkers(sf, relPath, node, inScaffold, opts, issues);
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined && isTrivialStubReturn(node.body)) {
    addNodeIssue(
      sf,
      relPath,
      node,
      "no-silent-stubs",
      "silent stub/empty function forbidden; implement it or throw a typed UnimplementedError",
      issues,
    );
  }
}

function checkImportOrder(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  const firstNonImport = sf.statements.findIndex((stmt) => !ts.isImportDeclaration(stmt));
  const imports = sf.statements.filter(ts.isImportDeclaration);
  for (const stmt of imports) {
    if (firstNonImport !== -1 && sf.statements.indexOf(stmt) > firstNonImport)
      addNodeIssue(sf, relPath, stmt, "import-order", "imports must appear in contiguous top block", issues);
  }
}

export function checkQualityInSourceFile(sf: ts.SourceFile, relPath: string, opts: QualityOpts, issues: GateIssue[]): void {
  const inSrc = isProductSrc(relPath);
  checkImportOrder(sf, relPath, issues);
  const visit = (node: ts.Node): void => {
    if (isFuncLike(node) && node.body !== undefined) {
      const branches = countBranches(node.body);
      if (branches > 20) addNodeIssue(sf, relPath, node, "srp-complexity", `function has ${branches} branches (max 20)`, issues);
    }
    checkControlHygiene(sf, relPath, node, issues);
    checkSecuritySinks(sf, relPath, node, issues);
    checkProtoAndCatch(sf, relPath, node, issues);
    if (inSrc) checkSrcObservabilityAndStubs(sf, relPath, node, opts, issues);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
