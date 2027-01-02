const sqlIdentStart = (ch: string): boolean => /[a-zA-Z_]/.test(ch);
const sqlIdentPart = (ch: string): boolean => /[a-zA-Z0-9_]/.test(ch);

const skipQuoted = (sql: string, start: number): number => {
  let j = start + 1;
  while (j < sql.length) {
    if (sql[j] === "'") {
      if (sql[j + 1] !== "'") return j + 1;
      j += 2;
    } else j += 1;
  }
  return sql.length;
};

const skipComment = (sql: string, start: number): number | null => {
  if (sql[start] === "-" && sql[start + 1] === "-") {
    const eol = sql.indexOf("\n", start);
    return eol === -1 ? sql.length : eol;
  }
  if (sql[start] === "/" && sql[start + 1] === "*") {
    const end = sql.indexOf("*/", start + 2);
    return end === -1 ? sql.length : end + 2;
  }
  return null;
};

const scanSql = (sql: string, onParam: (lowerName: string) => string, strip: boolean): string => {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const commentEnd = skipComment(sql, i);
    if (ch === "'") {
      const end = skipQuoted(sql, i);
      out += strip ? "''" : sql.slice(i, end);
      i = end;
    } else if (commentEnd !== null) {
      if (!strip) out += sql.slice(i, commentEnd);
      i = commentEnd;
    } else if (ch === ":" && sqlIdentStart(sql[i + 1] ?? "")) {
      let j = i + 2;
      while (j < sql.length && sqlIdentPart(sql[j] ?? "")) j += 1;
      out += onParam(sql.slice(i + 1, j).toLowerCase());
      i = j;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
};

export function stripSqlLiteralsAndComments(sql: string): string {
  return scanSql(sql, (name) => `:${name}`, true);
}

const ROOT_ONLY_TABLE_RE = /\bpending_applies\b/i;

export const viewSqlIsRootOnlyCore = (sql: string): boolean => ROOT_ONLY_TABLE_RE.test(stripSqlLiteralsAndComments(sql));

export function rewriteSqlParams(sql: string, replace: (lowerName: string) => string): string {
  return scanSql(sql, replace, false);
}
