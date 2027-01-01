import ts from "typescript";
import { findAncestor } from "./ast-shared.core.js";
import { resolvePackageContext } from "./resolve.wire.js";
import { type GateIssue, MUTATING_METHODS, addNodeIssue, isProductSrc, isPureCoreTarget } from "./types.core.js";

function getRootIdent(expr: ts.Expression): ts.Identifier | null {
  let curr: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(curr) || ts.isElementAccessExpression(curr)) curr = curr.expression;
  return ts.isIdentifier(curr) ? curr : null;
}

function enclosingFunction(node: ts.Node): ts.Node | null {
  return findAncestor(node, (ancestor) => ts.isFunctionLike(ancestor));
}

function declsAllInFn(
  ident: ts.Identifier,
  fnScope: ts.Node | null,
  checker: ts.TypeChecker,
  isDecl: (d: ts.Declaration) => boolean,
): boolean {
  if (fnScope === null) return false;
  const decls = checker.getSymbolAtLocation(ident)?.getDeclarations();
  if (decls === undefined || decls.length === 0) return false;
  return decls.every((d) => isDecl(d) && enclosingFunction(d) === fnScope);
}

function isLocalMutableBinding(ident: ts.Identifier, fnScope: ts.Node | null, checker: ts.TypeChecker): boolean {
  return declsAllInFn(ident, fnScope, checker, (d) => ts.isVariableDeclaration(d));
}

function assignableRootOf(expr: ts.Expression): ts.Identifier | null {
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) return getRootIdent(expr);
  if (ts.isIdentifier(expr)) return expr;
  return null;
}

interface MutationCtx {
  readonly sf: ts.SourceFile;
  readonly relPath: string;
  readonly fnScope: ts.Node | null;
  readonly checker: ts.TypeChecker;
  readonly issues: GateIssue[];
}

function flagNonLocalMutation(ctx: MutationCtx, node: ts.Node, root: ts.Identifier | null, message: string): void {
  if (root !== null && !isLocalMutableBinding(root, ctx.fnScope, ctx.checker))
    addNodeIssue(ctx.sf, ctx.relPath, node, "pure-immutability", message, ctx.issues);
}

const isAssignmentOp = (node: ts.BinaryExpression): boolean =>
  node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;

function checkAssignmentMutation(ctx: MutationCtx, node: ts.Node): void {
  if (!ts.isBinaryExpression(node) || !isAssignmentOp(node)) return;
  const root = assignableRootOf(node.left);
  flagNonLocalMutation(ctx, node, root, `non-local mutation of '${root?.text ?? ""}' forbidden`);
}

function checkMutatingCall(ctx: MutationCtx, node: ts.Node): void {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
  if (!MUTATING_METHODS.has(node.expression.name.text)) return;
  const root = getRootIdent(node.expression.expression);
  flagNonLocalMutation(ctx, node, root, `mutating call '.${node.expression.name.text}' on non-local '${root?.text ?? ""}' forbidden`);
}

function checkUpdateMutation(ctx: MutationCtx, node: ts.Node): void {
  if (ts.isDeleteExpression(node)) {
    const root = assignableRootOf(node.expression);
    flagNonLocalMutation(ctx, node, root, `non-local delete on '${root?.text ?? ""}' forbidden`);
    return;
  }
  if (!ts.isPrefixUnaryExpression(node) && !ts.isPostfixUnaryExpression(node)) return;
  const op = node.operator;
  if (op === ts.SyntaxKind.PlusPlusToken || op === ts.SyntaxKind.MinusMinusToken) {
    const root = assignableRootOf(node.operand);
    flagNonLocalMutation(ctx, node, root, `non-local update of '${root?.text ?? ""}' forbidden`);
  }
}

function checkPureMutation(sf: ts.SourceFile, relPath: string, node: ts.Node, checker: ts.TypeChecker, issues: GateIssue[]): void {
  const ctx: MutationCtx = { sf, relPath, fnScope: enclosingFunction(node), checker, issues };
  checkAssignmentMutation(ctx, node);
  checkMutatingCall(ctx, node);
  checkUpdateMutation(ctx, node);
}

function newExpressionCalleeName(d: ts.VariableDeclaration): string | null {
  if (d.initializer === undefined || !ts.isNewExpression(d.initializer) || !ts.isIdentifier(d.initializer.expression)) return null;
  return d.initializer.expression.text;
}

function isSealedStoreBrandRegistry(relPath: string, isMutDecl: boolean, d: ts.VariableDeclaration): boolean {
  return (
    relPath === "packages/engine/src/store-txn.wire.ts" &&
    !isMutDecl &&
    ts.isIdentifier(d.name) &&
    d.name.text === "internalsByStore" &&
    newExpressionCalleeName(d) === "WeakMap"
  );
}

function checkModuleStateDecl(sf: ts.SourceFile, relPath: string, node: ts.VariableStatement, issues: GateIssue[]): void {
  const isMutDecl = (node.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== ts.NodeFlags.Const;
  if (isMutDecl) addNodeIssue(sf, relPath, node, "pure-no-module-state", "module-scope let/var forbidden in pure core", issues);
  for (const d of node.declarationList.declarations) {
    if (isSealedStoreBrandRegistry(relPath, isMutDecl, d)) continue;
    const calleeName = newExpressionCalleeName(d);
    if (calleeName !== null && ["Map", "Set", "WeakMap", "WeakSet"].includes(calleeName)) {
      addNodeIssue(sf, relPath, d, "pure-no-module-state", `module-scope new ${calleeName} forbidden in pure core`, issues);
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

export interface PureState {
  rootDir: string;
  checker: ts.TypeChecker;
  unionSwitches: Map<string, Set<string>>;
  bagMutations: Map<string, Set<string>>;
}

function unionFingerprint(type: ts.UnionType, checker: ts.TypeChecker): string {
  return type.types
    .map((t) => checker.typeToString(t, undefined, ts.TypeFormatFlags.NoTruncation))
    .toSorted()
    .join("|");
}

function isParameterDecl(ident: ts.Identifier, fnScope: ts.Node, checker: ts.TypeChecker): boolean {
  return declsAllInFn(ident, fnScope, checker, (d) => ts.isParameter(d));
}

function recordBagMutation(node: ts.Node, relPath: string, state: PureState): void {
  if (!ts.isBinaryExpression(node) || !ts.isPropertyAccessExpression(node.left)) return;
  if (!isAssignmentOp(node)) return;
  const root = getRootIdent(node.left);
  const fnScope = enclosingFunction(node);
  if (root === null || fnScope === null || !isParameterDecl(root, fnScope, state.checker)) return;
  const props = state.checker
    .getTypeAtLocation(root)
    .getProperties()
    .map((p) => p.name)
    .toSorted();
  if (props.length < 2) return;
  const key = `${root.text}:{${props.join(",")}}`;
  const files = state.bagMutations.get(key) ?? new Set<string>();
  files.add(relPath);
  state.bagMutations.set(key, files);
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
  const sig = unionFingerprint(exprType, checker);
  const files = unionSwitches.get(sig) ?? new Set<string>();
  files.add(relPath);
  unionSwitches.set(sig, files);
}

interface PureVisitCtx {
  readonly sf: ts.SourceFile;
  readonly relPath: string;
  readonly state: PureState;
  readonly issues: GateIssue[];
  readonly inSrc: boolean;
  readonly isPureSrc: boolean;
  readonly isNoStateSrc: boolean;
}

function checkPureNodeState(ctx: PureVisitCtx, node: ts.Node): void {
  if (ctx.isPureSrc) checkPureMutation(ctx.sf, ctx.relPath, node, ctx.state.checker, ctx.issues);
  if (ctx.inSrc) recordBagMutation(node, ctx.relPath, ctx.state);
  if (!ctx.isNoStateSrc) return;
  if (ts.isVariableStatement(node) && ts.isSourceFile(node.parent)) checkModuleStateDecl(ctx.sf, ctx.relPath, node, ctx.issues);
}

function checkPureNodeShape(ctx: PureVisitCtx, node: ts.Node): void {
  if (!ctx.inSrc) return;
  if (ts.isSwitchStatement(node)) recordSwitchUnion(node, ctx.relPath, ctx.state.checker, ctx.state.unionSwitches);
  if (!ts.isIfStatement(node)) return;
  if (ts.isIfStatement(node.parent) && node.parent.elseStatement === node) return;
  if (elseIfDepth(node) < 4) return;
  addNodeIssue(
    ctx.sf,
    ctx.relPath,
    node,
    "prefer-polymorphism",
    "4+ branch if/else-if chain; use dispatch map or exhaustive switch",
    ctx.issues,
  );
}

function checkPureNode(ctx: PureVisitCtx, node: ts.Node): void {
  checkPureNodeState(ctx, node);
  checkPureNodeShape(ctx, node);
}

export function checkPureAndPolymorphism(sf: ts.SourceFile, relPath: string, state: PureState, issues: GateIssue[]): void {
  const pkg = resolvePackageContext(state.rootDir, sf.fileName);
  const inSrc = isProductSrc(relPath);
  const isPureSrc = isPureCoreTarget(pkg, relPath);
  const isNoStateSrc = isPureSrc || (inSrc && relPath.endsWith(".wire.ts"));
  if (!isNoStateSrc && !inSrc) return;
  const ctx: PureVisitCtx = { sf, relPath, state, issues, inSrc, isPureSrc, isNoStateSrc };
  const visit = (node: ts.Node): void => {
    checkPureNode(ctx, node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function reportCrossFile(
  entries: ReadonlyMap<string, ReadonlySet<string>>,
  issues: GateIssue[],
  rule: string,
  messageOf: (sig: string, fileCount: number) => string,
): void {
  for (const [sig, files] of entries) {
    if (files.size < 2) continue;
    const first = [...files][0];
    if (first !== undefined) issues.push({ file: first, line: 1, col: 1, rule, message: messageOf(sig, files.size) });
  }
}

export function reportMultiFileUnionSwitches(unionSwitches: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[]): void {
  reportCrossFile(
    unionSwitches,
    issues,
    "prefer-polymorphism",
    (sig, n) => `union (${sig}) switched across ${n} files; use dispatch table`,
  );
}

export function reportCrossFileBagMutations(bagMutations: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[]): void {
  reportCrossFile(
    bagMutations,
    issues,
    "no-shared-mutable-bag",
    (sig, n) => `parameter bag (${sig}) mutated across ${n} files; encapsulate in controller`,
  );
}
