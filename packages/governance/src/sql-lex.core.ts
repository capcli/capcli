import { createCapcliError } from "@capcli/protocol";
import type { ColType, Tok } from "./sql-ast.types";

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
export const CLAUSE_KWS: readonly string[] = Object.freeze([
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
export const RESERVED_PARAMS: readonly string[] = Object.freeze(["scope_key", "cursor", "cursor_priority", "limit"]);
export const ROOT_ONLY_TABLES: readonly string[] = Object.freeze(["pending_applies"]);
export const CMP_OPS: readonly string[] = Object.freeze(["=", "!=", "<", "<=", ">", ">=", "like", "not_like"]);

const TWO_OPS: readonly string[] = Object.freeze(["<=", ">=", "!=", "<>", "||"]);
const ONE_OPS: readonly string[] = Object.freeze(["=", "<", ">", "+", "-", "*", "/"]);
const PUNCTS: readonly string[] = Object.freeze(["(", ")", ",", "."]);
const FORBIDDEN_CHARS: readonly string[] = Object.freeze([";", "\0", "`", "[", '"', "?", "@", "$"]);

export function sqlFail(viewId: string, msg: string): never {
  throw createCapcliError("E_VERIFY_VIEW", `view ${viewId}: ${msg}`, "cell");
}

const isIdentStart = (ch: string): boolean => /[a-zA-Z_]/.test(ch);
const isIdentPart = (ch: string): boolean => /[a-zA-Z0-9_]/.test(ch);

function readStringTok(viewId: string, sql: string, start: number): { readonly tok: Tok; readonly next: number } {
  let j = start + 1;
  let val = "";
  while (j < sql.length) {
    const c = sql[j] ?? "";
    if (c === "'") {
      if (sql[j + 1] === "'") {
        val += "'";
        j += 2;
        continue;
      }
      return { tok: { kind: "str", raw: val, norm: val }, next: j + 1 };
    }
    val += c;
    j += 1;
  }
  return sqlFail(viewId, "unterminated string literal");
}

function readWordTok(sql: string, start: number, kind: "param" | "ident"): { readonly tok: Tok; readonly next: number } {
  let j = kind === "param" ? start + 1 : start;
  while (j < sql.length && isIdentPart(sql[j] ?? "")) j += 1;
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
  if (isIdentStart(sql[j] ?? "")) sqlFail(viewId, "invalid numeric literal");
  const raw = sql.slice(start, j);
  return { tok: { kind: "num", raw, norm: raw }, next: j };
}

function readNextToken(viewId: string, sql: string, i: number): { readonly tok: Tok; readonly next: number } {
  const ch = sql[i] ?? "";
  const two = sql.slice(i, i + 2);
  if (two === "--" || two === "/*" || two === "*/") sqlFail(viewId, "SQL comments forbidden");
  if (FORBIDDEN_CHARS.includes(ch)) sqlFail(viewId, `forbidden token '${ch}'`);
  if (TWO_OPS.includes(two)) return { tok: { kind: "op", raw: two, norm: two }, next: i + 2 };
  if (ONE_OPS.includes(ch)) return { tok: { kind: "op", raw: ch, norm: ch }, next: i + 1 };
  if (PUNCTS.includes(ch)) return { tok: { kind: "punct", raw: ch, norm: ch }, next: i + 1 };
  if (ch === "'") return readStringTok(viewId, sql, i);
  if (ch === ":") {
    if (!isIdentStart(sql[i + 1] ?? "")) sqlFail(viewId, "invalid named parameter");
    return readWordTok(sql, i, "param");
  }
  if (/[0-9]/.test(ch)) return readNumberTok(viewId, sql, i);
  if (isIdentStart(ch)) return readWordTok(sql, i, "ident");
  return sqlFail(viewId, `unexpected character '${ch}'`);
}

export function tokenizeSql(viewId: string, sql: string): readonly Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < sql.length) {
    if (/\s/.test(sql[i] ?? "")) {
      i += 1;
      continue;
    }
    if (sql[i] === ";" && sql.slice(i + 1).trim().length === 0) break;
    if (sql.startsWith("-- @", i)) {
      const eol = sql.indexOf("\n", i);
      const line = sql.slice(i, eol === -1 ? sql.length : eol);
      if (!/^-- @(cell|key|priority|optional|fence-cols) [A-Za-z0-9_,]+$/.test(line)) sqlFail(viewId, "SQL comments forbidden");
      i = eol === -1 ? sql.length : eol + 1;
      continue;
    }
    const { tok, next } = readNextToken(viewId, sql, i);
    toks.push(tok);
    i = next;
  }
  return toks;
}
