import { DiagCode, type RegistryColumnType, failCore, fromEntries, hasOwn, stripSqlLiteralsAndComments } from "@capcli/protocol";
import type { Expr, OrderItem, ParseStep, Proj, ProvenSelect, SelectAst, TableSrc, Tok } from "./verify.types.js";

const TYPE_OF: Readonly<Record<string, RegistryColumnType>> = { s: "string", i: "int", n: "number", j: "json" };
const tableCols = (spec: string): Readonly<Record<string, RegistryColumnType>> =>
  fromEntries(spec.split(" ").map((pair) => [pair.slice(0, -2), TYPE_OF[pair.slice(-1)] ?? "json"]));

export const SQL_TABLES: Readonly<Record<string, Readonly<Record<string, RegistryColumnType>>>> = {
  cells: tableCols(
    "cell_type:s scope_key:s partition_key:s schema_ver:i state_epoch:i taint:s json_state:j status:s paused_until:i retired_at:i deleted_at:i last_ts:i",
  ),
  journal: tableCols(
    "seq:i turn_id:s signal_id:s corr_id:s target:s cell_type:s partition_key:s scope_key:s permit_id:s audit_meta_json:j input_json:j pre_state_json:j prefetched_json:j ctx_ts:i outcome:s duration_ms:i attempts:i budget_spent:i error_code:s state_diff_json:j effects_json:j logs_json:j ingest_ts:i",
  ),
  signals: tableCols(
    "id:s target:s target_cell:s payload_ref:j permit_id:s root_id:s scope_key:s corr_id:s causation_id:s cancel_key:s deliver_at:i idempotency_key:s priority:s schema_ver:i precondition_json:j taint:s attempts:i leased_until:i status:s audit_meta_json:j",
  ),
  io_outbox: tableCols(
    "id:s signal_id:s resource_id:s op:s scope_key:s permit_id:s req_json:j reply_to:s idempotency_key:s deliver_at:i leased_until:i attempts:i http_status:i error_code:s status:s created_at:i",
  ),
  pending_applies: tableCols("id:s root_id:s bundle_sha256:s base_bundle_sha:s env:s change_class:s proposed_by:s created_at:i status:s"),
};

const FUNC_SPEC: Readonly<Record<string, readonly [RegistryColumnType | "arg0", number, number]>> = {
  count: ["int", 1, 1],
  sum: ["number", 1, 1],
  avg: ["number", 1, 1],
  min: ["arg0", 1, 1],
  max: ["arg0", 1, 1],
  coalesce: ["arg0", 2, 16],
  lower: ["string", 1, 1],
  upper: ["string", 1, 1],
  length: ["int", 1, 1],
  trim: ["string", 1, 1],
  substr: ["string", 2, 3],
  group_concat: ["string", 1, 2],
  json_extract: ["json", 2, 2],
  abs: ["number", 1, 1],
};
export const IDENTITY_COLS: readonly string[] = Object.freeze(
  "scope_key corr_id signal_id permit_id cell_type partition_key root_id causation_id".split(" "),
);
export const VOLATILE_COLS: readonly string[] = Object.freeze(
  "last_ts state_epoch deliver_at paused_until leased_until retired_at deleted_at duration_ms".split(" "),
);
export const ROOT_ONLY_TABLES: readonly string[] = Object.freeze(["pending_applies"]);
const CMP_OPS: readonly string[] = Object.freeze(["=", "!=", "<", "<=", ">", ">=", "like", "not_like"]);
export const WHOLE_JSON_COLS: readonly string[] = Object.freeze(
  "json_state payload_ref req_json input_json pre_state_json audit_meta_json precondition_json".split(" "),
);
const CLAUSE_KWS: readonly string[] = Object.freeze("from where group having order limit inner join on union intersect except".split(" "));

export const failViewCore: (viewId: string, remedy: string) => never = (viewId, remedy) =>
  failCore(DiagCode.E_VERIFY_VIEW, `view ${viewId}: ${remedy}`, "cell");

const TOKEN_RE =
  /\s+|-- @(?:cell|key|priority|optional|fence-cols) [A-Za-z0-9_,]+(?=\n|$)|'(?:[^']|'')*'|(--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\*\/)|:([A-Za-z_][A-Za-z0-9_]*)|(\d+(?:\.\d*)?)|([A-Za-z_][A-Za-z0-9_]*)|(<=|>=|!=|<>|\|\|)|([=<>+\-*/(),.])|(.)/gsy;

export function tokenizeSql(viewId: string, sql: string): readonly Tok[] {
  if (/[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]/.test(sql)) failViewCore(viewId, "unicode whitespace forbidden in view SQL");
  const stripped = stripSqlLiteralsAndComments(sql).replace(/;\s*$/, "");
  const forbidden = stripped.match(/[;`\["?@$]/);
  if (forbidden !== null) failViewCore(viewId, `forbidden token '${forbidden[0]}'`);
  const toks: Tok[] = [];
  let i = 0;
  while (i < sql.length) {
    if (sql[i] === ";" && sql.slice(i + 1).trim().length === 0) break;
    TOKEN_RE.lastIndex = i;
    const m = TOKEN_RE.exec(sql);
    if (m === null) return failViewCore(viewId, `unexpected character '${sql[i] ?? ""}'`);
    const raw = m[0];
    i = TOKEN_RE.lastIndex;
    if (/^\s+$/.test(raw) || raw.startsWith("-- @")) continue;
    if (raw.startsWith("'")) {
      toks.push({ kind: "str", raw: raw.slice(1, -1).replaceAll("''", "'"), norm: raw.slice(1, -1).replaceAll("''", "'") });
    } else if (m[1] !== undefined) failViewCore(viewId, "SQL comments forbidden");
    else if (m[2] !== undefined) toks.push({ kind: "param", raw: m[2], norm: m[2].toLowerCase() });
    else if (m[3] !== undefined) {
      if (/[A-Za-z_]/.test(sql[i] ?? "")) failViewCore(viewId, "invalid numeric literal");
      toks.push({ kind: "num", raw: m[3], norm: m[3] });
    } else if (m[4] !== undefined) toks.push({ kind: "ident", raw: m[4], norm: m[4].toLowerCase() });
    else if (m[5] !== undefined) toks.push({ kind: "op", raw: m[5], norm: m[5] });
    else if (m[6] !== undefined) toks.push({ kind: "(),.".includes(m[6]) ? "punct" : "op", raw: m[6], norm: m[6] });
    else if (raw === "'") failViewCore(viewId, "unterminated string literal");
    else if (raw === ":") failViewCore(viewId, "invalid named parameter");
    else failViewCore(viewId, `forbidden token '${raw}'`);
  }
  return toks;
}

export type CteMap = Readonly<Record<string, ProvenSelect>>;
type ProveSubquery = (pos: number, ctes: CteMap) => { readonly value: ProvenSelect; readonly pos: number };

class Parser {
  pos: number;
  constructor(
    readonly viewId: string,
    readonly toks: readonly Tok[],
    startPos: number,
    readonly proveSubquery: ProveSubquery,
  ) {
    this.pos = startPos;
  }
  at(): Tok | undefined {
    return this.toks[this.pos];
  }
  kw(word: string): boolean {
    const t = this.at();
    return t?.kind === "ident" && t.norm === word;
  }
  tok(kind: Tok["kind"], norm: string): boolean {
    const t = this.at();
    return t?.kind === kind && t.norm === norm;
  }
  eat(): Tok {
    const t = this.at();
    if (t === undefined) return failViewCore(this.viewId, "unexpected end of SQL");
    this.pos += 1;
    return t;
  }
  expectKw(word: string): void {
    if (!this.kw(word)) failViewCore(this.viewId, `expected ${word.toUpperCase()}`);
    this.pos += 1;
  }
  expectPunct(p: string): void {
    if (!this.tok("punct", p)) failViewCore(this.viewId, `expected '${p}'`);
    this.pos += 1;
  }
  optKw(word: string): boolean {
    if (!this.kw(word)) return false;
    this.pos += 1;
    return true;
  }
  list<T>(readOne: (idx: number) => T): readonly T[] {
    const out: T[] = [];
    for (;;) {
      out.push(readOne(out.length));
      if (!this.tok("punct", ",")) return out;
      this.pos += 1;
    }
  }
  or(): Expr {
    return this.leftAssoc(["or"], () => this.and());
  }
  and(): Expr {
    return this.leftAssoc(["and"], () => this.not());
  }
  leftAssoc(ops: readonly string[], next: () => Expr): Expr {
    let left = next();
    for (;;) {
      const t = this.at();
      if (t === undefined || !ops.includes(t.norm) || (t.kind !== "op" && t.kind !== "ident")) return left;
      this.pos += 1;
      left = { k: "bin", op: t.norm, left, right: next() };
    }
  }
  not(): Expr {
    if (!this.optKw("not")) return this.cmp();
    return { k: "not", expr: this.not() };
  }
  cmp(): Expr {
    const lhs = this.concat();
    if (this.optKw("is")) {
      const negated = this.optKw("not");
      this.expectKw("null");
      return { k: "is_null", expr: lhs, negated };
    }
    const negated = this.optKw("not");
    if (this.optKw("in")) {
      this.expectPunct("(");
      if (this.kw("select")) failViewCore(this.viewId, "IN subquery forbidden");
      const items = this.list(() => this.or());
      this.expectPunct(")");
      return { k: "in", expr: lhs, items, negated };
    }
    if (this.optKw("like")) return { k: "bin", op: negated ? "not_like" : "like", left: lhs, right: this.concat() };
    if (negated) failViewCore(this.viewId, "unexpected NOT");
    const t = this.at();
    if (t !== undefined && t.kind === "op" && ["=", "!=", "<>", "<", "<=", ">", ">="].includes(t.norm)) {
      this.pos += 1;
      return { k: "bin", op: t.norm === "<>" ? "!=" : t.norm, left: lhs, right: this.concat() };
    }
    return lhs;
  }
  concat(): Expr {
    return this.leftAssoc(["||"], () => this.add());
  }
  add(): Expr {
    return this.leftAssoc(["+", "-"], () => this.mul());
  }
  mul(): Expr {
    return this.leftAssoc(["*", "/"], () => this.primary());
  }
  primary(): Expr {
    const t = this.at();
    if (t === undefined) return failViewCore(this.viewId, "expected expression");
    if (t.kind === "punct" && t.norm === "(") {
      this.pos += 1;
      if (this.kw("select")) failViewCore(this.viewId, "scalar/expression subqueries forbidden");
      const expr = this.or();
      this.expectPunct(")");
      return { k: "paren", expr };
    }
    if (t.kind === "op" && t.norm === "-") {
      this.pos += 1;
      return { k: "neg", expr: this.primary() };
    }
    this.pos += 1;
    if (t.kind === "param") return { k: "param", name: t.norm };
    if (t.kind === "str") return { k: "str", val: t.raw };
    if (t.kind === "num") return { k: "num", val: Number(t.raw) };
    if (t.kind !== "ident") return failViewCore(this.viewId, `unexpected token '${t.raw}'`);
    if (t.norm === "null") return { k: "null" };
    if (t.norm === "case") return this.caseExpr();
    if (this.tok("punct", "(")) return this.callExpr(t);
    if (this.tok("punct", ".")) {
      this.pos += 1;
      const col = this.eat();
      if (col.kind !== "ident") failViewCore(this.viewId, "expected column name after '.'");
      return { k: "col", tbl: t.norm, name: col.norm };
    }
    return { k: "col", tbl: null, name: t.norm };
  }
  caseExpr(): Expr {
    const branches: { readonly when: Expr; readonly then_expr: Expr }[] = [];
    while (this.optKw("when")) {
      const when = this.or();
      this.expectKw("then");
      branches.push({ when, then_expr: this.or() });
    }
    if (branches.length === 0) failViewCore(this.viewId, "CASE requires at least one WHEN branch");
    const else_expr = this.optKw("else") ? this.or() : null;
    this.expectKw("end");
    return { k: "case", branches, else_expr };
  }
  callExpr(t: Tok): Expr {
    this.expectPunct("(");
    if (t.norm === "cast") {
      const expr = this.or();
      this.expectKw("as");
      const typeTok = this.eat();
      const castTypes: Readonly<Record<string, RegistryColumnType>> = {
        integer: "int",
        int: "int",
        real: "number",
        numeric: "number",
        text: "string",
      };
      const to_type = typeTok.kind === "ident" ? castTypes[typeTok.norm] : undefined;
      if (to_type === undefined) return failViewCore(this.viewId, `forbidden CAST target ${typeTok.raw}`);
      this.expectPunct(")");
      return { k: "cast", expr, to_type };
    }
    if (!hasOwn(FUNC_SPEC, t.norm)) failViewCore(this.viewId, `forbidden function ${t.raw}`);
    const args: Expr[] = [];
    if (!this.tok("punct", ")")) {
      if (t.norm === "count" && this.tok("op", "*")) {
        args.push({ k: "star" });
        this.pos += 1;
      } else args.push(...this.list(() => this.or()));
    }
    this.expectPunct(")");
    return { k: "call", name: t.norm, args };
  }
  alias(): string | null {
    if (this.optKw("as")) {
      const id = this.eat();
      if (id.kind !== "ident") failViewCore(this.viewId, "expected alias identifier");
      return id.norm;
    }
    const t = this.at();
    if (t !== undefined && t.kind === "ident" && !CLAUSE_KWS.includes(t.norm)) {
      this.pos += 1;
      return t.norm;
    }
    return null;
  }
  projection(idx: number): Proj {
    const expr = this.or();
    if (this.optKw("as")) {
      const id = this.eat();
      if (id.kind !== "ident") failViewCore(this.viewId, "expected column alias");
      return { expr, alias: id.norm };
    }
    const u = expr.k === "paren" ? expr.expr : expr;
    if (u.k === "col") return { expr, alias: u.name };
    return failViewCore(this.viewId, `projection #${idx + 1} requires explicit AS alias`);
  }
  parenSubquery(ctes: CteMap): ParseStep<ProvenSelect> {
    this.expectPunct("(");
    const sub = this.proveSubquery(this.pos, ctes);
    this.pos = sub.pos;
    this.expectPunct(")");
    return sub;
  }
  source(ctes: CteMap): TableSrc {
    if (this.tok("punct", "(")) {
      const sub = this.parenSubquery(ctes);
      return {
        kind: "subquery",
        alias: this.alias(),
        cols: fromEntries(sub.value.cols.map((col) => [col.name, col.type])),
        sub: sub.value,
      };
    }
    const tbl = this.eat();
    if (tbl.kind !== "ident") failViewCore(this.viewId, "expected table name");
    const cte = ctes[tbl.norm];
    if (cte !== undefined)
      return {
        kind: "cte",
        alias: this.alias(),
        table: tbl.norm,
        cols: fromEntries(cte.cols.map((col) => [col.name, col.type])),
        sub: cte,
      };
    const cols = SQL_TABLES[tbl.norm];
    if (cols === undefined) return failViewCore(this.viewId, `forbidden or unknown table ${tbl.raw}`);
    return { kind: "table", alias: this.alias(), table: tbl.norm, cols };
  }
  withCtes(initial: CteMap): { readonly ctes: CteMap; readonly ownCtes: CteMap } {
    if (!this.optKw("with")) return { ctes: initial, ownCtes: {} };
    let ctes = initial;
    let ownCtes: CteMap = {};
    for (;;) {
      const nameTok = this.eat();
      if (nameTok.kind !== "ident") failViewCore(this.viewId, "expected CTE name");
      if (Object.hasOwn(ctes, nameTok.norm)) failViewCore(this.viewId, `duplicate CTE ${nameTok.raw}`);
      this.expectKw("as");
      const sub = this.parenSubquery(ctes);
      ctes = { ...ctes, [nameTok.norm]: sub.value };
      ownCtes = { ...ownCtes, [nameTok.norm]: sub.value };
      if (!this.tok("punct", ",")) return { ctes, ownCtes };
      this.pos += 1;
    }
  }
  select(initialCtes: CteMap): { readonly value: SelectAst; readonly ctes: CteMap; readonly ownCtes: CteMap } {
    const { ctes, ownCtes } = this.withCtes(initialCtes);
    this.expectKw("select");
    const distinct = this.optKw("distinct");
    const projs = this.list((idx) => this.projection(idx));
    this.expectKw("from");
    const sources: TableSrc[] = [this.source(ctes)];
    const on_exprs: Expr[] = [];
    while (this.kw("inner") || this.kw("join")) {
      this.optKw("inner");
      this.expectKw("join");
      sources.push(this.source(ctes));
      this.expectKw("on");
      on_exprs.push(this.or());
    }
    if (["left", "right", "full", "cross", "natural"].some((kw) => this.kw(kw))) failViewCore(this.viewId, "only INNER JOIN permitted");
    const where = this.optKw("where") ? this.or() : null;
    let group_by: readonly Expr[] = [];
    if (this.optKw("group")) {
      this.expectKw("by");
      group_by = this.list(() => this.or());
    }
    const having = this.optKw("having") ? this.or() : null;
    let order_by: readonly OrderItem[] = [];
    if (this.optKw("order")) {
      this.expectKw("by");
      order_by = this.list(() => {
        const expr = this.or();
        const dir = this.optKw("desc") ? "desc" : "asc";
        if (dir === "asc") this.optKw("asc");
        return { expr, dir };
      });
    }
    const limit = this.optKw("limit") ? this.primary() : null;
    if (["union", "intersect", "except"].some((kw) => this.kw(kw))) failViewCore(this.viewId, "set operations forbidden");
    return { value: { distinct, projs, sources, on_exprs, where, group_by, having, order_by, limit }, ctes, ownCtes };
  }
}

export function parseSelectAst(
  viewId: string,
  toks: readonly Tok[],
  startPos: number,
  proveSubquery: ProveSubquery,
  initialCtes: CteMap = {},
): { readonly value: SelectAst; readonly pos: number; readonly ctes: CteMap; readonly ownCtes: CteMap } {
  const parser = new Parser(viewId, toks, startPos, proveSubquery);
  const parsed = parser.select(initialCtes);
  return { ...parsed, pos: parser.pos };
}

export const parseViewDirectivesCore = (sqlText: string): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const line of sqlText.split("\n")) {
    const m = /^\s*--\s*@(cell|key|priority|optional|fence-cols)\s+([A-Za-z0-9_,]+)\s*$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) out[m[1]] = m[2];
  }
  return out;
};

export interface CheckEnv {
  readonly view_id: string;
  readonly src_map: ReadonlyMap<string | null, Readonly<Record<string, RegistryColumnType>>>;
  readonly all_cols: Readonly<Record<string, RegistryColumnType>>;
  readonly single: boolean;
  readonly aliases?: Readonly<Record<string, RegistryColumnType>> | undefined;
}

const isNum = (t: RegistryColumnType): boolean => t === "int" || t === "number";

function binaryType(viewId: string, op: string, lt: RegistryColumnType, rt: RegistryColumnType): RegistryColumnType {
  if (["+", "-", "*", "/"].includes(op)) {
    if (!isNum(lt) || !isNum(rt)) failViewCore(viewId, `arithmetic operator '${op}' requires numeric operands`);
    return "number";
  }
  if (op === "and" || op === "or") {
    if (lt !== "boolean" || rt !== "boolean") failViewCore(viewId, `logical operator '${op}' requires boolean operands`);
    return "boolean";
  }
  if (CMP_OPS.includes(op)) {
    if (lt !== "json" && rt !== "json") {
      if (!(isNum(lt) && isNum(rt)) && lt !== rt) failViewCore(viewId, `incompatible operand types '${lt}' ${op} '${rt}'`);
      if ((op === "like" || op === "not_like") && (lt !== "string" || rt !== "string"))
        failViewCore(viewId, `LIKE requires string operands, got '${lt}' and '${rt}'`);
    }
    return "boolean";
  }
  return op === "||" ? "string" : lt;
}

function colType(expr: Extract<Expr, { readonly k: "col" }>, env: CheckEnv): RegistryColumnType {
  if (expr.tbl !== null) {
    const cols = env.src_map.get(expr.tbl);
    if (cols === undefined) return failViewCore(env.view_id, `unknown table alias ${expr.tbl}`);
    const t = cols[expr.name];
    if (t === undefined) return failViewCore(env.view_id, `unknown column ${expr.tbl}.${expr.name}`);
    return t;
  }
  const alias = env.aliases?.[expr.name];
  if (alias !== undefined) return alias;
  if (!env.single && [...env.src_map.values()].filter((cols) => hasOwn(cols, expr.name)).length > 1)
    failViewCore(env.view_id, `ambiguous column ${expr.name}`);
  const t = env.all_cols[expr.name];
  if (t === undefined) return failViewCore(env.view_id, `unknown column ${expr.name}`);
  return t;
}

function callType(expr: Extract<Expr, { readonly k: "call" }>, env: CheckEnv): RegistryColumnType {
  const spec = FUNC_SPEC[expr.name];
  if (spec === undefined) return failViewCore(env.view_id, `forbidden function ${expr.name}`);
  if (expr.args.length < spec[1] || expr.args.length > spec[2])
    failViewCore(env.view_id, `function ${expr.name} expects ${spec[1]}..${spec[2]} args`);
  if (expr.name === "json_extract") {
    const path = expr.args[1];
    if (path === undefined || path.k !== "str" || !path.val.startsWith("$."))
      failViewCore(env.view_id, "json_extract path must be static '$.*' literal");
  }
  const argTypes = expr.args.map((arg) => checkExprType(arg, env));
  return spec[0] === "arg0" ? (argTypes[0] ?? "json") : spec[0];
}

export function checkExprType(expr: Expr, env: CheckEnv): RegistryColumnType {
  switch (expr.k) {
    case "null":
    case "param":
      return "json";
    case "star":
      return "int";
    case "str":
      return "string";
    case "num":
      return Number.isInteger(expr.val) ? "int" : "number";
    case "paren":
      return checkExprType(expr.expr, env);
    case "neg":
      if (!isNum(checkExprType(expr.expr, env))) failViewCore(env.view_id, "unary '-' requires a numeric operand");
      return "number";
    case "not":
    case "is_null":
      checkExprType(expr.expr, env);
      return "boolean";
    case "in":
      checkExprType(expr.expr, env);
      for (const item of expr.items) checkExprType(item, env);
      return "boolean";
    case "bin":
      return binaryType(env.view_id, expr.op, checkExprType(expr.left, env), checkExprType(expr.right, env));
    case "col":
      return colType(expr, env);
    case "cast":
      checkExprType(expr.expr, env);
      return expr.to_type;
    case "case": {
      const types = expr.branches.map((branch) => {
        checkExprType(branch.when, env);
        return checkExprType(branch.then_expr, env);
      });
      if (expr.else_expr !== null) types.push(checkExprType(expr.else_expr, env));
      return types.includes("number") ? "number" : (types[0] ?? "json");
    }
    case "call":
      return callType(expr, env);
  }
}

const CAST_SQL: Readonly<Record<RegistryColumnType, string>> = {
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

export function emitSqlExprCore(expr: Expr): string {
  switch (expr.k) {
    case "col":
      return expr.tbl !== null ? `${expr.tbl}.${expr.name}` : expr.name;
    case "param":
      return `:${expr.name.toLowerCase()}`;
    case "str":
      return `'${expr.val.replaceAll("'", "''")}'`;
    case "num":
      if (!Number.isFinite(expr.val))
        failCore(DiagCode.E_VERIFY_VIEW, `non-finite numeric literal in proven view SQL: ${expr.val}`, "cell");
      return String(expr.val);
    case "null":
      return "NULL";
    case "star":
      return "*";
    case "paren":
      return emitSqlExprCore(expr.expr);
    case "not":
      return `(NOT ${emitSqlExprCore(expr.expr)})`;
    case "neg":
      return `(-${emitSqlExprCore(expr.expr)})`;
    case "bin":
      return `(${emitSqlExprCore(expr.left)} ${BIN_SQL[expr.op] ?? expr.op} ${emitSqlExprCore(expr.right)})`;
    case "is_null":
      return `(${emitSqlExprCore(expr.expr)} IS ${expr.negated ? "NOT " : ""}NULL)`;
    case "in":
      return `(${emitSqlExprCore(expr.expr)} ${expr.negated ? "NOT " : ""}IN (${expr.items.map(emitSqlExprCore).join(", ")}))`;
    case "call":
      return `${expr.name}(${expr.args.map(emitSqlExprCore).join(", ")})`;
    case "cast":
      return `CAST(${emitSqlExprCore(expr.expr)} AS ${CAST_SQL[expr.to_type]})`;
    case "case": {
      const branches = expr.branches.map((b) => `WHEN ${emitSqlExprCore(b.when)} THEN ${emitSqlExprCore(b.then_expr)}`).join(" ");
      return `(CASE ${branches}${expr.else_expr !== null ? ` ELSE ${emitSqlExprCore(expr.else_expr)}` : ""} END)`;
    }
  }
}
