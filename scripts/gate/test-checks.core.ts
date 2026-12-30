import ts from "typescript";
import { walkDescendants } from "./ast-shared.core.js";
import { type GateIssue, MOCK_TEST_IMPORTS, SKIP_TEST_PROPS, WEAK_MATCHERS, addNodeIssue, isTestPath } from "./types.core.js";

const TEST_RUNNERS: ReadonlySet<string> = new Set(["test", "it"]);
const TEST_MODIFIABLE: ReadonlySet<string> = new Set(["test", "it", "describe"]);
const EQUIVALENCE_MATCHERS: ReadonlySet<string> = new Set(["toBe", "toEqual", "toStrictEqual"]);

function isLiteralExpr(node: ts.Expression): boolean {
  if (ts.isStringLiteral(node) || ts.isNumericLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return true;
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword)
    return true;
  return ts.isIdentifier(node) && node.text === "undefined";
}

function isExpectCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "expect";
}

function hasAssertionsCountCall(body: ts.Node): boolean {
  let found = false;
  walkDescendants(body, (n) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression)) {
      if (n.expression.expression.text === "expect" && n.expression.name.text === "assertions") found = true;
    }
  });
  return found;
}

function hasRealAssert(body: ts.Node): boolean {
  let count = 0;
  walkDescendants(body, (n) => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      (n.expression.text === "expect" || n.expression.text.startsWith("assert"))
    )
      count++;
  });
  return count > 0;
}

function isInsideCatch(node: ts.Node, stopAt: ts.Node): boolean {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined && curr !== stopAt) {
    if (ts.isCatchClause(curr)) return true;
    curr = curr.parent;
  }
  return false;
}

function matcherName(outer: ts.PropertyAccessExpression | ts.ElementAccessExpression): string {
  if (ts.isPropertyAccessExpression(outer)) return outer.name.text;
  return ts.isStringLiteral(outer.argumentExpression) ? outer.argumentExpression.text : "";
}

function normalizeExpr(sf: ts.SourceFile, expr: ts.Expression): string {
  let curr: ts.Expression = expr;
  while (ts.isParenthesizedExpression(curr)) curr = curr.expression;
  if (ts.isAsExpression(curr)) return normalizeExpr(sf, curr.expression);
  return curr.getText(sf).replace(/\s+/g, "");
}

function checkTautology(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Node,
  subject: ts.Expression | undefined,
  rhs: ts.Expression | undefined,
  matcher: string,
  issues: GateIssue[],
): void {
  if (subject === undefined || rhs === undefined || !EQUIVALENCE_MATCHERS.has(matcher)) return;
  const left = normalizeExpr(sf, subject);
  const right = normalizeExpr(sf, rhs);
  const identityOp = ["+0", "-0", "*1", "/1"].some((suffix) => right === `${left}${suffix}`);
  if (left === right || identityOp || (isLiteralExpr(subject) && isLiteralExpr(rhs)))
    addNodeIssue(sf, relPath, node, "no-fake-tests", "tautological identical-side assertion forbidden", issues);
}

function checkExpectStatement(
  sf: ts.SourceFile,
  relPath: string,
  expectNode: ts.CallExpression,
  outerTest: ts.Node,
  hasAssertCount: boolean,
  issues: GateIssue[],
): void {
  const subject = expectNode.arguments[0];
  if (subject !== undefined && isLiteralExpr(subject))
    addNodeIssue(sf, relPath, expectNode, "no-fake-tests", "expect() subject cannot be a literal constant", issues);
  if (isInsideCatch(expectNode, outerTest) && !hasAssertCount)
    addNodeIssue(sf, relPath, expectNode, "no-shallow-tests", "expect() in catch requires expect.assertions(N) or use .toThrow()", issues);
  const outer = expectNode.parent;
  if ((!ts.isPropertyAccessExpression(outer) && !ts.isElementAccessExpression(outer)) || !ts.isCallExpression(outer.parent)) return;
  const matcher = matcherName(outer);
  if (WEAK_MATCHERS.has(matcher))
    addNodeIssue(sf, relPath, outer, "no-shallow-tests", `weak matcher .${matcher}() forbidden; assert concrete value`, issues);
  checkTautology(sf, relPath, outer.parent, subject, outer.parent.arguments[0], matcher, issues);
}

function checkBunTestImport(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== "bun:test") return;
  const named = node.importClause?.namedBindings;
  if (named === undefined || !ts.isNamedImports(named)) return;
  for (const spec of named.elements) {
    const imported = (spec.propertyName ?? spec.name).text;
    if (MOCK_TEST_IMPORTS.has(imported))
      addNodeIssue(sf, relPath, spec, "no-mock-slop", `'${imported}' import forbidden; use real adapters`, issues);
  }
}

function memberName(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | null {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : null;
}

function checkMockAndSkipProps(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if ((!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) || !ts.isIdentifier(node.expression)) return;
  const name = memberName(node);
  if (name === null) return;
  if (node.expression.text === "mock" && name === "module")
    addNodeIssue(sf, relPath, node, "no-mock-slop", "mock.module forbidden", issues);
  if (TEST_MODIFIABLE.has(node.expression.text) && SKIP_TEST_PROPS.has(name)) {
    addNodeIssue(sf, relPath, node, "no-skipped-tests", `${node.expression.text}.${name} forbidden`, issues);
  }
}

function checkTestImportsAndSkips(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  checkBunTestImport(sf, relPath, node, issues);
  checkMockAndSkipProps(sf, relPath, node, issues);
}

function inspectTestCallback(sf: ts.SourceFile, relPath: string, fn: ts.FunctionLikeDeclaration, issues: GateIssue[]): void {
  if (fn.body === undefined) return;
  if (!hasRealAssert(fn.body)) addNodeIssue(sf, relPath, fn, "no-empty-tests", "test block must invoke expect() or assert*()", issues);
  const hasAssertCount = hasAssertionsCountCall(fn.body);
  const walk = (node: ts.Node): void => {
    if (isExpectCall(node)) checkExpectStatement(sf, relPath, node, fn, hasAssertCount, issues);
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(fn.body, walk);
}

export function checkTestsInSourceFile(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  if (!isTestPath(relPath)) return;
  const visit = (node: ts.Node): void => {
    checkTestImportsAndSkips(sf, relPath, node, issues);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && TEST_RUNNERS.has(node.expression.text)) {
      const cb = node.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
      if (cb !== undefined) inspectTestCallback(sf, relPath, cb, issues);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
