import { fromEntries } from "@capcli/protocol";
import type { Expr, OrderItem, ParseStep, Proj, ProvenSelect, SelectAst, TableSrc, Tok } from "./sql-ast.types.js";
import {
  type Cursor,
  adv,
  eat,
  expectKw,
  expectPunct,
  isKw,
  isTok,
  optKw,
  parseAlias,
  parseList,
  parseOr,
  parsePrimary,
} from "./sql-expr.core.js";
import { sqlFail } from "./sql-lex.core.js";
import { SQL_TABLES } from "./sql-tables.core.js";

const defaultAlias = (viewId: string, expr: Expr, idx: number): string => {
  const u = expr.k === "paren" ? expr.expr : expr;
  if (u.k === "col") return u.name;
  return sqlFail(viewId, `projection #${idx + 1} requires explicit AS alias`);
};

const parseProjection = (c: Cursor, idx: number): ParseStep<Proj> => {
  const expr = parseOr(c);
  const cur: Cursor = { ...c, pos: expr.pos };
  if (isKw(cur, "as")) {
    const id = eat(adv(cur));
    if (id.value.kind !== "ident") sqlFail(c.viewId, "expected column alias");
    return { value: { expr: expr.value, alias: id.value.norm }, pos: id.pos };
  }
  return { value: { expr: expr.value, alias: defaultAlias(c.viewId, expr.value, idx) }, pos: cur.pos };
};

const parseOrderItem = (c: Cursor): ParseStep<OrderItem> => {
  const expr = parseOr(c);
  const cur: Cursor = { ...c, pos: expr.pos };
  if (isKw(cur, "desc")) return { value: { expr: expr.value, dir: "desc" }, pos: cur.pos + 1 };
  const asc = optKw(cur, "asc");
  return { value: { expr: expr.value, dir: "asc" }, pos: asc.pos };
};

const FORBIDDEN_JOINS: readonly string[] = Object.freeze(["left", "right", "full", "cross", "natural"]);
const SET_OPS: readonly string[] = Object.freeze(["union", "intersect", "except"]);

export type CteMap = Readonly<Record<string, ProvenSelect>>;
type ProveSubquery = (pos: number, ctes: CteMap) => ParseStep<ProvenSelect>;

const parseSource = (viewId: string, c: Cursor, ctes: CteMap, proveSubquery: ProveSubquery): ParseStep<TableSrc> => {
  if (isTok(c, "punct", "(")) {
    const sub = proveSubquery(adv(c).pos, ctes);
    const alias = parseAlias(expectPunct({ ...c, pos: sub.pos }, ")"));
    return {
      value: {
        alias: alias.value,
        table: null,
        cols: fromEntries(sub.value.cols.map((col) => [col.name, col.type])),
        subProven: true,
        sub: sub.value,
      },
      pos: alias.pos,
    };
  }
  const tbl = eat(c);
  if (tbl.value.kind !== "ident") sqlFail(viewId, "expected table name");
  const cte = ctes[tbl.value.norm];
  if (cte !== undefined) {
    const alias = parseAlias({ ...c, pos: tbl.pos });
    return {
      value: {
        alias: alias.value,
        table: tbl.value.norm,
        cols: fromEntries(cte.cols.map((col) => [col.name, col.type])),
        subProven: true,
      },
      pos: alias.pos,
    };
  }
  const cols = SQL_TABLES[tbl.value.norm];
  if (cols === undefined) sqlFail(viewId, `forbidden or unknown table ${tbl.value.raw}`);
  const alias = parseAlias({ ...c, pos: tbl.pos });
  return { value: { alias: alias.value, table: tbl.value.norm, cols, subProven: false }, pos: alias.pos };
};

const parseJoins = (
  viewId: string,
  first: TableSrc,
  start: Cursor,
  ctes: CteMap,
  proveSubquery: ProveSubquery,
): { readonly sources: readonly TableSrc[]; readonly onExprs: readonly Expr[]; readonly cur: Cursor } => {
  const sources: TableSrc[] = [first];
  const onExprs: Expr[] = [];
  let cur = start;
  while (isKw(cur, "inner") || isKw(cur, "join")) {
    const nextSrc = parseSource(viewId, expectKw({ ...cur, pos: optKw(cur, "inner").pos }, "join"), ctes, proveSubquery);
    sources.push(nextSrc.value);
    const on = parseOr(expectKw({ ...cur, pos: nextSrc.pos }, "on"));
    onExprs.push(on.value);
    cur = { ...cur, pos: on.pos };
  }
  if (FORBIDDEN_JOINS.some((kw) => isKw(cur, kw))) sqlFail(viewId, "only INNER JOIN permitted");
  return { sources, onExprs, cur };
};

const EMPTY_EXPRS: readonly Expr[] = Object.freeze([]);
const EMPTY_ORDER: readonly OrderItem[] = Object.freeze([]);

const parseOptionalExpr = (cur: Cursor, kw: string): { readonly value: Expr | null; readonly pos: number } => {
  const step = isKw(cur, kw) ? parseOr(adv(cur)) : null;
  return { value: step?.value ?? null, pos: step?.pos ?? cur.pos };
};

const parseGroupBy = (cur: Cursor): { readonly value: readonly Expr[]; readonly pos: number } => {
  const step = isKw(cur, "group") ? parseList(expectKw(adv(cur), "by"), parseOr) : null;
  return { value: step?.value ?? EMPTY_EXPRS, pos: step?.pos ?? cur.pos };
};

const parseOrderBy = (cur: Cursor): { readonly value: readonly OrderItem[]; readonly pos: number } => {
  const step = isKw(cur, "order") ? parseList(expectKw(adv(cur), "by"), parseOrderItem) : null;
  return { value: step?.value ?? EMPTY_ORDER, pos: step?.pos ?? cur.pos };
};

const parseLimit = (cur: Cursor): { readonly value: Expr | null; readonly pos: number } => {
  const step = isKw(cur, "limit") ? parsePrimary(adv(cur)) : null;
  return { value: step?.value ?? null, pos: step?.pos ?? cur.pos };
};

const parseWithCtes = (
  viewId: string,
  toks: readonly Tok[],
  startPos: number,
  initialCtes: CteMap,
  proveSubquery: ProveSubquery,
): { readonly ctes: CteMap; readonly ownCtes: CteMap; readonly pos: number } => {
  let cur: Cursor = { viewId, toks, pos: startPos };
  if (!isKw(cur, "with")) return { ctes: initialCtes, ownCtes: {}, pos: cur.pos };
  cur = adv(cur);
  const ctes: Record<string, ProvenSelect> = { ...initialCtes };
  const ownCtes: Record<string, ProvenSelect> = {};
  for (;;) {
    const nameTok = eat(cur);
    if (nameTok.value.kind !== "ident") sqlFail(viewId, "expected CTE name");
    if (Object.hasOwn(ctes, nameTok.value.norm)) sqlFail(viewId, `duplicate CTE ${nameTok.value.raw}`);
    const afterAs = expectPunct(expectKw({ ...cur, pos: nameTok.pos }, "as"), "(");
    const sub = proveSubquery(afterAs.pos, ctes);
    ctes[nameTok.value.norm] = sub.value;
    ownCtes[nameTok.value.norm] = sub.value;
    cur = expectPunct({ ...cur, pos: sub.pos }, ")");
    if (!isTok(cur, "punct", ",")) break;
    cur = adv(cur);
  }
  return { ctes, ownCtes, pos: cur.pos };
};

export function parseSelectAst(
  viewId: string,
  toks: readonly Tok[],
  startPos: number,
  proveSubquery: ProveSubquery,
  initialCtes: CteMap = {},
): ParseStep<SelectAst> & { readonly ctes: CteMap; readonly ownCtes: CteMap } {
  const withClause = parseWithCtes(viewId, toks, startPos, initialCtes, proveSubquery);
  let cur = expectKw({ viewId, toks, pos: withClause.pos }, "select");
  const distinct = optKw(cur, "distinct");
  const projs = parseList({ ...cur, pos: distinct.pos }, parseProjection);
  cur = expectKw({ ...cur, pos: projs.pos }, "from");
  const src0 = parseSource(viewId, cur, withClause.ctes, proveSubquery);
  const joined = parseJoins(viewId, src0.value, { ...cur, pos: src0.pos }, withClause.ctes, proveSubquery);
  cur = joined.cur;
  const where = parseOptionalExpr(cur, "where");
  cur = { ...cur, pos: where.pos };
  const groupBy = parseGroupBy(cur);
  cur = { ...cur, pos: groupBy.pos };
  const having = parseOptionalExpr(cur, "having");
  cur = { ...cur, pos: having.pos };
  const orderBy = parseOrderBy(cur);
  cur = { ...cur, pos: orderBy.pos };
  const limit = parseLimit(cur);
  cur = { ...cur, pos: limit.pos };
  if (SET_OPS.some((kw) => isKw(cur, kw))) sqlFail(viewId, "set operations forbidden");
  return {
    value: {
      distinct: distinct.value,
      projs: projs.value,
      sources: joined.sources,
      onExprs: joined.onExprs,
      where: where.value,
      groupBy: groupBy.value,
      having: having.value,
      orderBy: orderBy.value,
      limit: limit.value,
    },
    pos: cur.pos,
    ctes: withClause.ctes,
    ownCtes: withClause.ownCtes,
  };
}
