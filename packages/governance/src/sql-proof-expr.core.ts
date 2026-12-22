import type { SchemaMeta, SchemaNode } from "@capcli/protocol";
import type { ColType, Expr, FieldClass } from "./sql-ast.types.js";
import { IDENTITY_COLS, VOLATILE_COLS } from "./sql-tables.core.js";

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

const isParamSide = (e: Expr, paramName: string): boolean => e.k === "param" && e.name === paramName;
const isColSide = (e: Expr): boolean => e.k === "col" || (e.k === "call" && e.name === "json_extract");

const optOtherMatches = (other: Expr, paramName: string): boolean => {
  const u = unwrap(other);
  if (u.k !== "bin") return false;
  if (u.op === "or") return optOtherMatches(u.left, paramName) || optOtherMatches(u.right, paramName);
  if (["and", "||", "like", "not_like"].includes(u.op)) return false;
  const lu = unwrap(u.left);
  const ru = unwrap(u.right);
  return (isParamSide(lu, paramName) || isParamSide(ru, paramName)) && (isColSide(lu) || isColSide(ru));
};

const orLeaves = (e: Expr): readonly Expr[] => {
  const u = unwrap(e);
  return u.k === "bin" && u.op === "or" ? [...orLeaves(u.left), ...orLeaves(u.right)] : [u];
};

export const isOptNullParam = (e: Expr): string | null => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "or") return null;
  const leaves = orLeaves(u);
  const nullLeaf = leaves.find((leaf) => leaf.k === "is_null" && !leaf.negated && unwrap(leaf.expr).k === "param");
  if (nullLeaf === undefined || nullLeaf.k !== "is_null") return null;
  const paramExpr = unwrap(nullLeaf.expr);
  if (paramExpr.k !== "param") return null;
  const others = leaves.filter((leaf) => leaf !== nullLeaf);
  return others.some((leaf) => optOtherMatches(leaf, paramExpr.name)) ? paramExpr.name : null;
};

export interface SchemaPathLookup {
  readonly node: SchemaNode;
  readonly nullable: boolean;
}

export const schemaLookupAt = (root: SchemaNode, path: string): SchemaPathLookup | null => {
  let cur: SchemaNode = root;
  let nullable = false;
  for (const seg of path.replace(/^\$\./, "").split(".")) {
    while (cur.kind === "optional" || cur.kind === "nullable") {
      nullable = true;
      cur = cur.inner;
    }
    if (cur.kind !== "object") return null;
    const next = cur.properties[seg];
    if (next === undefined) return null;
    cur = next;
  }
  while (cur.kind === "optional" || cur.kind === "nullable") {
    nullable = true;
    cur = cur.inner;
  }
  return { node: cur, nullable };
};

const metaFieldClass = (meta: SchemaMeta): FieldClass | null => {
  if (meta.secret) return "secret";
  if (meta.noise) return "noise";
  if (meta.volatile) return "volatile";
  return meta.indexed || meta.refCell !== undefined ? "identity" : null;
};

const litColType = (v: string | number | boolean): ColType => {
  if (typeof v === "boolean") return "boolean";
  return typeof v === "number" ? (Number.isSafeInteger(v) ? "int" : "number") : "string";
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
