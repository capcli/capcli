import { objectEntries } from "@capcli/protocol";
import type { ColType, Expr, Proj, SelectAst } from "./sql-ast.types.js";
import { sqlFail } from "./sql-lex.core.js";
import { exprSig, isParam, unwrap } from "./sql-proof-expr.core.js";

interface SourceEnv {
  readonly single: boolean;
  readonly srcMap: ReadonlyMap<string | null, Readonly<Record<string, ColType>>>;
  readonly allCols: Readonly<Record<string, ColType>>;
}

export const buildSourceEnv = (viewId: string, ast: SelectAst): SourceEnv => {
  const single = ast.sources.length === 1;
  const srcMap = new Map<string | null, Readonly<Record<string, ColType>>>();
  const allCols: Record<string, ColType> = {};
  for (const s of ast.sources) {
    const srcKey = s.alias ?? s.table;
    if (!single && (srcKey === null || srcMap.has(srcKey))) sqlFail(viewId, `duplicate or missing table alias ${srcKey ?? "<subquery>"}`);
    srcMap.set(srcKey, s.cols);
    if (single) srcMap.set(null, s.cols);
    for (const [k, v] of objectEntries(s.cols)) allCols[k] = v;
  }
  return { single, srcMap, allCols };
};

const hasCursorGtKey = (e: Expr, keyCol: string, keyExprSig: string): boolean => {
  const u = unwrap(e);
  if (u.k === "bin" && u.op === ">") {
    const lhs = unwrap(u.left);
    return isParam(u.right, "cursor") && ((lhs.k === "col" && lhs.name === keyCol) || exprSig(lhs) === keyExprSig);
  }
  if (u.k === "bin" && (u.op === "and" || u.op === "or"))
    return hasCursorGtKey(u.left, keyCol, keyExprSig) || hasCursorGtKey(u.right, keyCol, keyExprSig);
  return false;
};

const hasCursorNullCheck = (e: Expr): boolean => {
  const u = unwrap(e);
  if (u.k === "is_null" && !u.negated && isParam(u.expr, "cursor")) return true;
  return u.k === "bin" && u.op === "or" && (hasCursorNullCheck(u.left) || hasCursorNullCheck(u.right));
};

interface OrderTerms {
  readonly keyCol: string;
  readonly priorityCol: string | undefined;
}

const parseOrderTerms = (viewId: string, ast: SelectAst): OrderTerms => {
  const isTwoCol = ast.orderBy.length === 2;
  const prioOrd = isTwoCol ? ast.orderBy[0] : undefined;
  const keyOrd = isTwoCol ? ast.orderBy[1] : ast.orderBy[0];
  if (keyOrd === undefined || keyOrd.dir !== "asc" || unwrap(keyOrd.expr).k !== "col")
    sqlFail(viewId, "outer view requires ORDER BY [priority_col (ASC|DESC), ]<key_col> ASC");
  const prioExpr = prioOrd !== undefined ? unwrap(prioOrd.expr) : undefined;
  if (prioOrd !== undefined && prioExpr?.k !== "col") sqlFail(viewId, "priority ORDER BY term must be column");
  const priorityCol = prioExpr?.k === "col" ? prioExpr.name : undefined;
  const ordCol = unwrap(keyOrd.expr);
  return { keyCol: ordCol.k === "col" ? ordCol.name : "", priorityCol };
};

export const assertOuterCursor = (
  viewId: string,
  ast: SelectAst,
  projEntries: readonly { readonly proj: Proj; readonly type: ColType }[],
  whereConj: readonly Expr[],
): { readonly keyCol: string; readonly priorityCol?: string | undefined } => {
  const { keyCol, priorityCol } = parseOrderTerms(viewId, ast);
  if (priorityCol !== undefined && !projEntries.some((e) => e.proj.alias === priorityCol))
    sqlFail(viewId, `ORDER BY priority column ${priorityCol} must be projected`);
  const keyProj = projEntries.find((e) => e.proj.alias === keyCol);
  if (keyProj === undefined) sqlFail(viewId, `ORDER BY key column ${keyCol} must be projected`);
  if (ast.limit === null || !isParam(ast.limit, "limit")) sqlFail(viewId, "outer view requires LIMIT :limit");
  const keyExprSig = exprSig(keyProj.proj.expr);
  const hasCursor = whereConj.some((c) => {
    const u = unwrap(c);
    return u.k === "bin" && u.op === "or" && hasCursorNullCheck(c) && hasCursorGtKey(c, keyCol, keyExprSig);
  });
  if (!hasCursor) sqlFail(viewId, `outer view requires (:cursor IS NULL OR ${keyCol} > :cursor)`);
  return { keyCol, ...(priorityCol !== undefined ? { priorityCol } : {}) };
};
