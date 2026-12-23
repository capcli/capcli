export const isSqlIdentStart = (ch: string): boolean => /[a-zA-Z_]/.test(ch);
export const isSqlIdentPart = (ch: string): boolean => /[a-zA-Z0-9_]/.test(ch);

export interface SqlStringLiteral {
  readonly value: string;
  readonly next: number;
  readonly terminated: boolean;
}

export function readSqlString(sql: string, start: number): SqlStringLiteral {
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
      return { value: val, next: j + 1, terminated: true };
    }
    val += c;
    j += 1;
  }
  return { value: val, next: sql.length, terminated: false };
}

export const skipQuotedSql = (sql: string, start: number): number => readSqlString(sql, start).next;

export function skipCommentSql(sql: string, start: number): number | null {
  if (sql[start] === "-" && sql[start + 1] === "-") {
    const eol = sql.indexOf("\n", start);
    return eol === -1 ? sql.length : eol;
  }
  if (sql[start] === "/" && sql[start + 1] === "*") {
    const end = sql.indexOf("*/", start + 2);
    return end === -1 ? sql.length : end + 2;
  }
  return null;
}

export function stripSqlLiteralsAndComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const commentEnd = skipCommentSql(sql, i);
    if (sql[i] === "'") {
      out += "''";
      i = skipQuotedSql(sql, i);
    } else if (commentEnd !== null) {
      i = commentEnd;
    } else {
      out += sql[i] ?? "";
      i += 1;
    }
  }
  return out;
}

export interface SqlParamMatch {
  readonly name: string;
  readonly next: number;
}

export function matchSqlParamAt(sql: string, start: number): SqlParamMatch | null {
  if (sql[start] !== ":" || !isSqlIdentStart(sql[start + 1] ?? "")) return null;
  let j = start + 2;
  while (j < sql.length && isSqlIdentPart(sql[j] ?? "")) j += 1;
  return { name: sql.slice(start + 1, j), next: j };
}

export function sqlParamNames(sql: string): readonly string[] {
  const names = new Set<string>();
  let i = 0;
  while (i < sql.length) {
    const commentEnd = skipCommentSql(sql, i);
    if (sql[i] === "'") {
      i = skipQuotedSql(sql, i);
    } else if (commentEnd !== null) {
      i = commentEnd;
    } else {
      const match = matchSqlParamAt(sql, i);
      if (match !== null) {
        names.add(match.name.toLowerCase());
        i = match.next;
      } else {
        i += 1;
      }
    }
  }
  return [...names];
}

export function rewriteSqlParams(sql: string, replace: (lowerName: string) => string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const commentEnd = skipCommentSql(sql, i);
    if (ch === "'") {
      const end = skipQuotedSql(sql, i);
      out += sql.slice(i, end);
      i = end;
    } else if (commentEnd !== null) {
      out += sql.slice(i, commentEnd);
      i = commentEnd;
    } else {
      const match = matchSqlParamAt(sql, i);
      if (match === null) {
        out += ch;
        i += 1;
      } else {
        out += replace(match.name.toLowerCase());
        i = match.next;
      }
    }
  }
  return out;
}
