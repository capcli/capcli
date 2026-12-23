import { hasOwn } from "@capcli/protocol";
import type { ColType, Expr, ParseStep, Tok, TokKind } from "./sql-ast.types.js";
import { sqlFail } from "./sql-lex.core.js";
import { ALLOWED_FUNCS, CLAUSE_KWS } from "./sql-tables.core.js";

export interface Cursor {
  readonly viewId: string;
  readonly toks: readonly Tok[];
  readonly pos: number;
}

const at = (c: Cursor): Tok | undefined => c.toks[c.pos];
export const isKw = (c: Cursor, kw: string): boolean => at(c)?.kind === "ident" && at(c)?.norm === kw;
export const isTok = (c: Cursor, kind: TokKind, norm: string): boolean => at(c)?.kind === kind && at(c)?.norm === norm;
export const adv = (c: Cursor, n = 1): Cursor => ({ ...c, pos: c.pos + n });
export const eat = (c: Cursor): ParseStep<Tok> => {
  const t = at(c);
  if (t === undefined) sqlFail(c.viewId, "unexpected end of SQL");
  return { value: t, pos: c.pos + 1 };
};
export const expectKw = (c: Cursor, kw: string): Cursor => {
  if (!isKw(c, kw)) sqlFail(c.viewId, `expected ${kw.toUpperCase()}`);
  return adv(c);
};
export const expectPunct = (c: Cursor, p: string): Cursor => {
  if (!isTok(c, "punct", p)) sqlFail(c.viewId, `expected '${p}'`);
  return adv(c);
};
export const optKw = (c: Cursor, kw: string): ParseStep<boolean> =>
  isKw(c, kw) ? { value: true, pos: c.pos + 1 } : { value: false, pos: c.pos };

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
  const branches: { readonly when: Expr; readonly thenExpr: Expr }[] = [];
  while (isKw(cur, "when")) {
    const whenStep = parseOr(adv(cur));
    const thenStep = parseOr(expectKw({ ...cur, pos: whenStep.pos }, "then"));
    branches.push({ when: whenStep.value, thenExpr: thenStep.value });
    cur = { ...cur, pos: thenStep.pos };
  }
  if (branches.length === 0) sqlFail(c.viewId, "CASE requires at least one WHEN branch");
  const elseStep = isKw(cur, "else") ? parseOr(adv(cur)) : null;
  const endCur = expectKw(elseStep !== null ? { ...cur, pos: elseStep.pos } : cur, "end");
  return { value: { k: "case", branches, elseExpr: elseStep?.value ?? null }, pos: endCur.pos };
};

const parseCastExpr = (c: Cursor, after: Cursor): ParseStep<Expr> => {
  const inner = parseOr(adv(after));
  const afterAs = expectKw({ ...after, pos: inner.pos }, "as");
  const typeTok = eat(afterAs);
  const toType = typeTok.value.kind === "ident" ? CAST_TYPES[typeTok.value.norm] : undefined;
  if (toType === undefined) sqlFail(c.viewId, `forbidden CAST target ${typeTok.value.raw}`);
  return { value: { k: "cast", expr: inner.value, toType }, pos: expectPunct({ ...afterAs, pos: typeTok.pos }, ")").pos };
};

const parseCallExpr = (c: Cursor, tok: Tok, after: Cursor): ParseStep<Expr> => {
  if (tok.norm === "cast") return parseCastExpr(c, after);
  if (!hasOwn(ALLOWED_FUNCS, tok.norm)) sqlFail(c.viewId, `forbidden function ${tok.raw}`);
  const args = parseCallArgs(after, tok.norm);
  return { value: { k: "call", name: tok.norm, args: args.value }, pos: args.pos };
};

const parseIdentExpr = (c: Cursor, tok: Tok): ParseStep<Expr> => {
  if (tok.norm === "case") return parseCaseExpr(adv(c));
  const after = adv(c);
  if (isTok(after, "punct", "(")) return parseCallExpr(c, tok, after);
  if (isTok(after, "punct", ".")) {
    const col = eat(adv(after));
    if (col.value.kind !== "ident") sqlFail(c.viewId, "expected column name after '.'");
    return { value: { k: "col", tbl: tok.norm, name: col.value.norm }, pos: col.pos };
  }
  return { value: { k: "col", tbl: null, name: tok.norm }, pos: after.pos };
};

const literalExpr = (t: Tok): Expr | null => {
  if (t.kind === "param") return { k: "param", name: t.norm };
  if (t.kind === "str") return { k: "str", val: t.raw };
  if (t.kind === "num") return { k: "num", val: Number(t.raw) };
  if (t.kind === "ident" && t.norm === "null") return { k: "null" };
  return null;
};

const parseParenExpr = (c: Cursor): ParseStep<Expr> => {
  const inner = adv(c);
  if (isKw(inner, "select")) sqlFail(c.viewId, "scalar/expression subqueries forbidden");
  const expr = parseOr(inner);
  return { value: { k: "paren", expr: expr.value }, pos: expectPunct({ ...c, pos: expr.pos }, ")").pos };
};

export const parsePrimary = (c: Cursor): ParseStep<Expr> => {
  const t = at(c);
  if (t === undefined) sqlFail(c.viewId, "expected expression");
  if (t.kind === "punct" && t.norm === "(") return parseParenExpr(c);
  if (t.kind === "op" && t.norm === "-") {
    const sub = parsePrimary(adv(c));
    return { value: { k: "neg", expr: sub.value }, pos: sub.pos };
  }
  const lit = literalExpr(t);
  if (lit !== null) return { value: lit, pos: c.pos + 1 };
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
export const parseOr = (c: Cursor): ParseStep<Expr> => parseLeftAssoc(c, ["or"], parseAnd);

export const parseAlias = (c: Cursor): ParseStep<string | null> => {
  if (isKw(c, "as")) {
    const id = eat(adv(c));
    if (id.value.kind !== "ident") sqlFail(c.viewId, "expected alias identifier");
    return { value: id.value.norm, pos: id.pos };
  }
  const t = at(c);
  if (t !== undefined && t.kind === "ident" && !CLAUSE_KWS.includes(t.norm)) return { value: t.norm, pos: c.pos + 1 };
  return { value: null, pos: c.pos };
};

export const parseList = <T>(c: Cursor, readOne: (cur: Cursor, idx: number) => ParseStep<T>): ParseStep<readonly T[]> => {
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
