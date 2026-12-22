import ts from "typescript";
import { resolvePackageContext } from "./resolve.js";
import { type GateIssue, MUTATING_METHODS, addNodeIssue, isProductSrc, isPureCoreTarget } from "./types.js";

function getRootIdent(expr: ts.Expression): ts.Identifier | null {
  let curr: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(curr) || ts.isElementAccessExpression(curr)) curr = curr.expression;
  return ts.isIdentifier(curr) ? curr : null;
}

function enclosingFunction(node: ts.Node): ts.Node | null {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined) {
    if (ts.isFunctionLike(curr)) return curr;
    curr = curr.parent;
  }
  return null;
}

function isLocalMutableBinding(ident: ts.Identifier, fnScope: ts.Node | null, checker: ts.TypeChecker): boolean {
  if (fnScope === null) return false;
  const decls = checker.getSymbolAtLocation(ident)?.getDeclarations();
  if (decls === undefined || decls.length === 0) return false;
  return decls.every((d) => ts.isVariableDeclaration(d) && enclosingFunction(d) === fnScope);
}

function assignableRootOf(expr: ts.Expression): ts.Identifier | null {
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) return getRootIdent(expr);
  if (ts.isIdentifier(expr)) return expr;
  return null;
}

function checkAssignmentMutation(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Node,
  fnScope: ts.Node | null,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  if (!ts.isBinaryExpression(node)) return;
  const isAssignment = node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  if (!isAssignment) return;
  const root = assignableRootOf(node.left);
  if (root !== null && !isLocalMutableBinding(root, fnScope, checker))
    addNodeIssue(sf, relPath, node, "pure-immutability", `non-local mutation of '${root.text}' forbidden`, issues);
}

function checkMutatingCall(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Node,
  fnScope: ts.Node | null,
  checker: ts.TypeChecker,
  issues: GateIssue[],
): void {
  if (!ts.isCallExpression(node)) return;
  if (!ts.isPropertyAccessExpression(node.expression)) return;
  if (!MUTATING_METHODS.has(node.expression.name.text)) return;
  const root = getRootIdent(node.expression.expression);
  if (root !== null && !isLocalMutableBinding(root, fnScope, checker)) {
    addNodeIssue(
      sf,
      relPath,
      node,
      "pure-immutability",
      `mutating call '.${node.expression.name.text}' on non-local '${root.text}' forbidden`,
      issues,
    );
  }
}

function checkPureMutation(sf: ts.SourceFile, relPath: string, node: ts.Node, checker: ts.TypeChecker, issues: GateIssue[]): void {
  const fnScope = enclosingFunction(node);
  checkAssignmentMutation(sf, relPath, node, fnScope, checker, issues);
  checkMutatingCall(sf, relPath, node, fnScope, checker, issues);
}

function checkModuleStateDecl(sf: ts.SourceFile, relPath: string, node: ts.VariableStatement, issues: GateIssue[]): void {
  const isMutDecl = (node.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== ts.NodeFlags.Const;
  if (isMutDecl) addNodeIssue(sf, relPath, node, "pure-no-module-state", "module-scope let/var forbidden in pure core", issues);
  for (const d of node.declarationList.declarations) {
    if (
      d.initializer !== undefined &&
      ts.isNewExpression(d.initializer) &&
      ts.isIdentifier(d.initializer.expression) &&
      (d.initializer.expression.text === "Map" || d.initializer.expression.text === "Set")
    ) {
      addNodeIssue(
        sf,
        relPath,
        d,
        "pure-no-module-state",
        `module-scope new ${d.initializer.expression.text} forbidden in pure core`,
        issues,
      );
    }
  }
}

function elseIfDepth(stmt: ts.IfStatement): number {
  let depth = 1;
  let curr: ts.Statement | undefined = stmt.elseStatement;
  while (curr !== undefined && ts.isIfStatement(curr)) {
    depth++;
    curr = curr.elseStatement;
  }
  return depth;
}

function recordSwitchUnion(
  node: ts.SwitchStatement,
  relPath: string,
  checker: ts.TypeChecker,
  unionSwitches: Map<string, Set<string>>,
): void {
  const caseCount = node.caseBlock.clauses.filter((c) => ts.isCaseClause(c)).length;
  if (caseCount < 3) return;
  const exprType = checker.getTypeAtLocation(node.expression);
  if (!exprType.isUnion()) return;
  const sig = checker.typeToString(exprType);
  const files = unionSwitches.get(sig) ?? new Set<string>();
  files.add(relPath);
  unionSwitches.set(sig, files);
}

export function checkPureAndPolymorphism(
  sf: ts.SourceFile,
  rootDir: string,
  relPath: string,
  checker: ts.TypeChecker,
  unionSwitches: Map<string, Set<string>>,
  issues: GateIssue[],
): void {
  const pkg = resolvePackageContext(rootDir, sf.fileName);
  const inSrc = isProductSrc(relPath);
  const isPureSrc = isPureCoreTarget(pkg, relPath);
  const isNoStateSrc = isPureSrc || (inSrc && relPath.endsWith(".wire.ts"));
  if (!isNoStateSrc && !inSrc) return;
  const visit = (node: ts.Node): void => {
    if (isPureSrc) checkPureMutation(sf, relPath, node, checker, issues);
    if (isNoStateSrc) {
      if (ts.isVariableStatement(node) && ts.isSourceFile(node.parent)) checkModuleStateDecl(sf, relPath, node, issues);
    }
    if (inSrc && ts.isSwitchStatement(node)) recordSwitchUnion(node, relPath, checker, unionSwitches);
    if (
      inSrc &&
      ts.isIfStatement(node) &&
      !(ts.isIfStatement(node.parent) && node.parent.elseStatement === node) &&
      elseIfDepth(node) >= 4
    ) {
      addNodeIssue(sf, relPath, node, "prefer-polymorphism", "4+ branch if/else-if chain; use dispatch map or exhaustive switch", issues);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

export function reportMultiFileUnionSwitches(unionSwitches: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[]): void {
  for (const [sig, files] of unionSwitches) {
    if (files.size < 2) continue;
    const first = [...files][0];
    if (first !== undefined)
      issues.push({
        file: first,
        line: 1,
        col: 1,
        rule: "prefer-polymorphism",
        message: `union (${sig}) switched across ${files.size} files; use dispatch table`,
      });
  }
}
