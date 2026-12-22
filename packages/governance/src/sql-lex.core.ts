import { createCapcliError } from "@capcli/protocol";
import type { Tok } from "./sql-ast.types.js";

const TWO_OPS: readonly string[] = Object.freeze(["<=", ">=", "!=", "<>", "||"]);
const ONE_OPS: readonly string[] = Object.freeze(["=", "<", ">", "+", "-", "*", "/"]);
const PUNCTS: readonly string[] = Object.freeze(["(", ")", ",", "."]);
const UNICODE_SPACE_RE = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]/;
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

function readSymbolTok(viewId: string, sql: string, i: number): { readonly tok: Tok; readonly next: number } | null {
  const ch = sql[i] ?? "";
  const two = sql.slice(i, i + 2);
  if (two === "--" || two === "/*" || two === "*/") sqlFail(viewId, "SQL comments forbidden");
  if (FORBIDDEN_CHARS.includes(ch)) sqlFail(viewId, `forbidden token '${ch}'`);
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
    if (UNICODE_SPACE_RE.test(sql[i] ?? "")) sqlFail(viewId, "unicode whitespace forbidden in view SQL");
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
