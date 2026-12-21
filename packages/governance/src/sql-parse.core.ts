import { hasOwn } from "@capcli/protocol";
import type { ColType, Expr, OrderItem, ParseStep, Proj, ProvenSelect, SelectAst, TableSrc, Tok, TokKind } from "./sql-ast.types";
import { ALLOWED_FUNCS, CLAUSE_KWS, SQL_TABLES, sqlFail } from "./sql-lex.core";

interface Cursor {
  readonly viewId: string;
  readonly toks: readonly Tok[];
  readonly pos: number;
}

const at = (c: Cursor): Tok | undefined => c.toks[c.pos];
const isKw = (c: Cursor, kw: string): boolean => at(c)?.kind === "ident" && at(c)?.norm === kw;
const isTok = (c: Cursor, kind: TokKind, norm: string): boolean => at(c)?.kind === kind && at(c)?.norm === norm;
const adv = (c: Cursor, n = 1): Cursor => ({ ...c, pos: c.pos + n });
const eat = (c: Cursor): ParseStep<Tok> => {
  const t = at(c);
  if (t === undefined) sqlFail(c.viewId, "unexpected end of SQL");
  return { value: t, pos: c.pos + 1 };
};
const expectKw = (c: Cursor, kw: string): Cursor => {
  if (!isKw(c, kw)) sqlFail(c.viewId, `expected ${kw.toUpperCase()}`);
  return adv(c);
};
const expectPunct = (c: Cursor, p: string): Cursor => {
  if (!isTok(c, "punct", p)) sqlFail(c.viewId, `expected '${p}'`);
  return adv(c);
};
const optKw = (c: Cursor, kw: string): ParseStep<boolean> => (isKw(c, kw) ? { value: true, pos: c.pos + 1 } : { value: false, pos: c.pos });

const parseCallArgs = (c: Cursor, fn: string): ParseStep<readonly Expr[]> => {
  let cur = adv(c);
  const args: Expr[] = [];
  if (!isTok(cur, "punct", ")")) {
    if (fn === "count" && isTok(cur, "op", "*")) {
      args.push({ k: "star" });
      cur = adv(cur);
    } else {
      const first = parseOr(cur);
      args.push(first.value);
      cur = { ...cur, pos: first.pos };
    }
    while (isTok(cur, "punct", ",")) {
      const next = parseOr(adv(cur));
      args.push(next.value);
      cur = { ...cur, pos: next.pos };
    }
  }
  return { value: args, pos: expectPunct(cur, ")").pos };
};

const CAST_TYPES: Readonly<Record<string, ColType>> = { integer: "int", int: "int", real: "number", numeric: "number", text: "string" };

const parseCaseExpr = (c: Cursor): ParseStep<Expr> => {
  let cur = c;
  const branches: { readonly when: Expr; readonly then: Expr }[] = [];
  while (isKw(cur, "when")) {
    const whenStep = parseOr(adv(cur));
    const thenStep = parseOr(expectKw({ ...cur, pos: whenStep.pos }, "then"));
    branches.push({ when: whenStep.value, then: thenStep.value });
    cur = { ...cur, pos: thenStep.pos };
  }
  if (branches.length === 0) sqlFail(c.viewId, "CASE requires at least one WHEN branch");
  const elseStep = isKw(cur, "else") ? parseOr(adv(cur)) : null;
  const endCur = expectKw(elseStep !== null ? { ...cur, pos: elseStep.pos } : cur, "end");
  return { value: { k: "case", branches, elseExpr: elseStep?.value ?? null }, pos: endCur.pos };
};

const parseIdentExpr = (c: Cursor, tok: Tok): ParseStep<Expr> => {
  if (tok.norm === "case") return parseCaseExpr(adv(c));
  const after = adv(c);
  if (isTok(after, "punct", "(")) {
    if (tok.norm === "cast") {
      const inner = parseOr(adv(after));
      const afterAs = expectKw({ ...after, pos: inner.pos }, "as");
      const typeTok = eat(afterAs);
      const toType = typeTok.value.kind === "ident" ? CAST_TYPES[typeTok.value.norm] : undefined;
      if (toType === undefined) sqlFail(c.viewId, `forbidden CAST target ${typeTok.value.raw}`);
      return { value: { k: "cast", expr: inner.value, toType }, pos: expectPunct({ ...afterAs, pos: typeTok.pos }, ")").pos };
    }
    if (!hasOwn(ALLOWED_FUNCS, tok.norm)) sqlFail(c.viewId, `forbidden function ${tok.raw}`);
    const args = parseCallArgs(after, tok.norm);
    return { value: { k: "call", name: tok.norm, args: args.value }, pos: args.pos };
  }
  if (isTok(after, "punct", ".")) {
    const col = eat(adv(after));
    if (col.value.kind !== "ident") sqlFail(c.viewId, "expected column name after '.'");
    return { value: { k: "col", tbl: tok.norm, name: col.value.norm }, pos: col.pos };
  }
  return { value: { k: "col", tbl: null, name: tok.norm }, pos: after.pos };
};

const parsePrimary = (c: Cursor): ParseStep<Expr> => {
  const t = at(c);
  if (t === undefined) sqlFail(c.viewId, "expected expression");
  if (t.kind === "punct" && t.norm === "(") {
    const inner = adv(c);
    if (isKw(inner, "select")) sqlFail(c.viewId, "scalar/expression subqueries forbidden");
    const expr = parseOr(inner);
    return { value: { k: "paren", expr: expr.value }, pos: expectPunct({ ...c, pos: expr.pos }, ")").pos };
  }
  if (t.kind === "op" && t.norm === "-") {
    const sub = parsePrimary(adv(c));
    return { value: { k: "neg", expr: sub.value }, pos: sub.pos };
  }
  if (t.kind === "param") return { value: { k: "param", name: t.norm }, pos: c.pos + 1 };
  if (t.kind === "str") return { value: { k: "str", val: t.raw }, pos: c.pos + 1 };
  if (t.kind === "num") return { value: { k: "num", val: Number(t.raw) }, pos: c.pos + 1 };
  if (t.kind === "ident" && t.norm === "null") return { value: { k: "null" }, pos: c.pos + 1 };
  if (t.kind === "ident") return parseIdentExpr(c, t);
  return sqlFail(c.viewId, `unexpected token '${t.raw}'`);
};

const parseLeftAssoc = (c: Cursor, ops: readonly string[], nextFn: (cur: Cursor) => ParseStep<Expr>): ParseStep<Expr> => {
  let step = nextFn(c);
  let cur: Cursor = { ...c, pos: step.pos };
  let left = step.value;
  for (;;) {
    const t = at(cur);
    if (t === undefined || !ops.includes(t.norm) || (t.kind !== "op" && t.kind !== "ident")) break;
    step = nextFn(adv(cur));
    left = { k: "bin", op: t.norm, left, right: step.value };
    cur = { ...cur, pos: step.pos };
  }
  return { value: left, pos: cur.pos };
};

const parseMul = (c: Cursor): ParseStep<Expr> => parseLeftAssoc(c, ["*", "/"], parsePrimary);
const parseAdd = (c: Cursor): ParseStep<Expr> => parseLeftAssoc(c, ["+", "-"], parseMul);
const parseConcat = (c: Cursor): ParseStep<Expr> => parseLeftAssoc(c, ["||"], parseAdd);
const CMP_TOK_OPS: readonly string[] = Object.freeze(["=", "!=", "<>", "<", "<=", ">", ">="]);

const parseInItems = (c: Cursor, left: Expr, negated: boolean): ParseStep<Expr> => {
  let cur = expectPunct(c, "(");
  if (isKw(cur, "select")) sqlFail(c.viewId, "IN subquery forbidden");
  const items: Expr[] = [];
  const first = parseOr(cur);
  items.push(first.value);
  cur = { ...cur, pos: first.pos };
  while (isTok(cur, "punct", ",")) {
    const next = parseOr(adv(cur));
    items.push(next.value);
    cur = { ...cur, pos: next.pos };
  }
  return { value: { k: "in", expr: left, items, negated }, pos: expectPunct(cur, ")").pos };
};

const parseCmp = (c: Cursor): ParseStep<Expr> => {
  const lhs = parseConcat(c);
  let cur: Cursor = { ...c, pos: lhs.pos };
  if (isKw(cur, "is")) {
    const neg = optKw(adv(cur), "not");
    return { value: { k: "is_null", expr: lhs.value, negated: neg.value }, pos: expectKw({ ...cur, pos: neg.pos }, "null").pos };
  }
  const neg = optKw(cur, "not");
  cur = { ...cur, pos: neg.pos };
  if (isKw(cur, "in")) return parseInItems(adv(cur), lhs.value, neg.value);
  if (isKw(cur, "like")) {
    const rhs = parseConcat(adv(cur));
    return { value: { k: "bin", op: neg.value ? "not_like" : "like", left: lhs.value, right: rhs.value }, pos: rhs.pos };
  }
  if (neg.value) sqlFail(c.viewId, "unexpected NOT");
  const opTok = at(cur);
  if (opTok !== undefined && opTok.kind === "op" && CMP_TOK_OPS.includes(opTok.norm)) {
    const rhs = parseConcat(adv(cur));
    return { value: { k: "bin", op: opTok.norm === "<>" ? "!=" : opTok.norm, left: lhs.value, right: rhs.value }, pos: rhs.pos };
  }
  return lhs;
};

const parseNot = (c: Cursor): ParseStep<Expr> => {
  if (!isKw(c, "not")) return parseCmp(c);
  const inner = parseNot(adv(c));
  return { value: { k: "not", expr: inner.value }, pos: inner.pos };
};

const parseAnd = (c: Cursor): ParseStep<Expr> => parseLeftAssoc(c, ["and"], parseNot);
const parseOr = (c: Cursor): ParseStep<Expr> => parseLeftAssoc(c, ["or"], parseAnd);

const parseAlias = (c: Cursor): ParseStep<string | null> => {
  if (isKw(c, "as")) {
    const id = eat(adv(c));
    if (id.value.kind !== "ident") sqlFail(c.viewId, "expected alias identifier");
    return { value: id.value.norm, pos: id.pos };
  }
  const t = at(c);
  if (t !== undefined && t.kind === "ident" && !CLAUSE_KWS.includes(t.norm)) return { value: t.norm, pos: c.pos + 1 };
  return { value: null, pos: c.pos };
};

const defaultAlias = (viewId: string, expr: Expr, idx: number): string => {
  const u = expr.k === "paren" ? expr.expr : expr;
  if (u.k === "col") return u.name;
  return sqlFail(viewId, `projection #${idx + 1} requires explicit AS alias`);
};

const parseList = <T>(c: Cursor, readOne: (cur: Cursor, idx: number) => ParseStep<T>): ParseStep<readonly T[]> => {
  const out: T[] = [];
  let cur = c;
  for (;;) {
    const item = readOne(cur, out.length);
    out.push(item.value);
    cur = { ...cur, pos: item.pos };
    if (!isTok(cur, "punct", ",")) break;
    cur = adv(cur);
  }
  return { value: out, pos: cur.pos };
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

export function parseSelectAst(
  viewId: string,
  toks: readonly Tok[],
  startPos: number,
  proveSubquery: (pos: number) => ParseStep<ProvenSelect>,
): ParseStep<SelectAst> {
  const parseSource = (c: Cursor): ParseStep<TableSrc> => {
    if (isTok(c, "punct", "(")) {
      const sub = proveSubquery(adv(c).pos);
      const alias = parseAlias(expectPunct({ ...c, pos: sub.pos }, ")"));
      return {
        value: {
          alias: alias.value,
          table: null,
          cols: Object.fromEntries(sub.value.cols.map((col) => [col.name, col.type])),
          subProven: true,
        },
        pos: alias.pos,
      };
    }
    const tbl = eat(c);
    if (tbl.value.kind !== "ident") sqlFail(viewId, "expected table name");
    const cols = SQL_TABLES[tbl.value.norm];
    if (cols === undefined) sqlFail(viewId, `forbidden or unknown table ${tbl.value.raw}`);
    const alias = parseAlias({ ...c, pos: tbl.pos });
    return { value: { alias: alias.value, table: tbl.value.norm, cols, subProven: false }, pos: alias.pos };
  };
  let cur = expectKw({ viewId, toks, pos: startPos }, "select");
  const distinct = optKw(cur, "distinct");
  const projs = parseList({ ...cur, pos: distinct.pos }, parseProjection);
  cur = expectKw({ ...cur, pos: projs.pos }, "from");
  const src0 = parseSource(cur);
  const sources: TableSrc[] = [src0.value];
  const onExprs: Expr[] = [];
  cur = { ...cur, pos: src0.pos };
  while (isKw(cur, "inner") || isKw(cur, "join")) {
    const nextSrc = parseSource(expectKw({ ...cur, pos: optKw(cur, "inner").pos }, "join"));
    sources.push(nextSrc.value);
    const on = parseOr(expectKw({ ...cur, pos: nextSrc.pos }, "on"));
    onExprs.push(on.value);
    cur = { ...cur, pos: on.pos };
  }
  if (FORBIDDEN_JOINS.some((kw) => isKw(cur, kw))) sqlFail(viewId, "only INNER JOIN permitted");
  const where = isKw(cur, "where") ? parseOr(adv(cur)) : null;
  cur = where !== null ? { ...cur, pos: where.pos } : cur;
  const groupBy = isKw(cur, "group") ? parseList(expectKw(adv(cur), "by"), parseOr) : { value: [] as readonly Expr[], pos: cur.pos };
  cur = { ...cur, pos: groupBy.pos };
  const having = isKw(cur, "having") ? parseOr(adv(cur)) : null;
  cur = having !== null ? { ...cur, pos: having.pos } : cur;
  const orderBy = isKw(cur, "order")
    ? parseList(expectKw(adv(cur), "by"), parseOrderItem)
    : { value: [] as readonly OrderItem[], pos: cur.pos };
  cur = { ...cur, pos: orderBy.pos };
  const limit = isKw(cur, "limit") ? parsePrimary(adv(cur)) : null;
  cur = limit !== null ? { ...cur, pos: limit.pos } : cur;
  if (SET_OPS.some((kw) => isKw(cur, kw))) sqlFail(viewId, "set operations forbidden");
  return {
    value: {
      distinct: distinct.value,
      projs: projs.value,
      sources,
      onExprs,
      where: where?.value ?? null,
      groupBy: groupBy.value,
      having: having?.value ?? null,
      orderBy: orderBy.value,
      limit: limit?.value ?? null,
    },
    pos: cur.pos,
  };
}
