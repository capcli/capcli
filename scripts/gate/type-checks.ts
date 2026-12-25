import ts from "typescript";
import { checkTypeNode, containsExplicitAny } from "./type-core.js";
import { type GateIssue, addNodeIssue, isProductSrc } from "./types.js";

export type TypeSafetyCache = Map<ts.Type, "any" | "clean">;

interface TypeCheckCtx {
  sf: ts.SourceFile;
  relPath: string;
  checker: ts.TypeChecker;
  typeCache: TypeSafetyCache;
  issues: GateIssue[];
}

function hasImplicitAny(type: ts.Type, checker: ts.TypeChecker, cache: TypeSafetyCache): boolean {
  const cached = cache.get(type);
  if (cached !== undefined) return cached === "any";
  cache.set(type, "clean");
  if ((type.flags & ts.TypeFlags.Any) !== 0 && checker.typeToString(type) !== "error") {
    cache.set(type, "any");
    return true;
  }
  const nested = type.isUnionOrIntersection()
    ? type.types
    : [type.getNumberIndexType(), type.getStringIndexType()].filter((t): t is ts.Type => t !== undefined);
  if (nested.some((t) => hasImplicitAny(t, checker, cache))) {
    cache.set(type, "any");
    return true;
  }
  return false;
}

function reportSemanticAny(ctx: TypeCheckCtx, node: ts.Node, context: string): void {
  if (!isProductSrc(ctx.relPath) || ts.isTypeNode(node)) return;
  if (hasImplicitAny(ctx.checker.getTypeAtLocation(node), ctx.checker, ctx.typeCache)) {
    addNodeIssue(ctx.sf, ctx.relPath, node, "no-any", `implicit 'any' type in ${context}`, ctx.issues);
  }
}

function reportTypeAt(ctx: TypeCheckCtx, node: ts.Node, context: string): void {
  checkTypeNode(ctx.sf, ctx.relPath, node, context, ctx.issues);
  reportSemanticAny(ctx, node, context);
}

function checkCallTypes(ctx: TypeCheckCtx, node: ts.CallExpression | ts.NewExpression): void {
  reportSemanticAny(ctx, node, "call result");
  // Dynamic import(): the checker types the `import` keyword expression
  // itself as `any`, while the call result `Promise<typeof module>` is
  // fully typed and checked above (an unresolved specifier is a TS2307
  // diagnostic). Checking the keyword is a false positive, not an any leak.
  if (node.expression.kind !== ts.SyntaxKind.ImportKeyword) reportTypeAt(ctx, node.expression, "call target");
  for (const arg of node.arguments ?? []) reportTypeAt(ctx, arg, "call argument");
  for (const typeArg of node.typeArguments ?? []) reportTypeAt(ctx, typeArg, "type argument");
}

function isThenable(type: ts.Type): boolean {
  return type.isUnion() ? type.types.some(isThenable) : type.getProperty("then") !== undefined;
}

function checkBindingPatternElements(ctx: TypeCheckCtx, name: ts.ObjectBindingPattern | ts.ArrayBindingPattern, context: string): void {
  for (const el of name.elements) {
    if (ts.isOmittedExpression(el)) continue;
    reportTypeAt(ctx, el, context);
    if (ts.isObjectBindingPattern(el.name) || ts.isArrayBindingPattern(el.name)) checkBindingPatternElements(ctx, el.name, context);
  }
}

function checkNamedDeclaration(ctx: TypeCheckCtx, node: ts.Node, name: ts.BindingName, context: string): void {
  if (ts.isIdentifier(name)) {
    reportTypeAt(ctx, node, context);
    return;
  }
  checkBindingPatternElements(ctx, name, context);
}

function isAsConst(node: ts.AsExpression): boolean {
  return ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) && node.type.typeName.text === "const";
}

function checkTypeAssertions(ctx: TypeCheckCtx, node: ts.Node): boolean {
  if (ts.isAsExpression(node)) {
    if (!isAsConst(node))
      addNodeIssue(
        ctx.sf,
        ctx.relPath,
        node,
        "no-type-assertions",
        "type casting forbidden; narrow with type guards or satisfies",
        ctx.issues,
      );
    return true;
  }
  if (ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) {
    addNodeIssue(
      ctx.sf,
      ctx.relPath,
      node,
      "no-type-assertions",
      "type casting and non-null assertions forbidden; narrow with type guards or satisfies",
      ctx.issues,
    );
    return true;
  }
  if (ts.isSatisfiesExpression(node)) {
    reportTypeAt(ctx, node, "satisfies target");
    reportTypeAt(ctx, node.expression, "satisfies source");
    return true;
  }
  return false;
}

function checkOtherDeclAndExprTypes(ctx: TypeCheckCtx, node: ts.Node): void {
  if (checkTypeAssertions(ctx, node)) return;
  if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node) || ts.isIndexSignatureDeclaration(node)) {
    reportTypeAt(ctx, node, "property/index signature");
    return;
  }
  if (ts.isTypeAliasDeclaration(node)) {
    reportTypeAt(ctx, node, "type alias");
    return;
  }
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    reportTypeAt(ctx, node.expression, "property/element receiver");
  }
}

function checkDeclAndExprTypes(ctx: TypeCheckCtx, node: ts.Node): void {
  if (ts.isVariableDeclaration(node) && !ts.isCatchClause(node.parent)) {
    checkNamedDeclaration(ctx, node, node.name, "variable declaration");
    return;
  }
  if (ts.isParameter(node)) {
    checkNamedDeclaration(ctx, node, node.name, "parameter");
    return;
  }
  checkOtherDeclAndExprTypes(ctx, node);
}

function checkFunctionLikeType(ctx: TypeCheckCtx, node: ts.SignatureDeclaration): void {
  const retNode = node.type;
  if (retNode === undefined) return;
  if (containsExplicitAny(retNode)) addNodeIssue(ctx.sf, ctx.relPath, node, "no-any", "forbidden 'any' return type", ctx.issues);
}

function checkFloatingPromise(ctx: TypeCheckCtx, node: ts.Node): void {
  if (!ts.isExpressionStatement(node) || ts.isVoidExpression(node.expression)) return;
  if (!isThenable(ctx.checker.getTypeAtLocation(node.expression))) return;
  addNodeIssue(
    ctx.sf,
    ctx.relPath,
    node.expression,
    "no-floating-promises",
    "floating Promise must be awaited, returned, or void-prefixed",
    ctx.issues,
  );
}

export function checkTypesAndPromises(
  sf: ts.SourceFile,
  relPath: string,
  checker: ts.TypeChecker,
  typeCache: TypeSafetyCache,
  issues: GateIssue[],
): void {
  const ctx: TypeCheckCtx = { sf, relPath, checker, typeCache, issues };
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      addNodeIssue(sf, relPath, node, "no-any", "explicit 'any' is forbidden (including as any)", issues);
      return;
    }
    checkFloatingPromise(ctx, node);
    if (ts.isFunctionLike(node)) safeCheck(ctx, node, checkFunctionLikeType);
    else if (ts.isCallExpression(node) || ts.isNewExpression(node)) safeCheck(ctx, node, checkCallTypes);
    else safeCheck(ctx, node, checkDeclAndExprTypes);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function safeCheck<T extends ts.Node>(ctx: TypeCheckCtx, node: T, check: (ctx: TypeCheckCtx, node: T) => void): void {
  try {
    check(ctx, node);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}
