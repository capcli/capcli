import {
  DiagCode,
  RESERVED_VIEW_PARAMS,
  type RegistryViewParam,
  type SchemaNode,
  classifySchemaField,
  cmpLex,
  failCore,
  objectEntries,
  schemaColumnType,
  schemaContainsOpaque,
  schemaLookupAtPath,
} from "@capcli/protocol";
import { type CheckEnv, WHOLE_JSON_COLS } from "./sql-parse.core.js";
import type { ColType, Expr, Proj, SelectAst } from "./verify.types.js";

export interface ProjEntry {
  readonly proj: Proj;
  readonly type: ColType;
}

export const failViewCore: (viewId: string, remedy: string) => never = (viewId, remedy) =>
  failCore(DiagCode.E_VERIFY_VIEW, `view ${viewId}: ${remedy}`, "cell");
export const unwrapSqlExpr = (e: Expr): Expr => (e.k === "paren" ? unwrapSqlExpr(e.expr) : e);
export const unwrapCast = (e: Expr): Expr => {
  const u = unwrapSqlExpr(e);
  return u.k === "cast" ? unwrapSqlExpr(u.expr) : u;
};
export const eqOperands = (e: Expr): readonly [Expr, Expr] | null => {
  const u = unwrapSqlExpr(e);
  return u.k === "bin" && u.op === "=" ? [unwrapSqlExpr(u.left), unwrapSqlExpr(u.right)] : null;
};
export const conjuncts = (e: Expr): readonly Expr[] => {
  const u = unwrapSqlExpr(e);
  return u.k === "bin" && u.op === "and" ? [...conjuncts(u.left), ...conjuncts(u.right)] : [u];
};

const exprSig = (e: Expr): string => {
  const u = unwrapSqlExpr(e);
  switch (u.k) {
    case "col":
      return `c:${u.tbl ?? ""}.${u.name}`;
    case "param":
      return `p:${u.name}`;
    case "str":
      return `s:${JSON.stringify(u.val)}`;
    case "num":
      return `n:${u.val}`;
    case "null":
      return "null";
    case "star":
      return "*";
    case "not":
      return `!(${exprSig(u.expr)})`;
    case "neg":
      return `-(${exprSig(u.expr)})`;
    case "bin":
      return `(${exprSig(u.left)}${u.op}${exprSig(u.right)})`;
    case "is_null":
      return `(${exprSig(u.expr)}is${u.negated ? "n" : ""}null)`;
    case "in":
      return `(${exprSig(u.expr)}${u.negated ? "n" : ""}in[${u.items.map(exprSig).join(",")}])`;
    case "cast":
      return `cast(${exprSig(u.expr)}:${u.toType})`;
    case "case":
      return `case(${u.branches.map((b) => `${exprSig(b.when)}->${exprSig(b.thenExpr)}`).join("|")}:${u.elseExpr ? exprSig(u.elseExpr) : ""})`;
    case "call":
      return `${u.name}(${u.args.map(exprSig).join(",")})`;
    case "paren":
      return exprSig(u.expr);
  }
};

const isParam = (e: Expr, name: string): boolean => {
  const u = unwrapSqlExpr(e);
  return u.k === "param" && u.name === name;
};
const isScopeCol = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrapSqlExpr(e);
  return u.k === "col" && u.name === "scope_key" && (single ? u.tbl === null || u.tbl === alias : u.tbl === alias);
};
const eqPairMatches = (e: Expr, pred: (l: Expr, r: Expr) => boolean): boolean => {
  const pair = eqOperands(e);
  return pair !== null && (pred(pair[0], pair[1]) || pred(pair[1], pair[0]));
};
const isWildcardEq = (e: Expr): boolean => eqPairMatches(e, (l, r) => isParam(l, "scope_key") && r.k === "str" && r.val === "*");
const isScopeEq = (e: Expr, alias: string | null, single: boolean): boolean =>
  eqPairMatches(e, (l, r) => isScopeCol(l, alias, single) && isParam(r, "scope_key"));
export const isScopeGuard = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrapSqlExpr(e);
  if (isScopeEq(u, alias, single)) return true;
  return (
    u.k === "bin" &&
    u.op === "or" &&
    ((isWildcardEq(u.left) && isScopeEq(u.right, alias, single)) || (isWildcardEq(u.right) && isScopeEq(u.left, alias, single)))
  );
};

const isParamSide = (e: Expr, paramName: string): boolean => e.k === "param" && e.name === paramName;
const isColSide = (e: Expr): boolean => e.k === "col" || (e.k === "call" && e.name === "json_extract");

const optOtherMatches = (other: Expr, paramName: string): boolean => {
  const u = unwrapSqlExpr(other);
  if (u.k !== "bin") return false;
  if (u.op === "or") return optOtherMatches(u.left, paramName) || optOtherMatches(u.right, paramName);
  if (["and", "||", "like", "not_like"].includes(u.op)) return false;
  const lu = unwrapSqlExpr(u.left);
  const ru = unwrapSqlExpr(u.right);
  return (isParamSide(lu, paramName) || isParamSide(ru, paramName)) && (isColSide(lu) || isColSide(ru));
};

const orLeaves = (e: Expr): readonly Expr[] => {
  const u = unwrapSqlExpr(e);
  return u.k === "bin" && u.op === "or" ? [...orLeaves(u.left), ...orLeaves(u.right)] : [u];
};

const isOptNullParam = (e: Expr): string | null => {
  const u = unwrapSqlExpr(e);
  if (u.k !== "bin" || u.op !== "or") return null;
  const leaves = orLeaves(u);
  const nullLeaf = leaves.find((leaf) => leaf.k === "is_null" && !leaf.negated && unwrapSqlExpr(leaf.expr).k === "param");
  if (nullLeaf === undefined || nullLeaf.k !== "is_null") return null;
  const paramExpr = unwrapSqlExpr(nullLeaf.expr);
  if (paramExpr.k !== "param") return null;
  const others = leaves.filter((leaf) => leaf !== nullLeaf);
  return others.some((leaf) => optOtherMatches(leaf, paramExpr.name)) ? paramExpr.name : null;
};

export const optionalParamsOf = (whereConj: readonly Expr[]): readonly string[] =>
  [
    ...new Set(
      whereConj.flatMap((c) => {
        const p = isOptNullParam(c);
        return p !== null && !RESERVED_VIEW_PARAMS.includes(p) ? [p] : [];
      }),
    ),
  ].sort(cmpLex);

const childExprs = (e: Expr): readonly Expr[] => {
  const u = unwrapSqlExpr(e);
  if (u.k === "bin") return [u.left, u.right];
  if (u.k === "not" || u.k === "neg" || u.k === "is_null" || u.k === "cast") return [u.expr];
  if (u.k === "in") return [u.expr, ...u.items];
  if (u.k === "call") return u.args;
  if (u.k === "case") return [...u.branches.flatMap((b) => [b.when, b.thenExpr]), ...(u.elseExpr !== null ? [u.elseExpr] : [])];
  return [];
};

const exprNodes = (e: Expr): readonly Expr[] => [unwrapSqlExpr(e), ...childExprs(e).flatMap(exprNodes)];

export const astNodes = (ast: SelectAst): readonly Expr[] => astExprs(ast).flatMap(exprNodes);

const astExprs = (ast: SelectAst): readonly Expr[] => [
  ...ast.projs.map((p) => p.expr),
  ...ast.onExprs,
  ...(ast.where !== null ? [ast.where] : []),
  ...ast.groupBy,
  ...(ast.having !== null ? [ast.having] : []),
  ...ast.orderBy.map((o) => o.expr),
  ...(ast.limit !== null ? [ast.limit] : []),
];

const jsonExtractPath = (e: Expr): string | null => {
  const u = unwrapSqlExpr(e);
  if (u.k !== "call" || u.name !== "json_extract") return null;
  const col = u.args[0] === undefined ? null : unwrapSqlExpr(u.args[0]);
  const path = u.args[1];
  if (col === null || col.k !== "col" || col.name !== "json_state" || path?.k !== "str") return null;
  return path.val;
};

export function assertJsonExtractPathsCore(
  viewId: string,
  ast: SelectAst,
  cellId: string | undefined,
  cellSchema: SchemaNode | undefined,
): void {
  for (const node of astNodes(ast)) {
    const path = jsonExtractPath(node);
    if (path === null) continue;
    if (cellSchema === undefined) {
      failViewCore(viewId, `json_extract(json_state, '${path}') requires a known @cell/cell_type state schema`);
    }
    const lookup = schemaLookupAtPath(cellSchema, path);
    if (lookup === null) {
      failViewCore(viewId, `json_extract path '${path}' not in state schema of cell ${cellId ?? "unknown"}`);
    }
    const segments = path.replace(/^\$\./, "").split(".");
    const secretHit = segments.some(
      (_, i) => schemaLookupAtPath(cellSchema, `$.${segments.slice(0, i + 1).join(".")}`)?.meta.secret === true,
    );
    if (secretHit || classifySchemaField({ ...lookup.node, meta: lookup.meta }) === "secret") {
      failCore(
        DiagCode.E_VERIFY_VIEW,
        `view ${viewId}: json_extract path '${path}' touches @secret field; secret fields are banned from SQL`,
        "cell",
      );
    }
    if (schemaContainsOpaque(lookup.node)) {
      failCore(
        DiagCode.E_VERIFY_VIEW,
        `view ${viewId}: json_extract path '${path}' touches s.opaque() field; opaque fields are banned from SQL projection`,
        "cell",
      );
    }
  }
}

const exprHasColumn = (e: Expr): boolean => exprNodes(e).some((node) => node.k === "col" || node.k === "star");

const assertProjAlias = (viewId: string, proj: Proj, keyDirective: string | undefined): void => {
  const inner = unwrapCast(proj.expr);
  const path = jsonExtractPath(inner);
  if (path !== null) {
    const segments = path.replace(/^\$\./, "").split(".");
    const last = segments[segments.length - 1] ?? "";
    if (proj.alias !== last && proj.alias !== segments.join("_")) {
      failCore(
        DiagCode.E_VERIFY_VIEW,
        `view ${viewId}: projection alias ${proj.alias} does not match json_extract path '${path}' (expected ${last} or ${segments.join("_")})`,
        "cell",
      );
    }
    return;
  }
  if (inner.k === "col" && proj.alias !== inner.name) {
    const keyRename = keyDirective !== undefined && proj.alias === keyDirective;
    const epochRename = inner.name === "state_epoch" && proj.alias === "row_epoch";
    if (!keyRename && !epochRename) {
      failCore(
        DiagCode.E_VERIFY_VIEW,
        `view ${viewId}: projection alias ${proj.alias} renames column ${inner.name} without @key declaration`,
        "cell",
      );
    }
  }
};

export function assertProjectionsCore(viewId: string, ast: SelectAst, keyDirective: string | undefined): void {
  for (const proj of ast.projs) {
    if (!exprHasColumn(proj.expr)) {
      failCore(
        DiagCode.E_VERIFY_VIEW,
        `view ${viewId}: projection ${proj.alias} is a constant with no source column; extra literal columns are forbidden`,
        "cell",
      );
    }
    assertProjAlias(viewId, proj, keyDirective);
  }
}

const paramSideType = (e: Expr, allCols: Readonly<Record<string, ColType>>, cellSchema: SchemaNode | undefined): ColType | null => {
  const u = unwrapSqlExpr(e);
  if (u.k === "col") return allCols[u.name] ?? null;
  if (u.k === "cast") return u.toType;
  const path = jsonExtractPath(u);
  if (path !== null && cellSchema !== undefined) {
    const hit = schemaLookupAtPath(cellSchema, path);
    return hit === null ? null : schemaColumnType(hit.node);
  }
  if (u.k === "str") return "string";
  if (u.k === "num") return Number.isInteger(u.val) ? "int" : "number";
  return null;
};

const paramTypeEntries = (
  ast: SelectAst,
  allCols: Readonly<Record<string, ColType>>,
  cellSchema: SchemaNode | undefined,
): readonly (readonly [string, ColType])[] =>
  astNodes(ast).flatMap((node) => {
    if (node.k !== "bin") return [];
    const sides = [
      [unwrapSqlExpr(node.left), unwrapSqlExpr(node.right)],
      [unwrapSqlExpr(node.right), unwrapSqlExpr(node.left)],
    ] as const;
    return sides.flatMap(([paramSide, otherSide]) => {
      if (paramSide.k !== "param") return [];
      const t = paramSideType(otherSide, allCols, cellSchema);
      return t !== null && t !== "json" ? [[paramSide.name, t] as const] : [];
    });
  });

export function collectViewParamsCore(
  ast: SelectAst,
  optionalParams: readonly string[],
  allCols: Readonly<Record<string, ColType>>,
  cellSchema: SchemaNode | undefined,
): readonly RegistryViewParam[] {
  const names = new Set(
    astNodes(ast).flatMap((node) => (node.k === "param" && !RESERVED_VIEW_PARAMS.includes(node.name) ? [node.name] : [])),
  );
  const types = new Map(paramTypeEntries(ast, allCols, cellSchema));
  const optional = new Set(optionalParams);
  return [...names]
    .sort(cmpLex)
    .map((name): RegistryViewParam => ({ name, type: types.get(name) ?? "json", optional: optional.has(name) }));
}

const isCheckedJsonExtractArg = (parent: Expr | null, expr: Expr): boolean => {
  if (parent === null) return false;
  const p = unwrapSqlExpr(parent);
  if (p.k === "is_null") return true;
  if (p.k !== "call" || p.name !== "json_extract") return false;
  const arg0 = p.args[0] === undefined ? null : unwrapSqlExpr(p.args[0]);
  return arg0 === unwrapSqlExpr(expr) && arg0.k === "col" && arg0.name === "json_state";
};

function assertNoWholeJsonCol(viewId: string, expr: Expr, parent: Expr | null): void {
  const u = unwrapSqlExpr(expr);
  if (u.k === "col" && WHOLE_JSON_COLS.includes(u.name) && !isCheckedJsonExtractArg(parent, u)) {
    failCore(
      DiagCode.E_VERIFY_VIEW,
      `view ${viewId}: whole-column use of ${u.name} forbidden; project json_extract(json_state, '$.<checked path>') fields only`,
      "cell",
    );
  }
  for (const child of childExprs(u)) assertNoWholeJsonCol(viewId, child, u);
}

export function assertNoWholeJsonColsCore(viewId: string, ast: SelectAst): void {
  for (const expr of astExprs(ast)) assertNoWholeJsonCol(viewId, expr, null);
}

type SourceEnv = Omit<CheckEnv, "viewId" | "aliases">;

export const buildSourceEnv = (viewId: string, ast: SelectAst): SourceEnv => {
  const single = ast.sources.length === 1;
  const srcMap = new Map<string | null, Readonly<Record<string, ColType>>>();
  const allCols: Record<string, ColType> = {};
  for (const s of ast.sources) {
    const srcKey = s.alias ?? (s.kind === "subquery" ? null : s.table);
    if (!single && (srcKey === null || srcMap.has(srcKey)))
      failViewCore(viewId, `duplicate or missing table alias ${srcKey ?? "<subquery>"}`);
    srcMap.set(srcKey, s.cols);
    if (single) srcMap.set(null, s.cols);
    for (const [k, v] of objectEntries(s.cols)) allCols[k] = v;
  }
  return { single, srcMap, allCols };
};

const hasCursorGtKey = (e: Expr, keyCol: string, keyExprSig: string): boolean => {
  const u = unwrapSqlExpr(e);
  if (u.k === "bin" && u.op === ">") {
    const lhs = unwrapSqlExpr(u.left);
    return isParam(u.right, "cursor") && ((lhs.k === "col" && lhs.name === keyCol) || exprSig(lhs) === keyExprSig);
  }
  if (u.k === "bin" && (u.op === "and" || u.op === "or"))
    return hasCursorGtKey(u.left, keyCol, keyExprSig) || hasCursorGtKey(u.right, keyCol, keyExprSig);
  return false;
};

const hasCursorNullCheck = (e: Expr): boolean => {
  const u = unwrapSqlExpr(e);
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
  if (keyOrd === undefined || keyOrd.dir !== "asc" || unwrapSqlExpr(keyOrd.expr).k !== "col")
    failViewCore(viewId, "outer view requires ORDER BY [priority_col (ASC|DESC), ]<key_col> ASC");
  const prioExpr = prioOrd !== undefined ? unwrapSqlExpr(prioOrd.expr) : undefined;
  if (prioOrd !== undefined && prioExpr?.k !== "col") failViewCore(viewId, "priority ORDER BY term must be column");
  const priorityCol = prioExpr?.k === "col" ? prioExpr.name : undefined;
  const ordCol = unwrapSqlExpr(keyOrd.expr);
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
    failViewCore(viewId, `ORDER BY priority column ${priorityCol} must be projected`);
  const keyProj = projEntries.find((e) => e.proj.alias === keyCol);
  if (keyProj === undefined) failViewCore(viewId, `ORDER BY key column ${keyCol} must be projected`);
  if (ast.limit === null || !isParam(ast.limit, "limit")) failViewCore(viewId, "outer view requires LIMIT :limit");
  const keyExprSig = exprSig(keyProj.proj.expr);
  const hasCursor = whereConj.some((c) => {
    const u = unwrapSqlExpr(c);
    return u.k === "bin" && u.op === "or" && hasCursorNullCheck(c) && hasCursorGtKey(c, keyCol, keyExprSig);
  });
  if (!hasCursor) failViewCore(viewId, `outer view requires (:cursor IS NULL OR ${keyCol} > :cursor)`);
  return { keyCol, ...(priorityCol !== undefined ? { priorityCol } : {}) };
};
