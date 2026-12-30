import { DiagCode, createCapcliError, fromEntries, hasOwn, isSqlIdentPart, isSqlIdentStart, readSqlString } from "@capcli/protocol";
import type { ColType, Expr, OrderItem, ParseStep, Proj, ProvenSelect, SelectAst, TableSrc, Tok, TokKind } from "./sql-ast.types.js";

export const SQL_TABLES: Readonly<Record<string, Readonly<Record<string, ColType>>>> = {
  cells: {
    cell_type: "string",
    scope_key: "string",
    partition_key: "string",
    schema_ver: "int",
    state_epoch: "int",
    taint: "string",
    json_state: "json",
    status: "string",
    paused_until: "int",
    retired_at: "int",
    deleted_at: "int",
    last_ts: "int",
  },
  journal: {
    seq: "int",
    turn_id: "string",
    signal_id: "string",
    corr_id: "string",
    target: "string",
    cell_type: "string",
    partition_key: "string",
    scope_key: "string",
    permit_id: "string",
    audit_meta_json: "json",
    input_json: "json",
    pre_state_json: "json",
    prefetched_json: "json",
    ctx_ts: "int",
    outcome: "string",
    duration_ms: "int",
    attempts: "int",
    budget_spent: "int",
    error_code: "string",
    state_diff_json: "json",
    effects_json: "json",
    logs_json: "json",
    ingest_ts: "int",
  },
  signals: {
    id: "string",
    target: "string",
    target_cell: "string",
    payload_ref: "json",
    permit_id: "string",
    root_id: "string",
    scope_key: "string",
    corr_id: "string",
    causation_id: "string",
    cancel_key: "string",
    deliver_at: "int",
    idempotency_key: "string",
    priority: "string",
    schema_ver: "int",
    precondition_json: "json",
    taint: "string",
    attempts: "int",
    leased_until: "int",
    status: "string",
    audit_meta_json: "json",
  },
  io_outbox: {
    id: "string",
    signal_id: "string",
    resource_id: "string",
    op: "string",
    scope_key: "string",
    permit_id: "string",
    req_json: "json",
    reply_to: "string",
    idempotency_key: "string",
    deliver_at: "int",
    leased_until: "int",
    attempts: "int",
    http_status: "int",
    error_code: "string",
    status: "string",
    created_at: "int",
  },
  pending_applies: {
    id: "string",
    root_id: "string",
    bundle_sha256: "string",
    base_bundle_sha: "string",
    env: "string",
    change_class: "string",
    proposed_by: "string",
    created_at: "int",
    status: "string",
  },
};

export const ALLOWED_FUNCS: Readonly<Record<string, ColType | "arg0">> = {
  count: "int",
  sum: "number",
  avg: "number",
  min: "arg0",
  max: "arg0",
  coalesce: "arg0",
  lower: "string",
  upper: "string",
  length: "int",
  trim: "string",
  substr: "string",
  group_concat: "string",
  json_extract: "json",
  abs: "number",
};

export const FUNC_ARITY: Readonly<Record<string, readonly [number, number]>> = {
  count: [1, 1],
  sum: [1, 1],
  avg: [1, 1],
  min: [1, 1],
  max: [1, 1],
  coalesce: [2, 16],
  lower: [1, 1],
  upper: [1, 1],
  length: [1, 1],
  trim: [1, 1],
  substr: [2, 3],
  group_concat: [1, 2],
  json_extract: [2, 2],
  abs: [1, 1],
};

export const IDENTITY_COLS: readonly string[] = Object.freeze([
  "scope_key",
  "corr_id",
  "signal_id",
  "permit_id",
  "cell_type",
  "partition_key",
  "root_id",
  "causation_id",
]);
export const VOLATILE_COLS: readonly string[] = Object.freeze([
  "last_ts",
  "state_epoch",
  "deliver_at",
  "paused_until",
  "leased_until",
  "retired_at",
  "deleted_at",
  "duration_ms",
]);
const CLAUSE_KWS: readonly string[] = Object.freeze([
  "from",
  "where",
  "group",
  "having",
  "order",
  "limit",
  "inner",
  "join",
  "on",
  "union",
  "intersect",
  "except",
]);
export const ROOT_ONLY_TABLES: readonly string[] = Object.freeze(["pending_applies"]);
export const CMP_OPS: readonly string[] = Object.freeze(["=", "!=", "<", "<=", ">", ">=", "like", "not_like"]);
export const WHOLE_JSON_COLS: readonly string[] = Object.freeze([
  "json_state",
  "payload_ref",
  "req_json",
  "input_json",
  "pre_state_json",
  "audit_meta_json",
  "precondition_json",
]);

const TWO_OPS: readonly string[] = Object.freeze(["<=", ">=", "!=", "<>", "||"]);
const ONE_OPS: readonly string[] = Object.freeze(["=", "<", ">", "+", "-", "*", "/"]);
const PUNCTS: readonly string[] = Object.freeze(["(", ")", ",", "."]);
const UNICODE_SPACE_RE = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]/;
const FORBIDDEN_CHARS: readonly string[] = Object.freeze([";", "\0", "`", "[", '"', "?", "@", "$"]);

function readStringTok(viewId: string, sql: string, start: number): { readonly tok: Tok; readonly next: number } {
  const lit = readSqlString(sql, start);
  if (!lit.terminated)
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: unterminated string literal`, culprit: "cell" });
  return { tok: { kind: "str", raw: lit.value, norm: lit.value }, next: lit.next };
}

function readWordTok(sql: string, start: number, kind: "param" | "ident"): { readonly tok: Tok; readonly next: number } {
  let j = kind === "param" ? start + 1 : start;
  while (j < sql.length && isSqlIdentPart(sql[j] ?? "")) j += 1;
  const raw = kind === "param" ? sql.slice(start + 1, j) : sql.slice(start, j);
  return { tok: { kind, raw, norm: raw.toLowerCase() }, next: j };
}

function readNumberTok(viewId: string, sql: string, start: number): { readonly tok: Tok; readonly next: number } {
  let j = start;
  while (j < sql.length && /[0-9]/.test(sql[j] ?? "")) j += 1;
  if (sql[j] === ".") {
    j += 1;
    while (j < sql.length && /[0-9]/.test(sql[j] ?? "")) j += 1;
  }
  if (isSqlIdentStart(sql[j] ?? ""))
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: invalid numeric literal`, culprit: "cell" });
  const raw = sql.slice(start, j);
  return { tok: { kind: "num", raw, norm: raw }, next: j };
}

function readSymbolTok(viewId: string, sql: string, i: number): { readonly tok: Tok; readonly next: number } | null {
  const ch = sql[i] ?? "";
  const two = sql.slice(i, i + 2);
  if (two === "--" || two === "/*" || two === "*/")
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: SQL comments forbidden`, culprit: "cell" });
  if (FORBIDDEN_CHARS.includes(ch))
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: forbidden token '${ch}'`, culprit: "cell" });
  if (TWO_OPS.includes(two)) return { tok: { kind: "op", raw: two, norm: two }, next: i + 2 };
  if (ONE_OPS.includes(ch)) return { tok: { kind: "op", raw: ch, norm: ch }, next: i + 1 };
  if (PUNCTS.includes(ch)) return { tok: { kind: "punct", raw: ch, norm: ch }, next: i + 1 };
  return null;
}

function readNextToken(viewId: string, sql: string, i: number): { readonly tok: Tok; readonly next: number } {
  const ch = sql[i] ?? "";
  const symbol = readSymbolTok(viewId, sql, i);
  if (symbol !== null) return symbol;
  if (ch === "'") return readStringTok(viewId, sql, i);
  if (ch === ":") {
    if (!isSqlIdentStart(sql[i + 1] ?? ""))
      throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: invalid named parameter`, culprit: "cell" });
    return readWordTok(sql, i, "param");
  }
  if (/[0-9]/.test(ch)) return readNumberTok(viewId, sql, i);
  if (isSqlIdentStart(ch)) return readWordTok(sql, i, "ident");
  throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: unexpected character '${ch}'`, culprit: "cell" });
}

export function tokenizeSql(viewId: string, sql: string): readonly Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < sql.length) {
    if (UNICODE_SPACE_RE.test(sql[i] ?? ""))
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: unicode whitespace forbidden in view SQL`,
        culprit: "cell",
      });
    if (/\s/.test(sql[i] ?? "")) {
      i += 1;
      continue;
    }
    if (sql[i] === ";" && sql.slice(i + 1).trim().length === 0) break;
    if (sql.startsWith("-- @", i)) {
      const eol = sql.indexOf("\n", i);
      const line = sql.slice(i, eol === -1 ? sql.length : eol);
      if (!/^-- @(cell|key|priority|optional|fence-cols) [A-Za-z0-9_,]+$/.test(line))
        throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: SQL comments forbidden`, culprit: "cell" });
      i = eol === -1 ? sql.length : eol + 1;
      continue;
    }
    const { tok, next } = readNextToken(viewId, sql, i);
    toks.push(tok);
    i = next;
  }
  return toks;
}

interface Cursor {
  readonly viewId: string;
  readonly toks: readonly Tok[];
  readonly pos: number;
}

const at = (c: Cursor): Tok | undefined => c.toks[c.pos];
const isKw = (c: Cursor, kw: string): boolean => at(c)?.kind === "ident" && at(c)?.norm === kw;
const isTok = (c: Cursor, kind: TokKind, norm: string): boolean => at(c)?.kind === kind && at(c)?.norm === norm;
const adv = (c: Cursor, n = 1): Cursor => ({ ...c, pos: c.pos + n });
const requireTok = (c: Cursor, expected: string): Tok => {
  const t = at(c);
  if (t === undefined) throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${c.viewId}: ${expected}`, culprit: "cell" });
  return t;
};

const eat = (c: Cursor): ParseStep<Tok> => {
  const t = requireTok(c, "unexpected end of SQL");
  return { value: t, pos: c.pos + 1 };
};
const expectKw = (c: Cursor, kw: string): Cursor => {
  if (!isKw(c, kw))
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${c.viewId}: expected ${kw.toUpperCase()}`, culprit: "cell" });
  return adv(c);
};
const expectPunct = (c: Cursor, p: string): Cursor => {
  if (!isTok(c, "punct", p))
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${c.viewId}: expected '${p}'`, culprit: "cell" });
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
  const branches: { readonly when: Expr; readonly thenExpr: Expr }[] = [];
  while (isKw(cur, "when")) {
    const whenStep = parseOr(adv(cur));
    const thenStep = parseOr(expectKw({ ...cur, pos: whenStep.pos }, "then"));
    branches.push({ when: whenStep.value, thenExpr: thenStep.value });
    cur = { ...cur, pos: thenStep.pos };
  }
  if (branches.length === 0)
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `view ${c.viewId}: CASE requires at least one WHEN branch`,
      culprit: "cell",
    });
  const elseStep = isKw(cur, "else") ? parseOr(adv(cur)) : null;
  const endCur = expectKw(elseStep !== null ? { ...cur, pos: elseStep.pos } : cur, "end");
  return { value: { k: "case", branches, elseExpr: elseStep?.value ?? null }, pos: endCur.pos };
};

const parseCastExpr = (c: Cursor, after: Cursor): ParseStep<Expr> => {
  const inner = parseOr(adv(after));
  const afterAs = expectKw({ ...after, pos: inner.pos }, "as");
  const typeTok = eat(afterAs);
  const toType = typeTok.value.kind === "ident" ? CAST_TYPES[typeTok.value.norm] : undefined;
  if (toType === undefined)
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `view ${c.viewId}: forbidden CAST target ${typeTok.value.raw}`,
      culprit: "cell",
    });
  return { value: { k: "cast", expr: inner.value, toType }, pos: expectPunct({ ...afterAs, pos: typeTok.pos }, ")").pos };
};

const parseCallExpr = (c: Cursor, tok: Tok, after: Cursor): ParseStep<Expr> => {
  if (tok.norm === "cast") return parseCastExpr(c, after);
  if (!hasOwn(ALLOWED_FUNCS, tok.norm))
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${c.viewId}: forbidden function ${tok.raw}`, culprit: "cell" });
  const args = parseCallArgs(after, tok.norm);
  return { value: { k: "call", name: tok.norm, args: args.value }, pos: args.pos };
};

const parseIdentExpr = (c: Cursor, tok: Tok): ParseStep<Expr> => {
  if (tok.norm === "case") return parseCaseExpr(adv(c));
  const after = adv(c);
  if (isTok(after, "punct", "(")) return parseCallExpr(c, tok, after);
  if (isTok(after, "punct", ".")) {
    const col = eat(adv(after));
    if (col.value.kind !== "ident")
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${c.viewId}: expected column name after '.'`,
        culprit: "cell",
      });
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
  if (isKw(inner, "select"))
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `view ${c.viewId}: scalar/expression subqueries forbidden`,
      culprit: "cell",
    });
  const expr = parseOr(inner);
  return { value: { k: "paren", expr: expr.value }, pos: expectPunct({ ...c, pos: expr.pos }, ")").pos };
};

const parsePrimary = (c: Cursor): ParseStep<Expr> => {
  const t = requireTok(c, "expected expression");
  if (t.kind === "punct" && t.norm === "(") return parseParenExpr(c);
  if (t.kind === "op" && t.norm === "-") {
    const sub = parsePrimary(adv(c));
    return { value: { k: "neg", expr: sub.value }, pos: sub.pos };
  }
  const lit = literalExpr(t);
  if (lit !== null) return { value: lit, pos: c.pos + 1 };
  if (t.kind === "ident") return parseIdentExpr(c, t);
  throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${c.viewId}: unexpected token '${t.raw}'`, culprit: "cell" });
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
  const cur = expectPunct(c, "(");
  if (isKw(cur, "select"))
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${c.viewId}: IN subquery forbidden`, culprit: "cell" });
  const items = parseList(cur, parseOr);
  return { value: { k: "in", expr: left, items: items.value, negated }, pos: expectPunct({ ...cur, pos: items.pos }, ")").pos };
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
  if (neg.value) throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${c.viewId}: unexpected NOT`, culprit: "cell" });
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
    if (id.value.kind !== "ident")
      throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${c.viewId}: expected alias identifier`, culprit: "cell" });
    return { value: id.value.norm, pos: id.pos };
  }
  const t = at(c);
  if (t !== undefined && t.kind === "ident" && !CLAUSE_KWS.includes(t.norm)) return { value: t.norm, pos: c.pos + 1 };
  return { value: null, pos: c.pos };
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

const defaultAlias = (viewId: string, expr: Expr, idx: number): string => {
  const u = expr.k === "paren" ? expr.expr : expr;
  if (u.k === "col") return u.name;
  throw createCapcliError({
    code: DiagCode.E_VERIFY_VIEW,
    remedy: `view ${viewId}: projection #${idx + 1} requires explicit AS alias`,
    culprit: "cell",
  });
};

const parseExprCursor = (c: Cursor): { readonly expr: ParseStep<Expr>; readonly cur: Cursor } => {
  const expr = parseOr(c);
  return { expr, cur: { ...c, pos: expr.pos } };
};

const parseProjection = (c: Cursor, idx: number): ParseStep<Proj> => {
  const { expr, cur } = parseExprCursor(c);
  if (isKw(cur, "as")) {
    const id = eat(adv(cur));
    if (id.value.kind !== "ident")
      throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${c.viewId}: expected column alias`, culprit: "cell" });
    return { value: { expr: expr.value, alias: id.value.norm }, pos: id.pos };
  }
  return { value: { expr: expr.value, alias: defaultAlias(c.viewId, expr.value, idx) }, pos: cur.pos };
};

const parseOrderItem = (c: Cursor): ParseStep<OrderItem> => {
  const { expr, cur } = parseExprCursor(c);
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
        kind: "subquery",
        alias: alias.value,
        cols: fromEntries(sub.value.cols.map((col) => [col.name, col.type])),
        sub: sub.value,
      },
      pos: alias.pos,
    };
  }
  const tbl = eat(c);
  if (tbl.value.kind !== "ident")
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: expected table name`, culprit: "cell" });
  const cte = ctes[tbl.value.norm];
  if (cte !== undefined) {
    const alias = parseAlias({ ...c, pos: tbl.pos });
    return {
      value: {
        kind: "cte",
        alias: alias.value,
        table: tbl.value.norm,
        cols: fromEntries(cte.cols.map((col) => [col.name, col.type])),
        sub: cte,
      },
      pos: alias.pos,
    };
  }
  const cols = SQL_TABLES[tbl.value.norm];
  if (cols === undefined)
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `view ${viewId}: forbidden or unknown table ${tbl.value.raw}`,
      culprit: "cell",
    });
  const alias = parseAlias({ ...c, pos: tbl.pos });
  return { value: { kind: "table", alias: alias.value, table: tbl.value.norm, cols }, pos: alias.pos };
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
  if (FORBIDDEN_JOINS.some((kw) => isKw(cur, kw)))
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: only INNER JOIN permitted`, culprit: "cell" });
  return { sources, onExprs, cur };
};

const EMPTY_EXPRS: readonly Expr[] = Object.freeze([]);
const EMPTY_ORDER: readonly OrderItem[] = Object.freeze([]);

const optionalStep = <T>(cur: Cursor, kw: string, read: (next: Cursor) => ParseStep<T>, empty: T): ParseStep<T> => {
  const step = isKw(cur, kw) ? read(adv(cur)) : null;
  return { value: step?.value ?? empty, pos: step?.pos ?? cur.pos };
};

const parseOptionalExpr = (cur: Cursor, kw: string): ParseStep<Expr | null> => optionalStep(cur, kw, parseOr, null);

const parseGroupBy = (cur: Cursor): ParseStep<readonly Expr[]> =>
  optionalStep(cur, "group", (next) => parseList(expectKw(next, "by"), parseOr), EMPTY_EXPRS);

const parseOrderBy = (cur: Cursor): ParseStep<readonly OrderItem[]> =>
  optionalStep(cur, "order", (next) => parseList(expectKw(next, "by"), parseOrderItem), EMPTY_ORDER);

const parseLimit = (cur: Cursor): ParseStep<Expr | null> => optionalStep(cur, "limit", parsePrimary, null);

const parseWithCtes = (
  viewId: string,
  toks: readonly Tok[],
  startPos: number,
  initialCtes: CteMap,
  proveSubquery: ProveSubquery,
): { readonly ctes: CteMap; readonly ownCtes: CteMap; readonly pos: number } => {
  const cur: Cursor = { viewId, toks, pos: startPos };
  if (!isKw(cur, "with")) return { ctes: initialCtes, ownCtes: {}, pos: cur.pos };
  const readCtes = (
    itemCur: Cursor,
    ctes: CteMap,
    ownCtes: CteMap,
  ): { readonly ctes: CteMap; readonly ownCtes: CteMap; readonly pos: number } => {
    const nameTok = eat(itemCur);
    if (nameTok.value.kind !== "ident")
      throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: expected CTE name`, culprit: "cell" });
    if (Object.hasOwn(ctes, nameTok.value.norm))
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `view ${viewId}: duplicate CTE ${nameTok.value.raw}`,
        culprit: "cell",
      });
    const afterAs = expectPunct(expectKw({ ...itemCur, pos: nameTok.pos }, "as"), "(");
    const sub = proveSubquery(afterAs.pos, ctes);
    const nextCtes = { ...ctes, [nameTok.value.norm]: sub.value };
    const nextOwn = { ...ownCtes, [nameTok.value.norm]: sub.value };
    const after = expectPunct({ ...itemCur, pos: sub.pos }, ")");
    return isTok(after, "punct", ",") ? readCtes(adv(after), nextCtes, nextOwn) : { ctes: nextCtes, ownCtes: nextOwn, pos: after.pos };
  };
  return readCtes(adv(cur), initialCtes, {});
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
  if (SET_OPS.some((kw) => isKw(cur, kw)))
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: `view ${viewId}: set operations forbidden`, culprit: "cell" });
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

export const parseViewDirectivesCore = (sqlText: string): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const line of sqlText.split("\n")) {
    const m = /^\s*--\s*@(cell|key|priority|optional|fence-cols)\s+([A-Za-z0-9_,]+)\s*$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) out[m[1]] = m[2];
  }
  return out;
};
