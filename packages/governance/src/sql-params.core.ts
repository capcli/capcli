import { RESERVED_VIEW_PARAMS, type RegistryViewParam, type SchemaNode, cmpLex } from "@capcli/protocol";
import type { ColType, Expr, Proj, ProvenSelect, SelectAst } from "./sql-ast.types.js";
import { sqlFail } from "./sql-lex.core.js";
import { colTypeOfSchema, isOptNullParam, schemaLookupAt, unwrap } from "./sql-proof-expr.core.js";
import { WHOLE_JSON_COLS } from "./sql-tables.core.js";

export const optionalParamsOf = (whereConj: readonly Expr[]): readonly string[] =>
  [
    ...new Set(
      whereConj.flatMap((c) => {
        const p = isOptNullParam(c);
        return p !== null && !RESERVED_VIEW_PARAMS.includes(p) ? [p] : [];
      }),
    ),
  ].sort(cmpLex);

export const childExprs = (e: Expr): readonly Expr[] => {
  const u = unwrap(e);
  if (u.k === "bin") return [u.left, u.right];
  if (u.k === "not" || u.k === "neg" || u.k === "is_null" || u.k === "cast") return [u.expr];
  if (u.k === "in") return [u.expr, ...u.items];
  if (u.k === "call") return u.args;
  if (u.k === "case") return [...u.branches.flatMap((b) => [b.when, b.thenExpr]), ...(u.elseExpr !== null ? [u.elseExpr] : [])];
  return [];
};

export const exprNodes = (e: Expr): readonly Expr[] => [unwrap(e), ...childExprs(e).flatMap(exprNodes)];

export const astNodes = (ast: SelectAst): readonly Expr[] => astExprs(ast).flatMap(exprNodes);

export const astExprs = (ast: SelectAst): readonly Expr[] => [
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
      sqlFail(viewId, `json_extract(json_state, '${path}') requires a known @cell/cell_type state schema`);
    }
    if (schemaLookupAt(cellSchema, path) === null) {
      sqlFail(viewId, `json_extract path '${path}' not in state schema of cell ${cellId ?? "unknown"}`);
    }
  }
}

const exprHasColumn = (e: Expr): boolean => exprNodes(e).some((node) => node.k === "col" || node.k === "star");

const assertProjAlias = (viewId: string, proj: Proj, keyDirective: string | undefined): void => {
  const u = unwrap(proj.expr);
  const inner = u.k === "cast" ? unwrap(u.expr) : u;
  const path = jsonExtractPath(inner);
  if (path !== null) {
    const segments = path.replace(/^\$\./, "").split(".");
    const last = segments[segments.length - 1] ?? "";
    if (proj.alias !== last && proj.alias !== segments.join("_")) {
      sqlFail(
        viewId,
        `projection alias ${proj.alias} does not match json_extract path '${path}' (expected ${last} or ${segments.join("_")})`,
      );
    }
    return;
  }
  if (inner.k === "col" && proj.alias !== inner.name) {
    const keyRename = keyDirective !== undefined && proj.alias === keyDirective;
    const epochRename = inner.name === "state_epoch" && proj.alias === "row_epoch";
    if (!keyRename && !epochRename) {
      sqlFail(viewId, `projection alias ${proj.alias} renames column ${inner.name} without @key declaration`);
    }
  }
};

export function assertProjectionsCore(viewId: string, ast: SelectAst, keyDirective: string | undefined): void {
  for (const proj of ast.projs) {
    if (!exprHasColumn(proj.expr)) {
      sqlFail(viewId, `projection ${proj.alias} is a constant with no source column; extra literal columns are forbidden`);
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
    const hit = schemaLookupAt(cellSchema, path);
    return hit === null ? null : colTypeOfSchema(hit.node);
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
  const p = unwrap(parent);
  if (p.k === "is_null") return true;
  if (p.k !== "call" || p.name !== "json_extract") return false;
  const arg0 = p.args[0] === undefined ? null : unwrap(p.args[0]);
  return arg0 === unwrap(expr) && arg0.k === "col" && arg0.name === "json_state";
};

function assertNoWholeJsonCol(viewId: string, expr: Expr, parent: Expr | null): void {
  const u = unwrap(expr);
  if (u.k === "col" && WHOLE_JSON_COLS.includes(u.name) && !isCheckedJsonExtractArg(parent, u)) {
    sqlFail(viewId, `whole-column use of ${u.name} forbidden; project json_extract(json_state, '$.<checked path>') fields only`);
  }
  for (const child of childExprs(u)) assertNoWholeJsonCol(viewId, child, u);
}

export function assertNoWholeJsonColsCore(viewId: string, ast: SelectAst): void {
  for (const expr of astExprs(ast)) assertNoWholeJsonCol(viewId, expr, null);
}

export const parseViewDirectivesCore = (sqlText: string): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const line of sqlText.split("\n")) {
    const m = /^\s*--\s*@(cell|key|priority|optional|fence-cols)\s+([A-Za-z0-9_,]+)\s*$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) out[m[1]] = m[2];
  }
  return out;
};

interface ResolvedDirectives {
  readonly fenceCols: readonly string[];
  readonly keyCol: string;
  readonly keyCell: string | undefined;
  readonly priorityCol: string | undefined;
  readonly optionalParams: readonly string[];
  readonly params: readonly RegistryViewParam[];
}

const splitDirective = (value: string | undefined): readonly string[] => (value ?? "").split(",").filter((c) => c.length > 0);

export const resolveDirectivesCore = (
  viewId: string,
  proven: ProvenSelect,
  directives: Readonly<Record<string, string>>,
): ResolvedDirectives => {
  const colNames = new Set(proven.cols.map((c) => c.name));
  const assertCol = (directive: string, col: string): string =>
    colNames.has(col) ? col : sqlFail(viewId, `@${directive} column ${col} is not a view column (${[...colNames].join(",")})`);
  const directiveFence = splitDirective(directives["fence-cols"]).map((c) => assertCol("fence-cols", c));
  const fenceCols = directiveFence.length > 0 ? directiveFence : proven.cols.filter((c) => c.field_class === "semantic").map((c) => c.name);
  const keyCol = directives["key"] !== undefined ? assertCol("key", directives["key"]) : proven.keyCol;
  const priorityCol = directives["priority"] !== undefined ? assertCol("priority", directives["priority"]) : proven.priorityCol;
  const paramNames = new Set(proven.params.map((p) => p.name));
  const directiveOptional = splitDirective(directives["optional"]).map((p) =>
    paramNames.has(p) ? p : sqlFail(viewId, `@optional param ${p} is not a view param (${[...paramNames].join(",") || "none"})`),
  );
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
