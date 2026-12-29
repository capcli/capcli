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

interface SqlSegment {
  readonly kind: "literal" | "comment" | "param" | "char";
  readonly text: string;
  readonly name: string;
}

const scanSql = (sql: string): readonly SqlSegment[] => {
  const segments: SqlSegment[] = [];
  let i = 0;
  while (i < sql.length) {
    const commentEnd = skipCommentSql(sql, i);
    const param = matchSqlParamAt(sql, i);
    if (sql[i] === "'") {
      const end = skipQuotedSql(sql, i);
      segments.push({ kind: "literal", text: sql.slice(i, end), name: "" });
      i = end;
    } else if (commentEnd !== null) {
      segments.push({ kind: "comment", text: sql.slice(i, commentEnd), name: "" });
      i = commentEnd;
    } else if (param !== null) {
      segments.push({ kind: "param", text: sql.slice(i, param.next), name: param.name });
      i = param.next;
    } else {
      segments.push({ kind: "char", text: sql[i] ?? "", name: "" });
      i += 1;
    }
  }
  return segments;
};

const strippedSegmentText = (segment: SqlSegment): string => {
  if (segment.kind === "literal") return "''";
  if (segment.kind === "comment") return "";
  return segment.text;
};

export function stripSqlLiteralsAndComments(sql: string): string {
  return scanSql(sql).map(strippedSegmentText).join("");
}

export function sqlParamNames(sql: string): readonly string[] {
  return [...new Set(scanSql(sql).flatMap((segment) => (segment.kind === "param" ? [segment.name.toLowerCase()] : [])))];
}

export function rewriteSqlParams(sql: string, replace: (lowerName: string) => string): string {
  return scanSql(sql)
    .map((segment) => (segment.kind === "param" ? replace(segment.name.toLowerCase()) : segment.text))
    .join("");
}
