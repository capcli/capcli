import ts from "typescript";
import { resolvePackageContext } from "./resolve.wire.js";
import { type GateIssue, addNodeIssue, isProductSrc, isPureCoreTarget } from "./types.core.js";

function newExpressionCalleeName(d: ts.VariableDeclaration): string | null {
  if (d.initializer === undefined || !ts.isNewExpression(d.initializer) || !ts.isIdentifier(d.initializer.expression)) return null;
  return d.initializer.expression.text;
}

function checkModuleStateDecl(sf: ts.SourceFile, relPath: string, node: ts.VariableStatement, issues: GateIssue[]): void {
  const isMutDecl = (node.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== ts.NodeFlags.Const;
  if (isMutDecl) addNodeIssue(sf, relPath, node, "pure-no-module-state", "module-scope let/var forbidden in pure core", issues);
  for (const d of node.declarationList.declarations) {
    const calleeName = newExpressionCalleeName(d);
    if (calleeName !== null && ["Map", "Set", "WeakMap", "WeakSet"].includes(calleeName)) {
      addNodeIssue(sf, relPath, d, "pure-no-module-state", `module-scope new ${calleeName} forbidden in pure core`, issues);
    }
  }
}

export interface PureState {
  rootDir: string;
  checker: ts.TypeChecker;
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

function checkPureNode(ctx: PureVisitCtx, node: ts.Node): void {
  if (!ctx.isNoStateSrc) return;
  if (ts.isVariableStatement(node) && ts.isSourceFile(node.parent)) checkModuleStateDecl(ctx.sf, ctx.relPath, node, ctx.issues);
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
