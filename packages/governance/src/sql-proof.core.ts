import {
  DiagCode,
  RESERVED_VIEW_PARAMS,
  type RegistryViewColumn,
  type RegistryViewParam,
  type SchemaNode,
  type UnwrappedSchemaMeta,
  type ViewSpec,
  assertEntityId,
  canonicalizeJcs,
  classifySchemaField,
  cmpLex,
  createCapcliError,
  fromEntries,
  hasOwn,
  objectEntries,
  objectValues,
  schemaColumnType,
  schemaContainsOpaque,
  schemaLookupAtPath,
} from "@capcli/protocol";
import type { ColType, Expr, ParseStep, Proj, ProvenSelect, ProvenViewEntry, SelectAst, TableSrc, Tok } from "./sql-ast.types.js";
import { type CheckEnv, checkExprType } from "./sql-check.core.js";
import {
  type CteMap,
  IDENTITY_COLS,
  ROOT_ONLY_TABLES,
  SQL_TABLES,
  VOLATILE_COLS,
  WHOLE_JSON_COLS,
  parseSelectAst,
  parseViewDirectivesCore,
  tokenizeSql,
} from "./sql-parse.core.js";

const unwrap = (e: Expr): Expr => (e.k === "paren" ? unwrap(e.expr) : e);
const unwrapCast = (e: Expr): Expr => {
  const u = unwrap(e);
  return u.k === "cast" ? unwrap(u.expr) : u;
};
const eqOperands = (e: Expr): readonly [Expr, Expr] | null => {
  const u = unwrap(e);
  return u.k === "bin" && u.op === "=" ? [unwrap(u.left), unwrap(u.right)] : null;
};
const conjuncts = (e: Expr): readonly Expr[] => {
  const u = unwrap(e);
  return u.k === "bin" && u.op === "and" ? [...conjuncts(u.left), ...conjuncts(u.right)] : [u];
};

const sigLeaf = (u: Expr): string | null => {
  if (u.k === "col") return `c:${u.tbl ?? ""}.${u.name}`;
  if (u.k === "param") return `p:${u.name}`;
  if (u.k === "str") return `s:${JSON.stringify(u.val)}`;
  if (u.k === "num") return `n:${u.val}`;
  if (u.k === "null") return "null";
  if (u.k === "star") return "*";
  return null;
};

const sigCaseCall = (u: Expr): string => {
  if (u.k === "case")
    return `case(${u.branches.map((b) => `${exprSig(b.when)}->${exprSig(b.thenExpr)}`).join("|")}:${u.elseExpr ? exprSig(u.elseExpr) : ""})`;
  if (u.k === "call") return `${u.name}(${u.args.map(exprSig).join(",")})`;
  return u.k === "paren" ? exprSig(u.expr) : (sigLeaf(u) ?? "");
};

const sigComposite = (u: Expr): string => {
  if (u.k === "not") return `!(${exprSig(u.expr)})`;
  if (u.k === "neg") return `-(${exprSig(u.expr)})`;
  if (u.k === "bin") return `(${exprSig(u.left)}${u.op}${exprSig(u.right)})`;
  if (u.k === "is_null") return `(${exprSig(u.expr)}is${u.negated ? "n" : ""}null)`;
  if (u.k === "in") return `(${exprSig(u.expr)}${u.negated ? "n" : ""}in[${u.items.map(exprSig).join(",")}])`;
  if (u.k === "cast") return `cast(${exprSig(u.expr)}:${u.toType})`;
  return sigCaseCall(u);
};

const exprSig = (e: Expr): string => {
  const u = unwrap(e);
  return sigLeaf(u) ?? sigComposite(u);
};

const isParam = (e: Expr, name: string): boolean => {
  const u = unwrap(e);
  return u.k === "param" && u.name === name;
};
const isScopeCol = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  return u.k === "col" && u.name === "scope_key" && (single ? u.tbl === null || u.tbl === alias : u.tbl === alias);
};
const eqPairMatches = (e: Expr, pred: (l: Expr, r: Expr) => boolean): boolean => {
  const pair = eqOperands(e);
  return pair !== null && (pred(pair[0], pair[1]) || pred(pair[1], pair[0]));
};
const isWildcardEq = (e: Expr): boolean => eqPairMatches(e, (l, r) => isParam(l, "scope_key") && r.k === "str" && r.val === "*");
const isScopeEq = (e: Expr, alias: string | null, single: boolean): boolean =>
  eqPairMatches(e, (l, r) => isScopeCol(l, alias, single) && isParam(r, "scope_key"));
const isScopeGuard = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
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
  const u = unwrap(other);
  if (u.k !== "bin") return false;
  if (u.op === "or") return optOtherMatches(u.left, paramName) || optOtherMatches(u.right, paramName);
  if (["and", "||", "like", "not_like"].includes(u.op)) return false;
  const lu = unwrap(u.left);
  const ru = unwrap(u.right);
  return (isParamSide(lu, paramName) || isParamSide(ru, paramName)) && (isColSide(lu) || isColSide(ru));
};

const orLeaves = (e: Expr): readonly Expr[] => {
  const u = unwrap(e);
  return u.k === "bin" && u.op === "or" ? [...orLeaves(u.left), ...orLeaves(u.right)] : [u];
};

const isOptNullParam = (e: Expr): string | null => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "or") return null;
  const leaves = orLeaves(u);
  const nullLeaf = leaves.find((leaf) => leaf.k === "is_null" && !leaf.negated && unwrap(leaf.expr).k === "param");
  if (nullLeaf === undefined || nullLeaf.k !== "is_null") return null;
  const paramExpr = unwrap(nullLeaf.expr);
  if (paramExpr.k !== "param") return null;
  const others = leaves.filter((leaf) => leaf !== nullLeaf);
  return others.some((leaf) => optOtherMatches(leaf, paramExpr.name)) ? paramExpr.name : null;
};

const optionalParamsOf = (whereConj: readonly Expr[]): readonly string[] =>
  [
    ...new Set(
      whereConj.flatMap((c) => {
        const p = isOptNullParam(c);
        return p !== null && !RESERVED_VIEW_PARAMS.includes(p) ? [p] : [];
      }),
    ),
  ].sort(cmpLex);

const childExprs = (e: Expr): readonly Expr[] => {
  const u = unwrap(e);
  if (u.k === "bin") return [u.left, u.right];
  if (u.k === "not" || u.k === "neg" || u.k === "is_null" || u.k === "cast") return [u.expr];
  if (u.k === "in") return [u.expr, ...u.items];
  if (u.k === "call") return u.args;
  if (u.k === "case") return [...u.branches.flatMap((b) => [b.when, b.thenExpr]), ...(u.elseExpr !== null ? [u.elseExpr] : [])];
  return [];
};

const exprNodes = (e: Expr): readonly Expr[] => [unwrap(e), ...childExprs(e).flatMap(exprNodes)];

const astNodes = (ast: SelectAst): readonly Expr[] => astExprs(ast).flatMap(exprNodes);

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
  const u = unwrap(e);
  if (u.k !== "call" || u.name !== "json_extract") return null;
  const col = u.args[0] === undefined ? null : unwrap(u.args[0]);
  const path = u.args[1];
  if (col === null || col.k !== "col" || col.name !== "json_state" || path?.k !== "str") return null;
  return path.val;
};

function assertJsonExtractPathsCore(viewId: string, ast: SelectAst, cellId: string | undefined, cellSchema: SchemaNode | undefined): void {
  for (const node of astNodes(ast)) {
    const path = jsonExtractPath(node);
    if (path === null) continue;
    if (cellSchema === undefined) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: json_extract(json_state, '${path}') requires a known @cell/cell_type state schema`,
        culprit: "cell",
      });
    }
    const lookup = schemaLookupAtPath(cellSchema, path);
    if (lookup === null) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: json_extract path '${path}' not in state schema of cell ${cellId ?? "unknown"}`,
        culprit: "cell",
      });
    }
    if (schemaContainsOpaque(lookup.node)) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: json_extract path '${path}' touches s.opaque() field; opaque fields are banned from SQL projection`,
        culprit: "cell",
      });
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
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: projection alias ${proj.alias} does not match json_extract path '${path}' (expected ${last} or ${segments.join("_")})`,
        culprit: "cell",
      });
    }
    return;
  }
  if (inner.k === "col" && proj.alias !== inner.name) {
    const keyRename = keyDirective !== undefined && proj.alias === keyDirective;
    const epochRename = inner.name === "state_epoch" && proj.alias === "row_epoch";
    if (!keyRename && !epochRename) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: projection alias ${proj.alias} renames column ${inner.name} without @key declaration`,
        culprit: "cell",
      });
    }
  }
};

function assertProjectionsCore(viewId: string, ast: SelectAst, keyDirective: string | undefined): void {
  for (const proj of ast.projs) {
    if (!exprHasColumn(proj.expr)) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: projection ${proj.alias} is a constant with no source column; extra literal columns are forbidden`,
        culprit: "cell",
      });
    }
    assertProjAlias(viewId, proj, keyDirective);
  }
}

const paramSideType = (e: Expr, allCols: Readonly<Record<string, ColType>>, cellSchema: SchemaNode | undefined): ColType | null => {
  const u = unwrap(e);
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
      [unwrap(node.left), unwrap(node.right)],
      [unwrap(node.right), unwrap(node.left)],
    ] as const;
    return sides.flatMap(([paramSide, otherSide]) => {
      if (paramSide.k !== "param") return [];
      const t = paramSideType(otherSide, allCols, cellSchema);
      return t !== null && t !== "json" ? [[paramSide.name, t] as const] : [];
    });
  });

function collectViewParamsCore(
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
  const p = unwrap(parent);
  if (p.k === "is_null") return true;
  if (p.k !== "call" || p.name !== "json_extract") return false;
  const arg0 = p.args[0] === undefined ? null : unwrap(p.args[0]);
  return arg0 === unwrap(expr) && arg0.k === "col" && arg0.name === "json_state";
};

function assertNoWholeJsonCol(viewId: string, expr: Expr, parent: Expr | null): void {
  const u = unwrap(expr);
  if (u.k === "col" && WHOLE_JSON_COLS.includes(u.name) && !isCheckedJsonExtractArg(parent, u)) {
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `view ${viewId}: whole-column use of ${u.name} forbidden; project json_extract(json_state, '$.<checked path>') fields only`,
      culprit: "cell",
    });
  }
  for (const child of childExprs(u)) assertNoWholeJsonCol(viewId, child, u);
}

function assertNoWholeJsonColsCore(viewId: string, ast: SelectAst): void {
  for (const expr of astExprs(ast)) assertNoWholeJsonCol(viewId, expr, null);
}

type SourceEnv = Omit<CheckEnv, "viewId" | "aliases">;

const buildSourceEnv = (viewId: string, ast: SelectAst): SourceEnv => {
  const single = ast.sources.length === 1;
  const srcMap = new Map<string | null, Readonly<Record<string, ColType>>>();
  const allCols: Record<string, ColType> = {};
  for (const s of ast.sources) {
    const srcKey = s.alias ?? (s.kind === "subquery" ? null : s.table);
    if (!single && (srcKey === null || srcMap.has(srcKey)))
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: duplicate or missing table alias ${srcKey ?? "<subquery>"}`,
        culprit: "cell",
      });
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
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `view ${viewId}: outer view requires ORDER BY [priority_col (ASC|DESC), ]<key_col> ASC`,
      culprit: "cell",
    });
  const prioExpr = prioOrd !== undefined ? unwrap(prioOrd.expr) : undefined;
  if (prioOrd !== undefined && prioExpr?.k !== "col")
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `view ${viewId}: priority ORDER BY term must be column`,
      culprit: "cell",
    });
  const priorityCol = prioExpr?.k === "col" ? prioExpr.name : undefined;
  const ordCol = unwrap(keyOrd.expr);
  return { keyCol: ordCol.k === "col" ? ordCol.name : "", priorityCol };
};

const assertOuterCursor = (
  viewId: string,
  ast: SelectAst,
  projEntries: readonly { readonly proj: Proj; readonly type: ColType }[],
  whereConj: readonly Expr[],
): { readonly keyCol: string; readonly priorityCol?: string | undefined } => {
  const { keyCol, priorityCol } = parseOrderTerms(viewId, ast);
  if (priorityCol !== undefined && !projEntries.some((e) => e.proj.alias === priorityCol))
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `view ${viewId}: ORDER BY priority column ${priorityCol} must be projected`,
      culprit: "cell",
    });
  const keyProj = projEntries.find((e) => e.proj.alias === keyCol);
  if (keyProj === undefined)
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `view ${viewId}: ORDER BY key column ${keyCol} must be projected`,
      culprit: "cell",
    });
  if (ast.limit === null || !isParam(ast.limit, "limit"))
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: outer view requires LIMIT :limit`, culprit: "cell" });
  const keyExprSig = exprSig(keyProj.proj.expr);
  const hasCursor = whereConj.some((c) => {
    const u = unwrap(c);
    return u.k === "bin" && u.op === "or" && hasCursorNullCheck(c) && hasCursorGtKey(c, keyCol, keyExprSig);
  });
  if (!hasCursor)
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `view ${viewId}: outer view requires (:cursor IS NULL OR ${keyCol} > :cursor)`,
      culprit: "cell",
    });
  return { keyCol, ...(priorityCol !== undefined ? { priorityCol } : {}) };
};

const CAST_SQL: Readonly<Record<ColType, string>> = {
  int: "INTEGER",
  number: "REAL",
  string: "TEXT",
  boolean: "INTEGER",
  json: "TEXT",
};

const BIN_SQL: Readonly<Record<string, string>> = {
  and: "AND",
  or: "OR",
  like: "LIKE",
  not_like: "NOT LIKE",
};

const quoteStr = (val: string): string => `'${val.replaceAll("'", "''")}'`;

const emitNum = (val: number): string => {
  if (!Number.isFinite(val))
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `non-finite numeric literal in proven view SQL: ${val}`,
      culprit: "cell",
    });
  return String(val);
};

const emitLeafExpr = (expr: Expr): string | null => {
  switch (expr.k) {
    case "col":
      return expr.tbl !== null ? `${expr.tbl}.${expr.name}` : expr.name;
    case "param":
      return `:${expr.name.toLowerCase()}`;
    case "str":
      return quoteStr(expr.val);
    case "num":
      return emitNum(expr.val);
    case "null":
      return "NULL";
    case "star":
      return "*";
    default:
      return null;
  }
};

const emitCaseExpr = (expr: Extract<Expr, { readonly k: "case" }>): string => {
  const branches = expr.branches.map((b) => `WHEN ${emitExprCore(b.when)} THEN ${emitExprCore(b.thenExpr)}`).join(" ");
  const elsePart = expr.elseExpr !== null ? ` ELSE ${emitExprCore(expr.elseExpr)}` : "";
  return `(CASE ${branches}${elsePart} END)`;
};

const emitUnaryBinaryExpr = (expr: Expr): string | null => {
  switch (expr.k) {
    case "paren":
      return emitExprCore(expr.expr);
    case "not":
      return `(NOT ${emitExprCore(expr.expr)})`;
    case "neg":
      return `(-${emitExprCore(expr.expr)})`;
    case "bin":
      return `(${emitExprCore(expr.left)} ${BIN_SQL[expr.op] ?? expr.op} ${emitExprCore(expr.right)})`;
    default:
      return null;
  }
};

function emitExprCore(expr: Expr): string {
  const leaf = emitLeafExpr(expr) ?? emitUnaryBinaryExpr(expr);
  if (leaf !== null) return leaf;
  switch (expr.k) {
    case "is_null":
      return `(${emitExprCore(expr.expr)} IS ${expr.negated ? "NOT " : ""}NULL)`;
    case "in":
      return `(${emitExprCore(expr.expr)} ${expr.negated ? "NOT " : ""}IN (${expr.items.map(emitExprCore).join(", ")}))`;
    case "call":
      return `${expr.name}(${expr.args.map(emitExprCore).join(", ")})`;
    case "cast":
      return `CAST(${emitExprCore(expr.expr)} AS ${CAST_SQL[expr.toType]})`;
    case "case":
      return emitCaseExpr(expr);
    default:
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `unsupported expression in proven view SQL: ${expr.k}`,
        culprit: "cell",
      });
  }
}

const emitSource = (src: TableSrc): string => {
  const alias = src.alias !== null ? ` AS ${src.alias}` : "";
  if (src.kind === "subquery") return `(${emitProvenSelectCore(src.sub)})${alias}`;
  return `${src.table}${alias}`;
};

const emitFrom = (ast: SelectAst): string => {
  const first = ast.sources[0];
  if (first === undefined)
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: "proven view SQL has no source", culprit: "cell" });
  const joins = ast.sources.slice(1).map((src, i) => {
    const on = ast.onExprs[i];
    return ` JOIN ${emitSource(src)}${on !== undefined ? ` ON ${emitExprCore(on)}` : ""}`;
  });
  return `FROM ${emitSource(first)}${joins.join("")}`;
};

const optClause = (kw: string, expr: Expr | null): string => (expr !== null ? ` ${kw} ${emitExprCore(expr)}` : "");

const listClause = (kw: string, exprs: readonly Expr[]): string => (exprs.length > 0 ? ` ${kw} ${exprs.map(emitExprCore).join(", ")}` : "");

function emitProvenSelectCore(proven: ProvenSelect): string {
  const ast = proven.ast;
  const cteNames = Object.keys(proven.ctes);
  const withPart =
    cteNames.length > 0
      ? `WITH ${cteNames.map((name) => `${name} AS (${emitProvenSelectCore(proven.ctes[name] ?? proven)})`).join(", ")} `
      : "";
  const projs = ast.projs.map((p) => `${emitExprCore(p.expr)} AS ${p.alias}`).join(", ");
  const order =
    ast.orderBy.length > 0 ? ` ORDER BY ${ast.orderBy.map((o) => `${emitExprCore(o.expr)} ${o.dir.toUpperCase()}`).join(", ")}` : "";
  return (
    `${withPart}SELECT ${ast.distinct ? "DISTINCT " : ""}${projs} ${emitFrom(ast)}` +
    `${optClause("WHERE", ast.where)}${listClause("GROUP BY", ast.groupBy)}${optClause("HAVING", ast.having)}` +
    `${order}${optClause("LIMIT", ast.limit)}`
  );
}

interface ResolvedDirectives {
  readonly fenceCols: readonly string[];
  readonly keyCol: string;
  readonly keyCell: string | undefined;
  readonly priorityCol: string | undefined;
  readonly optionalParams: readonly string[];
  readonly params: readonly RegistryViewParam[];
}

const splitDirective = (value: string | undefined): readonly string[] => (value ?? "").split(",").filter((c) => c.length > 0);

const resolveDirectivesCore = (viewId: string, proven: ProvenSelect, directives: Readonly<Record<string, string>>): ResolvedDirectives => {
  const colNames = new Set(proven.cols.map((c) => c.name));
  const assertCol = (directive: string, col: string): string => {
    if (!colNames.has(col))
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: @${directive} column ${col} is not a view column (${[...colNames].join(",")})`,
        culprit: "cell",
      });
    return col;
  };
  const directiveFence = splitDirective(directives["fence-cols"]).map((c) => assertCol("fence-cols", c));
  const fenceCols = directiveFence.length > 0 ? directiveFence : proven.cols.filter((c) => c.field_class === "semantic").map((c) => c.name);
  const keyCol = directives["key"] !== undefined ? assertCol("key", directives["key"]) : proven.keyCol;
  const priorityCol = directives["priority"] !== undefined ? assertCol("priority", directives["priority"]) : proven.priorityCol;
  const paramNames = new Set(proven.params.map((p) => p.name));
  const directiveOptional = splitDirective(directives["optional"]).map((p) => {
    if (!paramNames.has(p))
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: @optional param ${p} is not a view param (${[...paramNames].join(",") || "none"})`,
        culprit: "cell",
      });
    return p;
  });
  const optionalParams = [...new Set([...proven.optionalParams, ...directiveOptional])].sort(cmpLex);
  const optionalSet = new Set(optionalParams);
  return {
    fenceCols,
    keyCol,
    keyCell: directives["cell"] ?? proven.keyCell,
    priorityCol: priorityCol ?? (proven.cols.some((c) => c.name === "priority") ? "priority" : undefined),
    optionalParams,
    params: proven.params.map((p) => ({ ...p, optional: optionalSet.has(p.name) })),
  };
};

interface ProjEntry {
  readonly proj: Proj;
  readonly type: ColType;
}

const buildProjEntries = (viewId: string, ast: SelectAst, env: CheckEnv): readonly ProjEntry[] => {
  const projEntries: ProjEntry[] = [];
  for (const p of ast.projs) {
    if (projEntries.some((e) => e.proj.alias === p.alias))
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: duplicate projection alias ${p.alias}`,
        culprit: "cell",
      });
    projEntries.push({ proj: p, type: checkExprType(p.expr, env) });
  }
  return projEntries;
};

const assertOnWhereTypes = (ast: SelectAst, env: CheckEnv): void => {
  for (const on of ast.onExprs) checkExprType(on, env);
  if (ast.where !== null) checkExprType(ast.where, env);
};

const assertScopeGuards = (viewId: string, ast: SelectAst, env: CheckEnv, whereConj: readonly Expr[]): void => {
  for (const s of ast.sources) {
    if (
      s.kind === "table" &&
      !ROOT_ONLY_TABLES.includes(s.table) &&
      !whereConj.some((c) => isScopeGuard(c, s.alias ?? s.table, env.single))
    ) {
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: missing mandatory tenant scope guard for ${s.alias ?? s.table}`,
        culprit: "cell",
      });
    }
  }
};

const assertRestTypes = (ast: SelectAst, env: CheckEnv, aliasEnv: CheckEnv): void => {
  for (const g of ast.groupBy) checkExprType(g, aliasEnv);
  if (ast.having !== null) checkExprType(ast.having, aliasEnv);
  for (const o of ast.orderBy) checkExprType(o.expr, aliasEnv);
  if (ast.limit !== null) checkExprType(ast.limit, env);
};

const sqlCellTypeOf = (whereConj: readonly Expr[]): string | undefined =>
  whereConj.reduce<string | undefined>((hit, c) => {
    if (hit !== undefined) return hit;
    const pair = eqOperands(c);
    if (pair === null) return undefined;
    const [l, r] = pair;
    return l.k === "col" && l.name === "cell_type" && r.k === "str" ? r.val : undefined;
  }, undefined);

const jsonLookupFor = (proj: Proj, cellSchema: SchemaNode | undefined): UnwrappedSchemaMeta | null => {
  const inner = unwrapCast(proj.expr);
  if (cellSchema === undefined || inner.k !== "call" || inner.name !== "json_extract") return null;
  const pathArg = inner.args[1];
  return pathArg?.k === "str" ? schemaLookupAtPath(cellSchema, pathArg.val) : null;
};

const projColType = (proj: Proj, type: ColType, lookup: UnwrappedSchemaMeta | null): ColType => {
  if (unwrap(proj.expr).k === "cast") return type;
  return lookup !== null ? schemaColumnType(lookup.node) : type;
};

const projColValues = (proj: Proj, lookup: UnwrappedSchemaMeta | null): readonly (string | number | boolean)[] | undefined => {
  if (lookup === null || unwrap(proj.expr).k === "cast") return undefined;
  if (lookup.node.kind === "enum") return lookup.node.values;
  return lookup.node.kind === "literal" ? [lookup.node.value] : undefined;
};

const projFieldClass = (alias: string, keyCol: string, lookup: ReturnType<typeof jsonLookupFor>): RegistryViewColumn["field_class"] => {
  if (alias === keyCol) return "key";
  if (lookup !== null) return classifySchemaField({ ...lookup.node, meta: lookup.meta }, { identity_on_indexed: true });
  if (IDENTITY_COLS.includes(alias)) return "identity";
  if (VOLATILE_COLS.includes(alias)) return "volatile";
  return "semantic";
};

const buildCols = (
  projEntries: readonly ProjEntry[],
  keyCol: string,
  cellSchema: SchemaNode | undefined,
  cteCols: ReadonlyMap<string, RegistryViewColumn>,
): readonly RegistryViewColumn[] =>
  projEntries.map(({ proj, type }) => {
    const lookup = jsonLookupFor(proj, cellSchema);
    const expr = unwrap(proj.expr);
    const inherited = expr.k === "col" ? cteCols.get(expr.name) : undefined;
    if (inherited !== undefined)
      return { ...inherited, name: proj.alias, field_class: proj.alias === keyCol ? "key" : inherited.field_class };
    const values = projColValues(proj, lookup);
    return {
      name: proj.alias,
      type: projColType(proj, type, lookup),
      field_class: projFieldClass(proj.alias, keyCol, lookup),
      ...(lookup?.wrapped ? { nullable: true } : {}),
      ...(values !== undefined ? { values } : {}),
    };
  });

function proveSelectAt(input: {
  readonly viewId: string;
  readonly toks: readonly Tok[];
  readonly startPos: number;
  readonly isOuter: boolean;
  readonly stateSchemas: Readonly<Record<string, SchemaNode>>;
  readonly directives?: Readonly<Record<string, string>> | undefined;
  readonly initialCtes?: CteMap | undefined;
}): ParseStep<ProvenSelect> {
  const { viewId, toks, startPos, isOuter, stateSchemas, directives = {}, initialCtes = {} } = input;
  const parsed = parseSelectAst(
    viewId,
    toks,
    startPos,
    (pos, ctes) => proveSelectAt({ viewId, toks, startPos: pos, isOuter: false, stateSchemas, directives, initialCtes: ctes }),
    initialCtes,
  );
  const ast = parsed.value;
  const env: CheckEnv = { viewId, ...buildSourceEnv(viewId, ast) };
  const projEntries = buildProjEntries(viewId, ast, env);
  const aliasEnv: CheckEnv = { ...env, aliases: fromEntries(projEntries.map((e) => [e.proj.alias, e.type])) };
  assertOnWhereTypes(ast, env);
  const whereConj = ast.where === null ? [] : conjuncts(ast.where);
  assertScopeGuards(viewId, ast, env, whereConj);
  assertRestTypes(ast, env, aliasEnv);
  const cteList = ast.sources.flatMap((s) => (s.kind === "cte" ? [s.sub] : []));
  const cteCols = new Map(cteList.flatMap((c) => c.cols.map((col): readonly [string, RegistryViewColumn] => [col.name, col])));
  const cellTypeVal = sqlCellTypeOf(whereConj) ?? cteList.find((c) => c.keyCell !== undefined)?.keyCell ?? directives["cell"];
  const keyCell = cellTypeVal !== undefined && hasOwn(stateSchemas, cellTypeVal) ? cellTypeVal : undefined;
  const cellSchema = keyCell !== undefined ? stateSchemas[keyCell] : undefined;
  assertNoWholeJsonColsCore(viewId, ast);
  assertJsonExtractPathsCore(viewId, ast, keyCell, cellSchema);
  assertProjectionsCore(viewId, ast, directives["key"]);
  const outerCursor = isOuter
    ? assertOuterCursor(viewId, ast, projEntries, whereConj)
    : { keyCol: projEntries[0]?.proj.alias ?? "", priorityCol: undefined };
  const cols = buildCols(projEntries, outerCursor.keyCol, cellSchema, cteCols);
  const optionalParams = [...new Set([...optionalParamsOf(whereConj), ...cteList.flatMap((c) => c.optionalParams)])].sort(cmpLex);
  const paramMap = new Map(
    [...cteList.flatMap((c) => c.params), ...collectViewParamsCore(ast, optionalParams, env.allCols, cellSchema)].map((p) => [p.name, p]),
  );
  const rootOnly =
    ast.sources.some(
      (src) => (src.kind === "table" && ROOT_ONLY_TABLES.includes(src.table)) || (src.kind !== "table" && src.sub.rootOnly),
    ) ||
    objectValues(parsed.ownCtes).some((c) => c.rootOnly) ||
    cteList.some((c) => c.rootOnly);
  return {
    value: {
      cols,
      keyCol: outerCursor.keyCol,
      keyCell,
      priorityCol: outerCursor.priorityCol,
      optionalParams,
      params: [...paramMap.values()].sort((a, b) => cmpLex(a.name, b.name)),
      distinct: ast.distinct,
      rootOnly,
      ast,
      ctes: parsed.ownCtes,
    },
    pos: parsed.pos,
  };
}

const comparableViewSpecCore = (
  entry: ViewSpec & { readonly canonical_sql?: string | undefined; readonly distinct?: boolean | undefined },
): string => {
  const {
    key_cell,
    priority_col,
    params,
    canonical_sql: _canonical_sql,
    distinct: _distinct,
    module: _module,
    visibility: _visibility,
    ...rest
  } = entry;
  return canonicalizeJcs({ ...rest, key_cell: key_cell ?? null, priority_col: priority_col ?? null, params: params ?? [] });
};

const eqCellTypeRefs = (left: Expr, right: Expr): readonly string[] => {
  const l = unwrap(left);
  const r = unwrap(right);
  if (l.k === "col" && l.name === "cell_type" && r.k === "str") return [r.val];
  if (r.k === "col" && r.name === "cell_type" && l.k === "str") return [l.val];
  return [];
};

const binCellTypeRefs = (u: Extract<Expr, { k: "bin" }>): readonly string[] => {
  const pair = eqOperands(u);
  const eqRefs = pair === null ? [] : eqCellTypeRefs(pair[0], pair[1]);
  const neRefs = u.op === "<>" || u.op === "!=" ? eqCellTypeRefs(u.left, u.right) : [];
  return [...eqRefs, ...neRefs, ...collectCellTypeRefsExpr(u.left), ...collectCellTypeRefsExpr(u.right)];
};

const inCellTypeRefs = (u: Extract<Expr, { k: "in" }>): readonly string[] => {
  const target = unwrap(u.expr);
  const listed =
    target.k === "col" && target.name === "cell_type"
      ? u.items.flatMap((item) => {
          const value = unwrap(item);
          return value.k === "str" ? [value.val] : [];
        })
      : [];
  return [...listed, ...collectCellTypeRefsExpr(u.expr), ...u.items.flatMap((item) => collectCellTypeRefsExpr(item))];
};

const caseCellTypeRefs = (u: Extract<Expr, { k: "case" }>): readonly string[] => [
  ...u.branches.flatMap((branch) => [...collectCellTypeRefsExpr(branch.when), ...collectCellTypeRefsExpr(branch.thenExpr)]),
  ...(u.elseExpr === null ? [] : collectCellTypeRefsExpr(u.elseExpr)),
];

const collectCellTypeRefsExpr = (expr: Expr): readonly string[] => {
  const u = unwrap(expr);
  if (u.k === "bin") return binCellTypeRefs(u);
  if (u.k === "in") return inCellTypeRefs(u);
  if (u.k === "not" || u.k === "neg" || u.k === "cast" || u.k === "is_null") return collectCellTypeRefsExpr(u.expr);
  if (u.k === "call") return u.args.flatMap((arg) => collectCellTypeRefsExpr(arg));
  if (u.k === "case") return caseCellTypeRefs(u);
  return [];
};

const collectCellTypeRefsSelect = (select: ProvenSelect): readonly string[] => [
  ...select.ast.projs.flatMap((proj) => collectCellTypeRefsExpr(proj.expr)),
  ...select.ast.onExprs.flatMap((onExpr) => collectCellTypeRefsExpr(onExpr)),
  ...(select.ast.where === null ? [] : collectCellTypeRefsExpr(select.ast.where)),
  ...(select.ast.having === null ? [] : collectCellTypeRefsExpr(select.ast.having)),
  ...select.ast.sources.flatMap((source) => (source.kind === "table" ? [] : collectCellTypeRefsSelect(source.sub))),
  ...Object.values(select.ctes).flatMap((cte) => collectCellTypeRefsSelect(cte)),
  ...(select.keyCell === undefined ? [] : [select.keyCell]),
];

interface ProvenViewWithRefs {
  readonly entry: ProvenViewEntry;
  readonly cell_type_refs: readonly string[];
}

export function proveViewEntryWithRefsCore(
  viewId: string,
  sqlText: string,
  stateSchemas: Readonly<Record<string, SchemaNode>>,
  expected?: ViewSpec,
): ProvenViewWithRefs {
  assertEntityId(viewId, "view id");
  const toks = tokenizeSql(viewId, sqlText);
  if (toks.length === 0) throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: empty SQL`, culprit: "cell" });
  const directives = parseViewDirectivesCore(sqlText);
  const proven = proveSelectAt({ viewId, toks, startPos: 0, isOuter: true, stateSchemas, directives });
  if (proven.pos !== toks.length)
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `view ${viewId}: unexpected trailing token '${toks[proven.pos]?.raw ?? ""}'`,
      culprit: "cell",
    });
  const resolved = resolveDirectivesCore(viewId, proven.value, directives);
  const directivePrefix = ["cell", "key", "priority", "optional", "fence-cols"]
    .flatMap((name) => (directives[name] !== undefined ? [`-- @${name} ${directives[name]}`] : []))
    .join("\n");
  const canonicalSql =
    directivePrefix.length > 0 ? `${directivePrefix}\n${emitProvenSelectCore(proven.value)}` : emitProvenSelectCore(proven.value);
  const entry: ProvenViewEntry = {
    key_col: resolved.keyCol,
    ...(resolved.keyCell !== undefined ? { key_cell: resolved.keyCell } : {}),
    ...(resolved.priorityCol !== undefined ? { priority_col: resolved.priorityCol } : {}),
    optional_params: resolved.optionalParams,
    params: resolved.params,
    fence_cols: resolved.fenceCols.length > 0 ? resolved.fenceCols : [resolved.keyCol],
    volatile_cols: proven.value.cols.filter((c) => c.field_class === "volatile").map((c) => c.name),
    secret_cols: proven.value.cols.filter((c) => c.field_class === "secret").map((c) => c.name),
    root_only: proven.value.rootOnly,
    columns: proven.value.cols,
    canonical_sql: canonicalSql,
    distinct: proven.value.distinct,
  };
  if (expected !== undefined && comparableViewSpecCore(entry) !== comparableViewSpecCore(expected)) {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `registry view ${viewId} does not match re-proven view SQL`,
      culprit: "engine",
    });
  }
  const refs = new Set<string>([
    ...collectCellTypeRefsSelect(proven.value),
    ...(directives["cell"] === undefined ? [] : [directives["cell"]]),
    ...(resolved.keyCell === undefined ? [] : [resolved.keyCell]),
  ]);
  return { entry, cell_type_refs: [...refs].sort(cmpLex) };
}

export const proveViewEntryCore = (
  id: string,
  sql: string,
  schemas: Readonly<Record<string, SchemaNode>>,
  exp?: ViewSpec,
): ProvenViewEntry => proveViewEntryWithRefsCore(id, sql, schemas, exp).entry;

export const SQL_PROOF_TABLES: Readonly<Record<string, Readonly<Record<string, ColType>>>> = { ...SQL_TABLES };
