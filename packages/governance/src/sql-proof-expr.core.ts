import type { SchemaMeta, SchemaNode } from "@capcli/protocol";
import type { ColType, Expr, FieldClass } from "./sql-ast.types";
import { IDENTITY_COLS, VOLATILE_COLS } from "./sql-tables.core";

export const unwrap = (e: Expr): Expr => (e.k === "paren" ? unwrap(e.expr) : e);
export const conjuncts = (e: Expr): readonly Expr[] => {
  const u = unwrap(e);
  return u.k === "bin" && u.op === "and" ? [...conjuncts(u.left), ...conjuncts(u.right)] : [u];
};

const sigLeaf = (u: Expr): string | null => {
  if (u.k === "col") return `c:${u.tbl ?? ""}.${u.name}`;
  if (u.k === "param") return `p:${u.name}`;
  if (u.k === "str") return `s:${JSON.stringify(u.val)}`;
  if (u.k === "num") return `n:${u.val}`;
  if (u.k === "null") return "null";
  if (u.k === "star") return "*";
  return null;
};

const sigCaseCall = (u: Expr): string => {
  if (u.k === "case")
    return `case(${u.branches.map((b) => `${exprSig(b.when)}->${exprSig(b.thenExpr)}`).join("|")}:${u.elseExpr ? exprSig(u.elseExpr) : ""})`;
  if (u.k === "call") return `${u.name}(${u.args.map(exprSig).join(",")})`;
  return u.k === "paren" ? exprSig(u.expr) : (sigLeaf(u) ?? "");
};

const sigComposite = (u: Expr): string => {
  if (u.k === "not") return `!(${exprSig(u.expr)})`;
  if (u.k === "neg") return `-(${exprSig(u.expr)})`;
  if (u.k === "bin") return `(${exprSig(u.left)}${u.op}${exprSig(u.right)})`;
  if (u.k === "is_null") return `(${exprSig(u.expr)}is${u.negated ? "n" : ""}null)`;
  if (u.k === "in") return `(${exprSig(u.expr)}${u.negated ? "n" : ""}in[${u.items.map(exprSig).join(",")}])`;
  if (u.k === "cast") return `cast(${exprSig(u.expr)}:${u.toType})`;
  return sigCaseCall(u);
};

export const exprSig = (e: Expr): string => {
  const u = unwrap(e);
  return sigLeaf(u) ?? sigComposite(u);
};

export const isParam = (e: Expr, name: string): boolean => {
  const u = unwrap(e);
  return u.k === "param" && u.name === name;
};
const isScopeCol = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  return u.k === "col" && u.name === "scope_key" && (single ? u.tbl === null || u.tbl === alias : u.tbl === alias);
};
const isWildcardEq = (e: Expr): boolean => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "=") return false;
  const l = unwrap(u.left);
  const r = unwrap(u.right);
  return (isParam(l, "scope_key") && r.k === "str" && r.val === "*") || (isParam(r, "scope_key") && l.k === "str" && l.val === "*");
};
const isScopeEq = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "=") return false;
  return (
    (isScopeCol(u.left, alias, single) && isParam(u.right, "scope_key")) ||
    (isScopeCol(u.right, alias, single) && isParam(u.left, "scope_key"))
  );
};
export const isScopeGuard = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  if (isScopeEq(u, alias, single)) return true;
  return (
    u.k === "bin" &&
    u.op === "or" &&
    ((isWildcardEq(u.left) && isScopeEq(u.right, alias, single)) || (isWildcardEq(u.right) && isScopeEq(u.left, alias, single)))
  );
};

const pickNullParamSide = (
  l: Expr,
  r: Expr,
): { readonly nullSide: Extract<Expr, { readonly k: "is_null" }>; readonly other: Expr } | null => {
  if (l.k === "is_null" && !l.negated && l.expr.k === "param") return { nullSide: l, other: r };
  if (r.k === "is_null" && !r.negated && r.expr.k === "param") return { nullSide: r, other: l };
  return null;
};

const optOtherMatches = (other: Extract<Expr, { readonly k: "bin" }>, paramName: string): boolean => {
  const lu = unwrap(other.left);
  const ru = unwrap(other.right);
  const paramSide = (lu.k === "param" && lu.name === paramName) || (ru.k === "param" && ru.name === paramName);
  return paramSide && (lu.k === "col" || ru.k === "col");
};

export const isOptNullParam = (e: Expr): string | null => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "or") return null;
  const picked = pickNullParamSide(unwrap(u.left), unwrap(u.right));
  if (picked === null || picked.other.k !== "bin" || ["and", "or", "||", "like", "not_like"].includes(picked.other.op)) return null;
  const paramName = picked.nullSide.expr.k === "param" ? picked.nullSide.expr.name : null;
  if (paramName === null) return null;
  return optOtherMatches(picked.other, paramName) ? paramName : null;
};

export const schemaNodeAt = (root: SchemaNode, path: string): SchemaNode | null => {
  let cur: SchemaNode = root;
  for (const seg of path.replace(/^\$\./, "").split(".")) {
    while (cur.kind === "optional" || cur.kind === "nullable") cur = cur.inner;
    if (cur.kind !== "object") return null;
    const next = cur.properties[seg];
    if (next === undefined) return null;
    cur = next;
  }
  while (cur.kind === "optional" || cur.kind === "nullable") cur = cur.inner;
  return cur;
};

const metaFieldClass = (meta: SchemaMeta): FieldClass | null => {
  if (meta.secret) return "secret";
  if (meta.noise) return "noise";
  if (meta.volatile) return "volatile";
  return meta.indexed || meta.refCell !== undefined ? "identity" : null;
};

const litColType = (v: string | number | boolean): ColType => {
  if (typeof v === "boolean") return "boolean";
  return typeof v === "number" ? "number" : "string";
};

export const colTypeOfSchema = (node: SchemaNode): ColType => {
  if (node.kind === "primitive") return node.primitive;
  if (node.kind === "literal") return litColType(node.value);
  if (node.kind === "enum" && node.values[0] !== undefined) return litColType(node.values[0]);
  return "json";
};

export const inferFieldClass = (alias: string, keyCol: string, jsonNode: SchemaNode | null): FieldClass => {
  if (alias === keyCol) return "key";
  if (jsonNode !== null) return metaFieldClass(jsonNode.meta) ?? "semantic";
  if (IDENTITY_COLS.includes(alias)) return "identity";
  return VOLATILE_COLS.includes(alias) ? "volatile" : "semantic";
};
