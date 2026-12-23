import { DiagCode, createCapcliError } from "@capcli/protocol";
import type { ColType, Expr, ProvenSelect, SelectAst, TableSrc } from "./sql-ast.types.js";

const CAST_SQL: Readonly<Record<ColType, string>> = {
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

const quoteStr = (val: string): string => `'${val.replaceAll("'", "''")}'`;

const emitNum = (val: number): string => {
  if (!Number.isFinite(val))
    throw createCapcliError({
      code: DiagCode.E_VERIFY_VIEW,
      remedy: `non-finite numeric literal in proven view SQL: ${val}`,
      culprit: "cell",
    });
  return String(val);
};

const emitLeafExpr = (expr: Expr): string | null => {
  switch (expr.k) {
    case "col":
      return expr.tbl !== null ? `${expr.tbl}.${expr.name}` : expr.name;
    case "param":
      return `:${expr.name.toLowerCase()}`;
    case "str":
      return quoteStr(expr.val);
    case "num":
      return emitNum(expr.val);
    case "null":
      return "NULL";
    case "star":
      return "*";
    default:
      return null;
  }
};

const emitCaseExpr = (expr: Extract<Expr, { readonly k: "case" }>): string => {
  const branches = expr.branches.map((b) => `WHEN ${emitExprCore(b.when)} THEN ${emitExprCore(b.thenExpr)}`).join(" ");
  const elsePart = expr.elseExpr !== null ? ` ELSE ${emitExprCore(expr.elseExpr)}` : "";
  return `(CASE ${branches}${elsePart} END)`;
};

const emitUnaryBinaryExpr = (expr: Expr): string | null => {
  switch (expr.k) {
    case "paren":
      return emitExprCore(expr.expr);
    case "not":
      return `(NOT ${emitExprCore(expr.expr)})`;
    case "neg":
      return `(-${emitExprCore(expr.expr)})`;
    case "bin":
      return `(${emitExprCore(expr.left)} ${BIN_SQL[expr.op] ?? expr.op} ${emitExprCore(expr.right)})`;
    default:
      return null;
  }
};

function emitExprCore(expr: Expr): string {
  const leaf = emitLeafExpr(expr) ?? emitUnaryBinaryExpr(expr);
  if (leaf !== null) return leaf;
  switch (expr.k) {
    case "is_null":
      return `(${emitExprCore(expr.expr)} IS ${expr.negated ? "NOT " : ""}NULL)`;
    case "in":
      return `(${emitExprCore(expr.expr)} ${expr.negated ? "NOT " : ""}IN (${expr.items.map(emitExprCore).join(", ")}))`;
    case "call":
      return `${expr.name}(${expr.args.map(emitExprCore).join(", ")})`;
    case "cast":
      return `CAST(${emitExprCore(expr.expr)} AS ${CAST_SQL[expr.toType]})`;
    case "case":
      return emitCaseExpr(expr);
    default:
      throw createCapcliError({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `unsupported expression in proven view SQL: ${expr.k}`,
        culprit: "cell",
      });
  }
}

const emitSource = (src: TableSrc): string => {
  const alias = src.alias !== null ? ` AS ${src.alias}` : "";
  if (src.sub !== undefined) return `(${emitProvenSelectCore(src.sub)})${alias}`;
  return `${src.table ?? ""}${alias}`;
};

const emitFrom = (ast: SelectAst): string => {
  const first = ast.sources[0];
  if (first === undefined)
    throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: "proven view SQL has no source", culprit: "cell" });
  const joins = ast.sources.slice(1).map((src, i) => {
    const on = ast.onExprs[i];
    return ` JOIN ${emitSource(src)}${on !== undefined ? ` ON ${emitExprCore(on)}` : ""}`;
  });
  return `FROM ${emitSource(first)}${joins.join("")}`;
};

const optClause = (kw: string, expr: Expr | null): string => (expr !== null ? ` ${kw} ${emitExprCore(expr)}` : "");

const listClause = (kw: string, exprs: readonly Expr[]): string => (exprs.length > 0 ? ` ${kw} ${exprs.map(emitExprCore).join(", ")}` : "");

export function emitProvenSelectCore(proven: ProvenSelect): string {
  const ast = proven.ast;
  const cteNames = Object.keys(proven.ctes);
  const withPart =
    cteNames.length > 0
      ? `WITH ${cteNames.map((name) => `${name} AS (${emitProvenSelectCore(proven.ctes[name] ?? proven)})`).join(", ")} `
      : "";
  const projs = ast.projs.map((p) => `${emitExprCore(p.expr)} AS ${p.alias}`).join(", ");
  const order =
    ast.orderBy.length > 0 ? ` ORDER BY ${ast.orderBy.map((o) => `${emitExprCore(o.expr)} ${o.dir.toUpperCase()}`).join(", ")}` : "";
  return (
    `${withPart}SELECT ${ast.distinct ? "DISTINCT " : ""}${projs} ${emitFrom(ast)}` +
    `${optClause("WHERE", ast.where)}${listClause("GROUP BY", ast.groupBy)}${optClause("HAVING", ast.having)}` +
    `${order}${optClause("LIMIT", ast.limit)}`
  );
}
