import { hasOwn } from "@capcli/protocol";
import type { ColType, Expr } from "./sql-ast.types.js";
import { sqlFail } from "./sql-lex.core.js";
import { ALLOWED_FUNCS, CMP_OPS, FUNC_ARITY } from "./sql-tables.core.js";

export interface CheckEnv {
  readonly viewId: string;
  readonly srcMap: ReadonlyMap<string | null, Readonly<Record<string, ColType>>>;
  readonly allCols: Readonly<Record<string, ColType>>;
  readonly single: boolean;
  readonly aliases?: Readonly<Record<string, ColType>> | undefined;
}

const ARITH_OPS: readonly string[] = Object.freeze(["+", "-", "*", "/"]);
const BOOL_OPS: readonly string[] = Object.freeze(["and", "or"]);
const NUM_TYPES: readonly ColType[] = Object.freeze(["int", "number"]);

const isNumType = (t: ColType): boolean => NUM_TYPES.includes(t);

const checkArithType = (viewId: string, op: string, lt: ColType, rt: ColType): ColType | null => {
  if (!ARITH_OPS.includes(op)) return null;
  if (!isNumType(lt) || !isNumType(rt)) sqlFail(viewId, `arithmetic operator '${op}' requires numeric operands`);
  return "number";
};

const checkBoolType = (viewId: string, op: string, lt: ColType, rt: ColType): ColType | null => {
  if (!BOOL_OPS.includes(op)) return null;
  if (lt !== "boolean" || rt !== "boolean") sqlFail(viewId, `logical operator '${op}' requires boolean operands`);
  return "boolean";
};

const checkCmpType = (viewId: string, op: string, lt: ColType, rt: ColType): ColType | null => {
  if (!CMP_OPS.includes(op)) return null;
  if (lt !== "json" && rt !== "json") {
    const numCompat = isNumType(lt) && isNumType(rt);
    if (!numCompat && lt !== rt) sqlFail(viewId, `incompatible operand types '${lt}' ${op} '${rt}'`);
    if ((op === "like" || op === "not_like") && (lt !== "string" || rt !== "string"))
      sqlFail(viewId, `LIKE requires string operands, got '${lt}' and '${rt}'`);
  }
  return "boolean";
};

const checkBinaryType = (viewId: string, op: string, lt: ColType, rt: ColType): ColType =>
  checkArithType(viewId, op, lt, rt) ??
  checkBoolType(viewId, op, lt, rt) ??
  checkCmpType(viewId, op, lt, rt) ??
  (op === "||" ? "string" : lt);

const checkColType = (expr: Extract<Expr, { readonly k: "col" }>, env: CheckEnv): ColType => {
  if (expr.tbl !== null) {
    const tableCols = env.srcMap.get(expr.tbl);
    if (tableCols === undefined) sqlFail(env.viewId, `unknown table alias ${expr.tbl}`);
    const t = tableCols[expr.name];
    return t ?? sqlFail(env.viewId, `unknown column ${expr.tbl}.${expr.name}`);
  }
  const aliasType = env.aliases?.[expr.name];
  if (aliasType !== undefined) return aliasType;
  if (!env.single && [...env.srcMap.values()].filter((cols) => hasOwn(cols, expr.name)).length > 1) {
    sqlFail(env.viewId, `ambiguous column ${expr.name}`);
  }
  const t = env.allCols[expr.name];
  return t ?? sqlFail(env.viewId, `unknown column ${expr.name}`);
};

const checkCallType = (expr: Extract<Expr, { readonly k: "call" }>, env: CheckEnv): ColType => {
  const ret = ALLOWED_FUNCS[expr.name];
  if (ret === undefined) sqlFail(env.viewId, `forbidden function ${expr.name}`);
  const arity = FUNC_ARITY[expr.name];
  if (arity !== undefined && (expr.args.length < arity[0] || expr.args.length > arity[1])) {
    sqlFail(env.viewId, `function ${expr.name} expects ${arity[0]}..${arity[1]} args`);
  }
  if (expr.name === "json_extract") {
    const pathArg = expr.args[1];
    if (pathArg === undefined || pathArg.k !== "str" || !pathArg.val.startsWith("$.")) {
      sqlFail(env.viewId, "json_extract path must be static '$.*' literal");
    }
  }
  const argTypes = expr.args.map((a) => checkExprType(a, env));
  return ret === "arg0" ? (argTypes[0] ?? "json") : ret;
};

const scalarExprType = (expr: Expr): ColType | null => {
  if (expr.k === "null" || expr.k === "param") return "json";
  if (expr.k === "star") return "int";
  if (expr.k === "str") return "string";
  if (expr.k === "num") return Number.isInteger(expr.val) ? "int" : "number";
  return null;
};

const checkNegType = (expr: Extract<Expr, { readonly k: "neg" }>, env: CheckEnv): ColType => {
  if (!isNumType(checkExprType(expr.expr, env))) sqlFail(env.viewId, "unary '-' requires a numeric operand");
  return "number";
};

const checkInType = (expr: Extract<Expr, { readonly k: "in" }>, env: CheckEnv): ColType => {
  checkExprType(expr.expr, env);
  for (const item of expr.items) checkExprType(item, env);
  return "boolean";
};

const wrapperExprType = (expr: Expr, env: CheckEnv): ColType | null => {
  if (expr.k === "paren") return checkExprType(expr.expr, env);
  if (expr.k === "neg") return checkNegType(expr, env);
  if (expr.k === "not" || expr.k === "is_null") {
    checkExprType(expr.expr, env);
    return "boolean";
  }
  if (expr.k === "in") return checkInType(expr, env);
  return null;
};

const checkCaseType = (expr: Extract<Expr, { readonly k: "case" }>, env: CheckEnv): ColType => {
  const branchTypes = expr.branches.map((b) => {
    checkExprType(b.when, env);
    return checkExprType(b.thenExpr, env);
  });
  if (expr.elseExpr !== null) branchTypes.push(checkExprType(expr.elseExpr, env));
  return branchTypes.includes("number") ? "number" : (branchTypes[0] ?? "json");
};

export function checkExprType(expr: Expr, env: CheckEnv): ColType {
  const scalar = scalarExprType(expr);
  if (scalar !== null) return scalar;
  const wrapper = wrapperExprType(expr, env);
  if (wrapper !== null) return wrapper;
  if (expr.k === "bin") return checkBinaryType(env.viewId, expr.op, checkExprType(expr.left, env), checkExprType(expr.right, env));
  if (expr.k === "col") return checkColType(expr, env);
  if (expr.k === "cast") {
    checkExprType(expr.expr, env);
    return expr.toType;
  }
  if (expr.k === "case") return checkCaseType(expr, env);
  if (expr.k === "call") return checkCallType(expr, env);
  return sqlFail(env.viewId, `unsupported expression ${expr.k}`);
}
