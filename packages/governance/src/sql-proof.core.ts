import {
  type RegistryViewColumn,
  type RegistryViewEntry,
  type RegistryViewParam,
  type SchemaNode,
  assertEntityId,
  cmpLex,
  hasOwn,
} from "@capcli/protocol";
import type { ColType, Expr, ParseStep, Proj, ProvenSelect, SelectAst, Tok } from "./sql-ast.types.js";
import { type CheckEnv, checkExprType } from "./sql-check.core.js";
import { sqlFail, tokenizeSql } from "./sql-lex.core.js";
import { assertJsonExtractPathsCore, assertProjectionsCore, collectViewParamsCore, optionalParamsOf } from "./sql-params.core.js";
import { type CteMap, parseSelectAst } from "./sql-parse.core.js";
import { assertOuterCursor, buildSourceEnv } from "./sql-proof-cursor.core.js";
import {
  type SchemaPathLookup,
  colTypeOfSchema,
  conjuncts,
  inferFieldClass,
  isScopeGuard,
  schemaLookupAt,
  unwrap,
} from "./sql-proof-expr.core.js";
import { ROOT_ONLY_TABLES, SQL_TABLES } from "./sql-tables.core.js";

interface ProjEntry {
  readonly proj: Proj;
  readonly type: ColType;
}

const buildProjEntries = (viewId: string, ast: SelectAst, env: CheckEnv): readonly ProjEntry[] => {
  const projEntries: ProjEntry[] = [];
  for (const p of ast.projs) {
    if (projEntries.some((e) => e.proj.alias === p.alias)) sqlFail(viewId, `duplicate projection alias ${p.alias}`);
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
      !s.subProven &&
      (s.table === null || !ROOT_ONLY_TABLES.includes(s.table)) &&
      !whereConj.some((c) => isScopeGuard(c, s.alias ?? s.table, env.single))
    ) {
      sqlFail(viewId, `missing mandatory tenant scope guard for ${s.alias ?? s.table ?? "table"}`);
    }
  }
};

const assertRestTypes = (ast: SelectAst, env: CheckEnv, aliasEnv: CheckEnv): void => {
  for (const g of ast.groupBy) checkExprType(g, aliasEnv);
  if (ast.having !== null) checkExprType(ast.having, aliasEnv);
  for (const o of ast.orderBy) checkExprType(o.expr, aliasEnv);
  if (ast.limit !== null) checkExprType(ast.limit, env);
};

const cellTypeOf = (whereConj: readonly Expr[]): string | undefined =>
  whereConj.reduce<string | undefined>((hit, c) => {
    if (hit !== undefined || c.k !== "bin" || c.op !== "=") return hit;
    const l = unwrap(c.left);
    const r = unwrap(c.right);
    return l.k === "col" && l.name === "cell_type" && r.k === "str" ? r.val : undefined;
  }, undefined);

const jsonLookupFor = (proj: Proj, cellSchema: SchemaNode | undefined): SchemaPathLookup | null => {
  const u = unwrap(proj.expr);
  const inner = u.k === "cast" ? unwrap(u.expr) : u;
  if (cellSchema === undefined || inner.k !== "call" || inner.name !== "json_extract") return null;
  const pathArg = inner.args[1];
  return pathArg?.k === "str" ? schemaLookupAt(cellSchema, pathArg.val) : null;
};

const projColType = (proj: Proj, type: ColType, lookup: SchemaPathLookup | null): ColType => {
  if (unwrap(proj.expr).k === "cast") return type;
  return lookup !== null ? colTypeOfSchema(lookup.node) : type;
};

const projColValues = (proj: Proj, lookup: SchemaPathLookup | null): readonly (string | number | boolean)[] | undefined => {
  if (lookup === null || unwrap(proj.expr).k === "cast") return undefined;
  if (lookup.node.kind === "enum") return lookup.node.values;
  return lookup.node.kind === "literal" ? [lookup.node.value] : undefined;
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
      field_class: inferFieldClass(proj.alias, keyCol, lookup?.node ?? null),
      ...(lookup?.nullable ? { nullable: true } : {}),
      ...(values !== undefined ? { values } : {}),
    };
  });

function proveSelectAt(
  viewId: string,
  toks: readonly Tok[],
  startPos: number,
  isOuter: boolean,
  stateSchemas: Readonly<Record<string, SchemaNode>>,
  directives: Readonly<Record<string, string>> = {},
  initialCtes: CteMap = {},
): ParseStep<ProvenSelect> {
  const parsed = parseSelectAst(
    viewId,
    toks,
    startPos,
    (pos, ctes) => proveSelectAt(viewId, toks, pos, false, stateSchemas, directives, ctes),
    initialCtes,
  );
  const ast = parsed.value;
  const env: CheckEnv = { viewId, ...buildSourceEnv(viewId, ast) };
  const projEntries = buildProjEntries(viewId, ast, env);
  const aliasEnv: CheckEnv = { ...env, aliases: Object.fromEntries(projEntries.map((e) => [e.proj.alias, e.type])) };
  assertOnWhereTypes(ast, env);
  const whereConj = ast.where === null ? [] : conjuncts(ast.where);
  assertScopeGuards(viewId, ast, env, whereConj);
  assertRestTypes(ast, env, aliasEnv);
  const cteList = ast.sources
    .flatMap((s) => (s.table !== null && hasOwn(parsed.ctes, s.table) ? [parsed.ctes[s.table]] : []))
    .filter((c): c is ProvenSelect => c !== undefined);
  const cteCols = new Map(cteList.flatMap((c) => c.cols.map((col): readonly [string, RegistryViewColumn] => [col.name, col])));
  const cellTypeVal = cellTypeOf(whereConj) ?? cteList.find((c) => c.keyCell !== undefined)?.keyCell ?? directives["cell"];
  const keyCell = cellTypeVal !== undefined && hasOwn(stateSchemas, cellTypeVal) ? cellTypeVal : undefined;
  const cellSchema = keyCell !== undefined ? stateSchemas[keyCell] : undefined;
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
  return {
    value: {
      cols,
      keyCol: outerCursor.keyCol,
      keyCell,
      priorityCol: outerCursor.priorityCol,
      optionalParams,
      params: [...paramMap.values()].sort((a, b) => cmpLex(a.name, b.name)),
      distinct: ast.distinct,
    },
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

interface ResolvedDirectives {
  readonly fenceCols: readonly string[];
  readonly keyCol: string;
  readonly keyCell: string | undefined;
  readonly priorityCol: string | undefined;
  readonly optionalParams: readonly string[];
  readonly params: readonly RegistryViewParam[];
}

const splitDirective = (value: string | undefined): readonly string[] => (value ?? "").split(",").filter((c) => c.length > 0);

const resolveDirectives = (viewId: string, proven: ProvenSelect, directives: Readonly<Record<string, string>>): ResolvedDirectives => {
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

export function parseAndProveViewSqlDetailedCore(
  viewId: string,
  sqlText: string,
  stateSchemas: Readonly<Record<string, SchemaNode>>,
): { readonly entry: RegistryViewEntry; readonly distinct: boolean } {
  assertEntityId(viewId, "view id");
  const toks = tokenizeSql(viewId, sqlText);
  if (toks.length === 0) sqlFail(viewId, "empty SQL");
  const directives = parseViewDirectives(sqlText);
  const proven = proveSelectAt(viewId, toks, 0, true, stateSchemas, directives);
  if (proven.pos !== toks.length) sqlFail(viewId, `unexpected trailing token '${toks[proven.pos]?.raw ?? ""}'`);
  const resolved = resolveDirectives(viewId, proven.value, directives);
  return {
    entry: {
      key_col: resolved.keyCol,
      ...(resolved.keyCell !== undefined ? { key_cell: resolved.keyCell } : {}),
      ...(resolved.priorityCol !== undefined ? { priority_col: resolved.priorityCol } : {}),
      optional_params: resolved.optionalParams,
      params: resolved.params,
      fence_cols: resolved.fenceCols.length > 0 ? resolved.fenceCols : [resolved.keyCol],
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

export const SQL_PROOF_TABLES: Readonly<Record<string, Readonly<Record<string, ColType>>>> = { ...SQL_TABLES };
