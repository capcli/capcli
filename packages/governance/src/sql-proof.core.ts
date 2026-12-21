import {
  type RegistryViewColumn,
  type RegistryViewEntry,
  type SchemaMeta,
  type SchemaNode,
  assertEntityId,
  cmpLex,
  hasOwn,
} from "@capcli/protocol";
import type { ColType, Expr, FieldClass, ParseStep, Proj, ProvenSelect, SelectAst, Tok } from "./sql-ast.types";
import { type CheckEnv, checkExprType } from "./sql-check.core";
import { IDENTITY_COLS, RESERVED_PARAMS, ROOT_ONLY_TABLES, SQL_TABLES, VOLATILE_COLS, sqlFail, tokenizeSql } from "./sql-lex.core";
import { parseSelectAst } from "./sql-parse.core";

const unwrap = (e: Expr): Expr => (e.k === "paren" ? unwrap(e.expr) : e);
const conjuncts = (e: Expr): readonly Expr[] => {
  const u = unwrap(e);
  return u.k === "bin" && u.op === "and" ? [...conjuncts(u.left), ...conjuncts(u.right)] : [u];
};

const exprSig = (e: Expr): string => {
  const u = unwrap(e);
  if (u.k === "col") return `c:${u.tbl ?? ""}.${u.name}`;
  if (u.k === "param") return `p:${u.name}`;
  if (u.k === "str") return `s:${JSON.stringify(u.val)}`;
  if (u.k === "num") return `n:${u.val}`;
  if (u.k === "null") return "null";
  if (u.k === "star") return "*";
  if (u.k === "not") return `!(${exprSig(u.expr)})`;
  if (u.k === "neg") return `-(${exprSig(u.expr)})`;
  if (u.k === "bin") return `(${exprSig(u.left)}${u.op}${exprSig(u.right)})`;
  if (u.k === "is_null") return `(${exprSig(u.expr)}is${u.negated ? "n" : ""}null)`;
  if (u.k === "in") return `(${exprSig(u.expr)}${u.negated ? "n" : ""}in[${u.items.map(exprSig).join(",")}])`;
  if (u.k === "cast") return `cast(${exprSig(u.expr)}:${u.toType})`;
  if (u.k === "case")
    return `case(${u.branches.map((b) => `${exprSig(b.when)}->${exprSig(b.then)}`).join("|")}:${u.elseExpr ? exprSig(u.elseExpr) : ""})`;
  return u.k === "call" ? `${u.name}(${u.args.map(exprSig).join(",")})` : exprSig(u.expr);
};

const isParam = (e: Expr, name: string): boolean => {
  const u = unwrap(e);
  return u.k === "param" && u.name === name;
};
const isScopeCol = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  return u.k === "col" && u.name === "scope_key" && (single ? u.tbl === null || u.tbl === alias : u.tbl === alias);
};
const isWildcardEq = (e: Expr): boolean => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "=") return false;
  const l = unwrap(u.left);
  const r = unwrap(u.right);
  return (isParam(l, "scope_key") && r.k === "str" && r.val === "*") || (isParam(r, "scope_key") && l.k === "str" && l.val === "*");
};
const isScopeEq = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "=") return false;
  return (
    (isScopeCol(u.left, alias, single) && isParam(u.right, "scope_key")) ||
    (isScopeCol(u.right, alias, single) && isParam(u.left, "scope_key"))
  );
};
const isScopeGuard = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  if (isScopeEq(u, alias, single)) return true;
  return (
    u.k === "bin" &&
    u.op === "or" &&
    ((isWildcardEq(u.left) && isScopeEq(u.right, alias, single)) || (isWildcardEq(u.right) && isScopeEq(u.left, alias, single)))
  );
};

const pickNullParamSide = (
  l: Expr,
  r: Expr,
): { readonly nullSide: Extract<Expr, { readonly k: "is_null" }>; readonly other: Expr } | null => {
  if (l.k === "is_null" && !l.negated && l.expr.k === "param") return { nullSide: l, other: r };
  if (r.k === "is_null" && !r.negated && r.expr.k === "param") return { nullSide: r, other: l };
  return null;
};

const isOptNullParam = (e: Expr): string | null => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "or") return null;
  const picked = pickNullParamSide(unwrap(u.left), unwrap(u.right));
  if (picked === null || picked.other.k !== "bin" || ["and", "or", "||", "like", "not_like"].includes(picked.other.op)) return null;
  const paramName = picked.nullSide.expr.k === "param" ? picked.nullSide.expr.name : null;
  if (paramName === null) return null;
  const lu = unwrap(picked.other.left);
  const ru = unwrap(picked.other.right);
  return ((lu.k === "param" && lu.name === paramName) || (ru.k === "param" && ru.name === paramName)) && (lu.k === "col" || ru.k === "col")
    ? paramName
    : null;
};

const schemaNodeAt = (root: SchemaNode, path: string): SchemaNode | null => {
  let cur: SchemaNode = root;
  for (const seg of path.replace(/^\$\./, "").split(".")) {
    while (cur.kind === "optional" || cur.kind === "nullable") cur = cur.inner;
    if (cur.kind !== "object") return null;
    const next = cur.properties[seg];
    if (next === undefined) return null;
    cur = next;
  }
  while (cur.kind === "optional" || cur.kind === "nullable") cur = cur.inner;
  return cur;
};

const metaFieldClass = (meta: SchemaMeta): FieldClass | null => {
  if (meta.secret) return "secret";
  if (meta.noise) return "noise";
  if (meta.volatile) return "volatile";
  return meta.indexed || meta.refCell !== undefined ? "identity" : null;
};

const litColType = (v: string | number | boolean): ColType => {
  if (typeof v === "boolean") return "boolean";
  return typeof v === "number" ? "number" : "string";
};

const colTypeOfSchema = (node: SchemaNode): ColType => {
  if (node.kind === "primitive") return node.primitive;
  if (node.kind === "literal") return litColType(node.value);
  if (node.kind === "enum" && node.values[0] !== undefined) return litColType(node.values[0]);
  return "json";
};

const buildSourceEnv = (viewId: string, ast: SelectAst) => {
  const single = ast.sources.length === 1;
  const srcMap = new Map<string | null, Readonly<Record<string, ColType>>>();
  const allCols: Record<string, ColType> = {};
  for (const s of ast.sources) {
    const srcKey = s.alias ?? s.table;
    if (!single && (srcKey === null || srcMap.has(srcKey))) sqlFail(viewId, `duplicate or missing table alias ${srcKey ?? "<subquery>"}`);
    srcMap.set(srcKey, s.cols);
    if (single) srcMap.set(null, s.cols);
    for (const [k, v] of Object.entries(s.cols)) allCols[k] = v;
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

const assertOuterCursor = (
  viewId: string,
  ast: SelectAst,
  projEntries: readonly { readonly proj: Proj; readonly type: ColType }[],
  whereConj: readonly Expr[],
): { readonly keyCol: string; readonly priorityCol?: string | undefined } => {
  const isTwoCol = ast.orderBy.length === 2;
  const prioOrd = isTwoCol ? ast.orderBy[0] : undefined;
  const keyOrd = isTwoCol ? ast.orderBy[1] : ast.orderBy[0];
  if (keyOrd === undefined || keyOrd.dir !== "asc" || unwrap(keyOrd.expr).k !== "col")
    sqlFail(viewId, "outer view requires ORDER BY [priority_col (ASC|DESC), ]<key_col> ASC");
  const prioExpr = prioOrd !== undefined ? unwrap(prioOrd.expr) : undefined;
  if (prioOrd !== undefined && prioExpr?.k !== "col") sqlFail(viewId, "priority ORDER BY term must be column");
  const priorityCol = prioExpr?.k === "col" ? prioExpr.name : undefined;
  if (priorityCol !== undefined && !projEntries.some((e) => e.proj.alias === priorityCol))
    sqlFail(viewId, `ORDER BY priority column ${priorityCol} must be projected`);
  const ordCol = unwrap(keyOrd.expr);
  const keyCol = ordCol.k === "col" ? ordCol.name : "";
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

const inferFieldClass = (alias: string, keyCol: string, jsonNode: SchemaNode | null): FieldClass => {
  if (alias === keyCol) return "key";
  if (jsonNode !== null) return metaFieldClass(jsonNode.meta) ?? "semantic";
  if (IDENTITY_COLS.includes(alias)) return "identity";
  return VOLATILE_COLS.includes(alias) ? "volatile" : "semantic";
};

function proveSelectAt(
  viewId: string,
  toks: readonly Tok[],
  startPos: number,
  isOuter: boolean,
  stateSchemas: Readonly<Record<string, SchemaNode>>,
): ParseStep<ProvenSelect> {
  const parsed = parseSelectAst(viewId, toks, startPos, (pos) => proveSelectAt(viewId, toks, pos, false, stateSchemas));
  const ast = parsed.value;
  const env: CheckEnv = { viewId, ...buildSourceEnv(viewId, ast) };
  const projEntries: { readonly proj: Proj; readonly type: ColType }[] = [];
  const aliasPairs: (readonly [string, ColType])[] = [];
  for (const p of ast.projs) {
    if (aliasPairs.some(([k]) => k === p.alias)) sqlFail(viewId, `duplicate projection alias ${p.alias}`);
    const t = checkExprType(p.expr, env);
    aliasPairs.push([p.alias, t]);
    projEntries.push({ proj: p, type: t });
  }
  const aliasEnv: CheckEnv = { ...env, aliases: Object.fromEntries(aliasPairs) };
  for (const on of ast.onExprs) checkExprType(on, env);
  const whereConj = ast.where === null ? [] : conjuncts(ast.where);
  if (ast.where !== null) checkExprType(ast.where, env);
  for (const s of ast.sources) {
    if (
      !s.subProven &&
      (s.table === null || !ROOT_ONLY_TABLES.includes(s.table)) &&
      !whereConj.some((c) => isScopeGuard(c, s.alias ?? s.table, env.single))
    ) {
      sqlFail(viewId, `missing mandatory tenant scope guard for ${s.alias ?? s.table ?? "table"}`);
    }
  }
  for (const g of ast.groupBy) checkExprType(g, aliasEnv);
  if (ast.having !== null) checkExprType(ast.having, aliasEnv);
  for (const o of ast.orderBy) checkExprType(o.expr, aliasEnv);
  if (ast.limit !== null) checkExprType(ast.limit, env);
  const cellTypeVal = whereConj.reduce<string | undefined>((hit, c) => {
    if (hit !== undefined || c.k !== "bin" || c.op !== "=") return hit;
    const l = unwrap(c.left);
    const r = unwrap(c.right);
    return l.k === "col" && l.name === "cell_type" && r.k === "str" ? r.val : undefined;
  }, undefined);
  const keyCell = cellTypeVal !== undefined && hasOwn(stateSchemas, cellTypeVal) ? cellTypeVal : undefined;
  const cellSchema = keyCell !== undefined ? stateSchemas[keyCell] : undefined;
  const optionalParams = [
    ...new Set(
      whereConj.flatMap((c) => {
        const p = isOptNullParam(c);
        return p !== null && !RESERVED_PARAMS.includes(p) ? [p] : [];
      }),
    ),
  ].sort(cmpLex);
  const outerCursor = isOuter ? assertOuterCursor(viewId, ast, projEntries, whereConj) : { keyCol: projEntries[0]?.proj.alias ?? "" };
  const keyCol = outerCursor.keyCol;
  const cols: RegistryViewColumn[] = projEntries.map(({ proj, type }) => {
    const u = unwrap(proj.expr);
    const inner = u.k === "cast" ? unwrap(u.expr) : u;
    const jsonNode =
      cellSchema !== undefined && inner.k === "call" && inner.name === "json_extract" && inner.args[1]?.k === "str"
        ? schemaNodeAt(cellSchema, inner.args[1].val)
        : null;
    return {
      name: proj.alias,
      type: u.k === "cast" ? type : jsonNode !== null ? colTypeOfSchema(jsonNode) : type,
      field_class: inferFieldClass(proj.alias, keyCol, jsonNode),
    };
  });
  return {
    value: { cols, keyCol, keyCell, priorityCol: outerCursor.priorityCol, optionalParams, distinct: ast.distinct },
    pos: parsed.pos,
  };
}

const parseViewDirectives = (sqlText: string): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const line of sqlText.split("\n")) {
    const m = /^\s*--\s*@(cell|key|priority|optional|fence-cols)\s+([A-Za-z0-9_,]+)\s*$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) out[m[1]] = m[2];
  }
  return out;
};

export function parseAndProveViewSqlDetailedCore(
  viewId: string,
  sqlText: string,
  stateSchemas: Readonly<Record<string, SchemaNode>>,
): { readonly entry: RegistryViewEntry; readonly distinct: boolean } {
  assertEntityId(viewId, "view id");
  const toks = tokenizeSql(viewId, sqlText);
  if (toks.length === 0) sqlFail(viewId, "empty SQL");
  const proven = proveSelectAt(viewId, toks, 0, true, stateSchemas);
  if (proven.pos !== toks.length) sqlFail(viewId, `unexpected trailing token '${toks[proven.pos]?.raw ?? ""}'`);
  const directives = parseViewDirectives(sqlText);
  const colNames = new Set(proven.value.cols.map((c) => c.name));
  const directiveFence = (directives["fence-cols"] ?? "").split(",").filter((c) => colNames.has(c));
  const fenceCols =
    directiveFence.length > 0 ? directiveFence : proven.value.cols.filter((c) => c.field_class === "semantic").map((c) => c.name);
  const keyCol = directives["key"] !== undefined && colNames.has(directives["key"]) ? directives["key"] : proven.value.keyCol;
  const keyCell = directives["cell"] ?? proven.value.keyCell;
  const priorityCol =
    directives["priority"] !== undefined && colNames.has(directives["priority"]) ? directives["priority"] : proven.value.priorityCol;
  const resolvedPriorityCol = priorityCol ?? (proven.value.cols.some((c) => c.name === "priority") ? "priority" : undefined);
  const optionalParams = [
    ...new Set([...proven.value.optionalParams, ...(directives["optional"] ?? "").split(",").filter((c) => c.length > 0)]),
  ].sort(cmpLex);
  return {
    entry: {
      key_col: keyCol,
      ...(keyCell !== undefined ? { key_cell: keyCell } : {}),
      ...(resolvedPriorityCol !== undefined ? { priority_col: resolvedPriorityCol } : {}),
      optional_params: optionalParams,
      fence_cols: fenceCols.length > 0 ? fenceCols : [keyCol],
      columns: proven.value.cols,
    },
    distinct: proven.value.distinct,
  };
}

export const parseAndProveViewSqlCore = (
  viewId: string,
  sqlText: string,
  stateSchemas: Readonly<Record<string, SchemaNode>>,
): RegistryViewEntry => parseAndProveViewSqlDetailedCore(viewId, sqlText, stateSchemas).entry;

export const SQL_PROOF_TABLES: Readonly<Record<string, Readonly<Record<string, ColType>>>> = SQL_TABLES;
