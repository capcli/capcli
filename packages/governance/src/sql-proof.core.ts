import {
  DiagCode,
  type RegistryColumnType,
  type RegistryViewColumn,
  type RegistryViewParam,
  type SchemaNode,
  type UnwrappedSchemaMeta,
  type ViewSpec,
  assertEntityId,
  canonicalizeJcs,
  classifySchemaField,
  cmpLex,
  failCore,
  fromEntries,
  hasOwn,
  objectValues,
  optField,
  schemaColumnType,
  schemaLookupAtPath,
} from "@capcli/protocol";
import {
  type ProjEntry,
  assertJsonExtractPathsCore,
  assertNoWholeJsonColsCore,
  assertOuterCursor,
  assertProjectionsCore,
  astNodes,
  buildSourceEnv,
  collectViewParamsCore,
  conjuncts,
  eqOperands,
  isScopeGuard,
  optionalParamsOf,
  unwrapCast,
  unwrapSqlExpr,
} from "./sql-guard.core.js";
import {
  type CheckEnv,
  type CteMap,
  IDENTITY_COLS,
  ROOT_ONLY_TABLES,
  VOLATILE_COLS,
  checkExprType,
  emitSqlExprCore,
  failViewCore,
  parseSelectAst,
  parseViewDirectivesCore,
  tokenizeSql,
} from "./sql-parse.core.js";
import type { Expr, ParseStep, Proj, ProvenSelect, ProvenViewEntry, SelectAst, TableSrc, Tok } from "./verify.types.js";

type ResolvedDirectives = Pick<ViewSpec, "fence_cols" | "key_col" | "optional_params"> & {
  readonly key_cell: string | undefined;
  readonly priority_col: string | undefined;
  readonly params: readonly RegistryViewParam[];
};

const splitDirective = (value: string | undefined): readonly string[] => (value ?? "").split(",").filter((c) => c.length > 0);

const resolveDirectivesCore = (viewId: string, proven: ProvenSelect, directives: Readonly<Record<string, string>>): ResolvedDirectives => {
  const colNames = new Set(proven.cols.map((c) => c.name));
  const assertCol = (directive: string, col: string): string => {
    if (!colNames.has(col)) failViewCore(viewId, `@${directive} column ${col} is not a view column (${[...colNames].join(",")})`);
    return col;
  };
  const directiveFence = splitDirective(directives["fence-cols"]).map((c) => assertCol("fence-cols", c));
  const fence_cols =
    directiveFence.length > 0 ? directiveFence : proven.cols.filter((c) => c.field_class === "semantic").map((c) => c.name);
  const key_col = directives["key"] !== undefined ? assertCol("key", directives["key"]) : proven.key_col;
  const priority_col = directives["priority"] !== undefined ? assertCol("priority", directives["priority"]) : proven.priority_col;
  const paramNames = new Set(proven.params.map((p) => p.name));
  const directiveOptional = splitDirective(directives["optional"]).map((p) => {
    if (!paramNames.has(p)) failViewCore(viewId, `@optional param ${p} is not a view param (${[...paramNames].join(",") || "none"})`);
    return p;
  });
  const optional_params = [...new Set([...proven.optional_params, ...directiveOptional])].sort(cmpLex);
  const optionalSet = new Set(optional_params);
  return {
    fence_cols,
    key_col,
    key_cell: directives["cell"] ?? proven.key_cell,
    priority_col: priority_col ?? (proven.cols.some((c) => c.name === "priority") ? "priority" : undefined),
    optional_params,
    params: proven.params.map((p) => ({ ...p, optional: optionalSet.has(p.name) })),
  };
};

const buildProjEntries = (viewId: string, ast: SelectAst, env: CheckEnv): readonly ProjEntry[] => {
  const projEntries: ProjEntry[] = [];
  for (const p of ast.projs) {
    if (projEntries.some((e) => e.proj.alias === p.alias)) failViewCore(viewId, `duplicate projection alias ${p.alias}`);
    projEntries.push({ proj: p, col_type: checkExprType(p.expr, env) });
  }
  return projEntries;
};

const assertOnWhereTypes = (ast: SelectAst, env: CheckEnv): void => {
  for (const on of ast.on_exprs) checkExprType(on, env);
  if (ast.where !== null) checkExprType(ast.where, env);
};

const assertScopeGuards = (viewId: string, ast: SelectAst, env: CheckEnv, whereConj: readonly Expr[]): void => {
  for (const s of ast.sources) {
    if (
      s.kind === "table" &&
      !ROOT_ONLY_TABLES.includes(s.table) &&
      !whereConj.some((c) => isScopeGuard(c, s.alias ?? s.table, env.single))
    ) {
      failViewCore(viewId, `missing mandatory tenant scope guard for ${s.alias ?? s.table}`);
    }
  }
};

const assertRestTypes = (ast: SelectAst, env: CheckEnv, aliasEnv: CheckEnv): void => {
  for (const g of ast.group_by) checkExprType(g, aliasEnv);
  if (ast.having !== null) checkExprType(ast.having, aliasEnv);
  for (const o of ast.order_by) checkExprType(o.expr, aliasEnv);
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

const projColType = (proj: Proj, type: RegistryColumnType, lookup: UnwrappedSchemaMeta | null): RegistryColumnType => {
  if (unwrapSqlExpr(proj.expr).k === "cast") return type;
  return lookup !== null ? schemaColumnType(lookup.node) : type;
};

const projColValues = (proj: Proj, lookup: UnwrappedSchemaMeta | null): readonly (string | number | boolean)[] | undefined => {
  if (lookup === null || unwrapSqlExpr(proj.expr).k === "cast") return undefined;
  if (lookup.node.kind === "enum") return lookup.node.values;
  return lookup.node.kind === "literal" ? [lookup.node.value] : undefined;
};

const projFieldClass = (alias: string, keyCol: string, lookup: UnwrappedSchemaMeta | null): RegistryViewColumn["field_class"] => {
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
  projEntries.map(({ proj, col_type }) => {
    const lookup = jsonLookupFor(proj, cellSchema);
    const expr = unwrapSqlExpr(proj.expr);
    const inherited = expr.k === "col" ? cteCols.get(expr.name) : undefined;
    if (inherited !== undefined)
      return { ...inherited, name: proj.alias, field_class: proj.alias === keyCol ? "key" : inherited.field_class };
    const values = projColValues(proj, lookup);
    return {
      name: proj.alias,
      type: projColType(proj, col_type, lookup),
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
  const env: CheckEnv = { view_id: viewId, ...buildSourceEnv(viewId, ast) };
  const projEntries = buildProjEntries(viewId, ast, env);
  const aliasEnv: CheckEnv = { ...env, aliases: fromEntries(projEntries.map((e) => [e.proj.alias, e.col_type])) };
  assertOnWhereTypes(ast, env);
  const whereConj = ast.where === null ? [] : conjuncts(ast.where);
  assertScopeGuards(viewId, ast, env, whereConj);
  assertRestTypes(ast, env, aliasEnv);
  const cteList = ast.sources.flatMap((s) => (s.kind === "cte" ? [s.sub] : []));
  const cteCols = new Map(cteList.flatMap((c) => c.cols.map((col): readonly [string, RegistryViewColumn] => [col.name, col])));
  const cellTypeVal = sqlCellTypeOf(whereConj) ?? cteList.find((c) => c.key_cell !== undefined)?.key_cell ?? directives["cell"];
  const key_cell = cellTypeVal !== undefined && hasOwn(stateSchemas, cellTypeVal) ? cellTypeVal : undefined;
  const cellSchema = key_cell !== undefined ? stateSchemas[key_cell] : undefined;
  assertNoWholeJsonColsCore(viewId, ast);
  assertJsonExtractPathsCore(viewId, ast, key_cell, cellSchema);
  assertProjectionsCore(viewId, ast, directives["key"]);
  const outerCursor = isOuter
    ? assertOuterCursor(viewId, ast, projEntries, whereConj)
    : { key_col: projEntries[0]?.proj.alias ?? "", priority_col: undefined };
  const cols = buildCols(projEntries, outerCursor.key_col, cellSchema, cteCols);
  const optional_params = [...new Set([...optionalParamsOf(whereConj), ...cteList.flatMap((c) => c.optional_params)])].sort(cmpLex);
  const paramMap = new Map(
    [...cteList.flatMap((c) => c.params), ...collectViewParamsCore(ast, optional_params, env.all_cols, cellSchema)].map((p) => [p.name, p]),
  );
  const rootOnly =
    ast.sources.some(
      (src) => (src.kind === "table" && ROOT_ONLY_TABLES.includes(src.table)) || (src.kind !== "table" && src.sub.root_only),
    ) ||
    objectValues(parsed.ownCtes).some((c) => c.root_only) ||
    cteList.some((c) => c.root_only);
  return {
    value: {
      cols,
      key_col: outerCursor.key_col,
      key_cell,
      priority_col: outerCursor.priority_col,
      optional_params,
      params: [...paramMap.values()].sort((a, b) => cmpLex(a.name, b.name)),
      distinct: ast.distinct,
      root_only: rootOnly,
      ast,
      ctes: parsed.ownCtes,
    },
    pos: parsed.pos,
  };
}

const comparableViewSpecCore = (
  entry: ViewSpec & { readonly canonical_sql?: string | undefined; readonly distinct?: boolean | undefined },
): string => {
  const { key_cell, priority_col, params, canonical_sql: _canonical_sql, distinct: _distinct, ...rest } = entry;
  return canonicalizeJcs({ ...rest, key_cell: key_cell ?? null, priority_col: priority_col ?? null, params: params ?? [] });
};

const cellTypeRefOf = (left: Expr, right: Expr): string | null => {
  const l = unwrapSqlExpr(left);
  const r = unwrapSqlExpr(right);
  return l.k === "col" && l.name === "cell_type" && r.k === "str" ? r.val : null;
};

const collectCellTypeRefsSelect = (select: ProvenSelect): readonly string[] => {
  const refs = astNodes(select.ast).flatMap((node) => {
    if (node.k === "bin" && ["=", "!=", "<>"].includes(node.op))
      return [cellTypeRefOf(node.left, node.right), cellTypeRefOf(node.right, node.left)].filter((v): v is string => v !== null);
    if (node.k === "in") {
      const target = unwrapSqlExpr(node.expr);
      if (target.k === "col" && target.name === "cell_type")
        return node.items.flatMap((item) => {
          const value = unwrapSqlExpr(item);
          return value.k === "str" ? [value.val] : [];
        });
    }
    return [];
  });
  return [
    ...refs,
    ...select.ast.sources.flatMap((source) => (source.kind === "table" ? [] : collectCellTypeRefsSelect(source.sub))),
    ...Object.values(select.ctes).flatMap((cte) => collectCellTypeRefsSelect(cte)),
    ...(select.key_cell === undefined ? [] : [select.key_cell]),
  ];
};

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
  if (toks.length === 0) failViewCore(viewId, "empty SQL");
  const directives = parseViewDirectivesCore(sqlText);
  const proven = proveSelectAt({ viewId, toks, startPos: 0, isOuter: true, stateSchemas, directives });
  if (proven.pos !== toks.length) failViewCore(viewId, `unexpected trailing token '${toks[proven.pos]?.raw ?? ""}'`);
  const resolved = resolveDirectivesCore(viewId, proven.value, directives);
  const directivePrefix = ["cell", "key", "priority", "optional", "fence-cols"]
    .flatMap((name) => (directives[name] !== undefined ? [`-- @${name} ${directives[name]}`] : []))
    .join("\n");
  const canonicalSql =
    directivePrefix.length > 0 ? `${directivePrefix}\n${emitProvenSelectCore(proven.value)}` : emitProvenSelectCore(proven.value);
  const entry: ProvenViewEntry = {
    key_col: resolved.key_col,
    ...optField("key_cell", resolved.key_cell),
    ...optField("priority_col", resolved.priority_col),
    optional_params: resolved.optional_params,
    params: resolved.params,
    fence_cols: resolved.fence_cols.length > 0 ? resolved.fence_cols : [resolved.key_col],
    volatile_cols: proven.value.cols.filter((c) => c.field_class === "volatile").map((c) => c.name),
    secret_cols: proven.value.cols.filter((c) => c.field_class === "secret").map((c) => c.name),
    root_only: proven.value.root_only,
    columns: proven.value.cols,
    canonical_sql: canonicalSql,
    distinct: proven.value.distinct,
  };
  if (expected !== undefined && comparableViewSpecCore(entry) !== comparableViewSpecCore(expected)) {
    failCore(DiagCode.E_SCHEMA_DRIFT, `registry view ${viewId} does not match re-proven view SQL`, "engine");
  }
  const refs = new Set<string>([
    ...collectCellTypeRefsSelect(proven.value),
    ...(directives["cell"] === undefined ? [] : [directives["cell"]]),
    ...(resolved.key_cell === undefined ? [] : [resolved.key_cell]),
  ]);
  return { entry, cell_type_refs: [...refs].sort(cmpLex) };
}

const emitSource = (src: TableSrc): string => {
  const alias = src.alias !== null ? ` AS ${src.alias}` : "";
  if (src.kind === "subquery") return `(${emitProvenSelectCore(src.sub)})${alias}`;
  return `${src.table}${alias}`;
};

const emitFrom = (ast: SelectAst): string => {
  const first = ast.sources[0];
  if (first === undefined) failCore(DiagCode.E_VERIFY_VIEW, "proven view SQL has no source", "cell");
  const joins = ast.sources.slice(1).map((src, i) => {
    const on = ast.on_exprs[i];
    return ` JOIN ${emitSource(src)}${on !== undefined ? ` ON ${emitSqlExprCore(on)}` : ""}`;
  });
  return `FROM ${emitSource(first)}${joins.join("")}`;
};

const optClause = (kw: string, expr: Expr | null): string => (expr !== null ? ` ${kw} ${emitSqlExprCore(expr)}` : "");

const listClause = (kw: string, exprs: readonly Expr[]): string =>
  exprs.length > 0 ? ` ${kw} ${exprs.map(emitSqlExprCore).join(", ")}` : "";

function emitProvenSelectCore(proven: ProvenSelect): string {
  const ast = proven.ast;
  const cteNames = Object.keys(proven.ctes);
  const withPart =
    cteNames.length > 0
      ? `WITH ${cteNames.map((name) => `${name} AS (${emitProvenSelectCore(proven.ctes[name] ?? proven)})`).join(", ")} `
      : "";
  const projs = ast.projs.map((p) => `${emitSqlExprCore(p.expr)} AS ${p.alias}`).join(", ");
  const order =
    ast.order_by.length > 0 ? ` ORDER BY ${ast.order_by.map((o) => `${emitSqlExprCore(o.expr)} ${o.dir.toUpperCase()}`).join(", ")}` : "";
  return (
    `${withPart}SELECT ${ast.distinct ? "DISTINCT " : ""}${projs} ${emitFrom(ast)}` +
    `${optClause("WHERE", ast.where)}${listClause("GROUP BY", ast.group_by)}${optClause("HAVING", ast.having)}` +
    `${order}${optClause("LIMIT", ast.limit)}`
  );
}
