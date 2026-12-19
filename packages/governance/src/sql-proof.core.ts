import {
  type RegistryViewColumn,
  type RegistryViewEntry,
  type SchemaMeta,
  type SchemaNode,
  assertEntityId,
  cmpLex,
  createCapcliError,
  hasOwn,
} from "@capcli/protocol";

type ColType = RegistryViewColumn["type"];
type FieldClass = RegistryViewColumn["field_class"];
type TokKind = "ident" | "param" | "str" | "num" | "op" | "punct";
interface Tok {
  readonly kind: TokKind;
  readonly raw: string;
  readonly norm: string;
}

type Expr =
  | { readonly k: "col"; readonly tbl: string | null; readonly name: string }
  | { readonly k: "param"; readonly name: string }
  | { readonly k: "str"; readonly val: string }
  | { readonly k: "num"; readonly val: number }
  | { readonly k: "null" }
  | { readonly k: "star" }
  | { readonly k: "paren"; readonly expr: Expr }
  | { readonly k: "not"; readonly expr: Expr }
  | { readonly k: "neg"; readonly expr: Expr }
  | { readonly k: "bin"; readonly op: string; readonly left: Expr; readonly right: Expr }
  | { readonly k: "is_null"; readonly expr: Expr; readonly negated: boolean }
  | { readonly k: "in"; readonly expr: Expr; readonly items: readonly Expr[]; readonly negated: boolean }
  | { readonly k: "call"; readonly name: string; readonly args: readonly Expr[] };

interface Proj {
  readonly expr: Expr;
  readonly alias: string;
}
interface TableSrc {
  readonly alias: string | null;
  readonly table: string | null;
  readonly cols: Readonly<Record<string, ColType>>;
  readonly subProven: boolean;
}
interface SelectAst {
  readonly distinct: boolean;
  readonly projs: readonly Proj[];
  readonly sources: readonly TableSrc[];
  readonly onExprs: readonly Expr[];
  readonly where: Expr | null;
  readonly groupBy: readonly Expr[];
  readonly having: Expr | null;
  readonly orderBy: readonly { readonly expr: Expr; readonly dir: "asc" | "desc" }[];
  readonly limit: Expr | null;
}

const TABLES: Readonly<Record<string, Readonly<Record<string, ColType>>>> = {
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

const ALLOWED_FUNCS: Readonly<Record<string, ColType | "arg0">> = {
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
const FUNC_ARITY: Readonly<Record<string, readonly [number, number]>> = {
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

const IDENTITY_COLS = new Set(["scope_key", "corr_id", "signal_id", "permit_id", "cell_type", "partition_key", "root_id", "causation_id"]);
const VOLATILE_COLS = new Set([
  "last_ts",
  "state_epoch",
  "deliver_at",
  "paused_until",
  "leased_until",
  "retired_at",
  "deleted_at",
  "duration_ms",
]);
const CLAUSE_KWS = new Set(["from", "where", "group", "having", "order", "limit", "inner", "join", "on", "union", "intersect", "except"]);
const TWO_OPS = new Set(["<=", ">=", "!=", "<>", "||"]);
const ONE_OPS = new Set(["=", "<", ">", "+", "-", "*", "/"]);
const PUNCTS = new Set(["(", ")", ",", "."]);
const RESERVED_PARAMS = new Set(["scope_key", "cursor", "limit"]);
const ROOT_ONLY_TABLES = new Set(["pending_applies"]);
const CMP_OPS = new Set(["=", "!=", "<", "<=", ">", ">=", "like", "not_like"]);

function fail(viewId: string, msg: string): never {
  throw createCapcliError("E_VERIFY_VIEW", `view ${viewId}: ${msg}`, "cell");
}
const isIdentStart = (ch: string): boolean => /[a-zA-Z_]/.test(ch);
const isIdentPart = (ch: string): boolean => /[a-zA-Z0-9_]/.test(ch);

function tokenizeSql(viewId: string, sql: string): readonly Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (two === "--" || two === "/*" || two === "*/") fail(viewId, "SQL comments forbidden");
    if (ch === ";" || ch === "\0" || ch === "`" || ch === "[" || ch === '"' || ch === "?" || ch === "@" || ch === "$")
      fail(viewId, `forbidden token '${ch}'`);
    if (TWO_OPS.has(two)) {
      toks.push({ kind: "op", raw: two, norm: two });
      i += 2;
      continue;
    }
    if (ONE_OPS.has(ch)) {
      toks.push({ kind: "op", raw: ch, norm: ch });
      i += 1;
      continue;
    }
    if (PUNCTS.has(ch)) {
      toks.push({ kind: "punct", raw: ch, norm: ch });
      i += 1;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      let val = "";
      let closed = false;
      while (j < sql.length) {
        const c = sql[j] ?? "";
        if (c === "'") {
          if (sql[j + 1] === "'") {
            val += "'";
            j += 2;
            continue;
          }
          closed = true;
          j += 1;
          break;
        }
        val += c;
        j += 1;
      }
      if (!closed) fail(viewId, "unterminated string literal");
      toks.push({ kind: "str", raw: val, norm: val });
      i = j;
      continue;
    }
    if (ch === ":") {
      let j = i + 1;
      if (!isIdentStart(sql[j] ?? "")) fail(viewId, "invalid named parameter");
      while (j < sql.length && isIdentPart(sql[j] ?? "")) j += 1;
      const name = sql.slice(i + 1, j);
      toks.push({ kind: "param", raw: name, norm: name.toLowerCase() });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < sql.length && /[0-9]/.test(sql[j] ?? "")) j += 1;
      if (sql[j] === ".") {
        j += 1;
        while (j < sql.length && /[0-9]/.test(sql[j] ?? "")) j += 1;
      }
      if (isIdentStart(sql[j] ?? "")) fail(viewId, "invalid numeric literal");
      const raw = sql.slice(i, j);
      toks.push({ kind: "num", raw, norm: raw });
      i = j;
      continue;
    }
    if (isIdentStart(ch)) {
      let j = i;
      while (j < sql.length && isIdentPart(sql[j] ?? "")) j += 1;
      const raw = sql.slice(i, j);
      toks.push({ kind: "ident", raw, norm: raw.toLowerCase() });
      i = j;
      continue;
    }
    fail(viewId, `unexpected character '${ch}'`);
  }
  return toks;
}

const unwrap = (e: Expr): Expr => (e.k === "paren" ? unwrap(e.expr) : e);
const conjuncts = (e: Expr): readonly Expr[] => {
  const u = unwrap(e);
  return u.k === "bin" && u.op === "and" ? [...conjuncts(u.left), ...conjuncts(u.right)] : [u];
};

const exprSig = (e: Expr): string => {
  const u = unwrap(e);
  switch (u.k) {
    case "col":
      return `c:${u.tbl ?? ""}.${u.name}`;
    case "param":
      return `p:${u.name}`;
    case "str":
      return `s:${JSON.stringify(u.val)}`;
    case "num":
      return `n:${u.val}`;
    case "null":
      return "null";
    case "star":
      return "*";
    case "paren":
      return exprSig(u.expr);
    case "not":
      return `!(${exprSig(u.expr)})`;
    case "neg":
      return `-(${exprSig(u.expr)})`;
    case "bin":
      return `(${exprSig(u.left)}${u.op}${exprSig(u.right)})`;
    case "is_null":
      return `(${exprSig(u.expr)}is${u.negated ? "n" : ""}null)`;
    case "in":
      return `(${exprSig(u.expr)}${u.negated ? "n" : ""}in[${u.items.map(exprSig).join(",")}])`;
    case "call":
      return `${u.name}(${u.args.map(exprSig).join(",")})`;
  }
};

const isScopeCol = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  return u.k === "col" && u.name === "scope_key" && (single ? u.tbl === null || u.tbl === alias : u.tbl === alias);
};
const isParam = (e: Expr, name: string): boolean => {
  const u = unwrap(e);
  return u.k === "param" && u.name === name;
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
  return (
    u.k === "bin" &&
    u.op === "=" &&
    ((isScopeCol(u.left, alias, single) && isParam(u.right, "scope_key")) ||
      (isScopeCol(u.right, alias, single) && isParam(u.left, "scope_key")))
  );
};
const isScopeGuard = (e: Expr, alias: string | null, single: boolean): boolean => {
  const u = unwrap(e);
  if (isScopeEq(u, alias, single)) return true;
  return (
    u.k === "bin" &&
    u.op === "or" &&
    ((isWildcardEq(u.left) && isScopeEq(u.right, alias, single)) || (isWildcardEq(u.right) && isScopeEq(u.left, alias, single)))
  );
};
const isOptNullParam = (e: Expr): string | null => {
  const u = unwrap(e);
  if (u.k !== "bin" || u.op !== "or") return null;
  const l = unwrap(u.left);
  const r = unwrap(u.right);
  const nullSide =
    l.k === "is_null" && !l.negated && l.expr.k === "param" ? l : r.k === "is_null" && !r.negated && r.expr.k === "param" ? r : null;
  if (nullSide === null) return null;
  const other = nullSide === l ? r : l;
  if (other.k !== "bin" || ["and", "or", "||", "like", "not_like"].includes(other.op)) return null;
  const paramName = nullSide.expr.k === "param" ? nullSide.expr.name : null;
  if (paramName === null) return null;
  const lu = unwrap(other.left);
  const ru = unwrap(other.right);
  const cmpHasParam = (lu.k === "param" && lu.name === paramName) || (ru.k === "param" && ru.name === paramName);
  const cmpHasColumn = lu.k === "col" || ru.k === "col";
  return cmpHasParam && cmpHasColumn ? paramName : null;
};

const schemaNodeAt = (root: SchemaNode, path: string): SchemaNode | null => {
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

const metaFieldClass = (meta: SchemaMeta): FieldClass | null =>
  meta.secret
    ? "secret"
    : meta.noise
      ? "noise"
      : meta.volatile
        ? "volatile"
        : meta.indexed || meta.refCell !== undefined
          ? "identity"
          : null;

const colTypeOfSchema = (node: SchemaNode): ColType =>
  node.kind === "primitive"
    ? node.primitive
    : node.kind === "literal"
      ? typeof node.value === "boolean"
        ? "boolean"
        : typeof node.value === "number"
          ? "number"
          : "string"
      : node.kind === "enum" && node.values[0] !== undefined
        ? typeof node.values[0] === "boolean"
          ? "boolean"
          : typeof node.values[0] === "number"
            ? "number"
            : "string"
        : "json";

const defaultAlias = (viewId: string, expr: Expr, idx: number): string => {
  const u = unwrap(expr);
  if (u.k === "col") return u.name;
  fail(viewId, `projection #${idx + 1} requires explicit AS alias`);
};

export function parseAndProveViewSqlDetailedCore(
  viewId: string,
  sqlText: string,
  stateSchemas: Readonly<Record<string, SchemaNode>>,
): { readonly entry: RegistryViewEntry; readonly distinct: boolean } {
  assertEntityId(viewId, "view id");
  const toks = tokenizeSql(viewId, sqlText);
  if (toks.length === 0) fail(viewId, "empty SQL");
  let pos = 0;
  const peek = (): Tok | undefined => toks[pos];
  const isKw = (kw: string): boolean => {
    const t = peek();
    return t !== undefined && t.kind === "ident" && t.norm === kw;
  };
  const isTok = (kind: TokKind, norm: string): boolean => {
    const t = peek();
    return t !== undefined && t.kind === kind && t.norm === norm;
  };
  const eat = (): Tok => {
    const t = toks[pos];
    if (t === undefined) fail(viewId, "unexpected end of SQL");
    pos += 1;
    return t;
  };
  const expectKw = (kw: string): void => {
    if (!isKw(kw)) fail(viewId, `expected ${kw.toUpperCase()}`);
    eat();
  };
  const expectPunct = (p: string): void => {
    if (!isTok("punct", p)) fail(viewId, `expected '${p}'`);
    eat();
  };
  const eatOptKw = (kw: string): boolean => {
    if (!isKw(kw)) return false;
    eat();
    return true;
  };

  const parsePrimary = (): Expr => {
    const t = peek();
    if (t === undefined) fail(viewId, "expected expression");
    if (t.kind === "punct" && t.norm === "(") {
      eat();
      if (isKw("select")) fail(viewId, "scalar/expression subqueries forbidden");
      const expr = parseOr();
      expectPunct(")");
      return { k: "paren", expr };
    }
    if (t.kind === "op" && t.norm === "-") {
      eat();
      return { k: "neg", expr: parsePrimary() };
    }
    if (t.kind === "param") {
      eat();
      return { k: "param", name: t.norm };
    }
    if (t.kind === "str") {
      eat();
      return { k: "str", val: t.raw };
    }
    if (t.kind === "num") {
      eat();
      return { k: "num", val: Number(t.raw) };
    }
    if (t.kind === "ident" && t.norm === "null") {
      eat();
      return { k: "null" };
    }
    if (t.kind === "ident") {
      eat();
      if (isTok("punct", "(")) {
        const fn = t.norm;
        if (!hasOwn(ALLOWED_FUNCS, fn)) fail(viewId, `forbidden function ${t.raw}`);
        eat();
        const args: Expr[] = [];
        if (!isTok("punct", ")")) {
          if (fn === "count" && isTok("op", "*")) {
            eat();
            args.push({ k: "star" });
          } else args.push(parseOr());
          while (isTok("punct", ",")) {
            eat();
            args.push(parseOr());
          }
        }
        expectPunct(")");
        return { k: "call", name: fn, args };
      }
      if (isTok("punct", ".")) {
        eat();
        const col = eat();
        if (col.kind !== "ident") fail(viewId, "expected column name after '.'");
        return { k: "col", tbl: t.norm, name: col.norm };
      }
      return { k: "col", tbl: null, name: t.norm };
    }
    fail(viewId, `unexpected token '${t.raw}'`);
  };

  const parseMul = (): Expr => {
    let left = parsePrimary();
    while (isTok("op", "*") || isTok("op", "/")) {
      const op = eat().norm;
      left = { k: "bin", op, left, right: parsePrimary() };
    }
    return left;
  };
  const parseAdd = (): Expr => {
    let left = parseMul();
    while (isTok("op", "+") || isTok("op", "-")) {
      const op = eat().norm;
      left = { k: "bin", op, left, right: parseMul() };
    }
    return left;
  };
  const parseConcat = (): Expr => {
    let left = parseAdd();
    while (isTok("op", "||")) {
      eat();
      left = { k: "bin", op: "||", left, right: parseAdd() };
    }
    return left;
  };
  const parseCmp = (): Expr => {
    const left = parseConcat();
    if (isKw("is")) {
      eat();
      const negated = eatOptKw("not");
      expectKw("null");
      return { k: "is_null", expr: left, negated };
    }
    let negated = false;
    if (isKw("not")) {
      eat();
      negated = true;
    }
    if (isKw("in")) {
      eat();
      expectPunct("(");
      if (isKw("select")) fail(viewId, "IN subquery forbidden");
      const items: Expr[] = [parseOr()];
      while (isTok("punct", ",")) {
        eat();
        items.push(parseOr());
      }
      expectPunct(")");
      return { k: "in", expr: left, items, negated };
    }
    if (isKw("like")) {
      eat();
      return { k: "bin", op: negated ? "not_like" : "like", left, right: parseConcat() };
    }
    if (negated) fail(viewId, "unexpected NOT");
    const t = peek();
    if (
      t !== undefined &&
      t.kind === "op" &&
      (t.norm === "=" || t.norm === "!=" || t.norm === "<>" || t.norm === "<" || t.norm === "<=" || t.norm === ">" || t.norm === ">=")
    ) {
      const op = eat().norm;
      return { k: "bin", op: op === "<>" ? "!=" : op, left, right: parseConcat() };
    }
    return left;
  };
  const parseNot = (): Expr => (eatOptKw("not") ? { k: "not", expr: parseNot() } : parseCmp());
  const parseAnd = (): Expr => {
    let left = parseNot();
    while (eatOptKw("and")) left = { k: "bin", op: "and", left, right: parseNot() };
    return left;
  };
  const parseOr = (): Expr => {
    let left = parseAnd();
    while (eatOptKw("or")) left = { k: "bin", op: "or", left, right: parseAnd() };
    return left;
  };

  const parseAlias = (): string | null => {
    if (eatOptKw("as")) {
      const id = eat();
      if (id.kind !== "ident") fail(viewId, "expected alias identifier");
      return id.norm;
    }
    const t = peek();
    if (t !== undefined && t.kind === "ident" && !CLAUSE_KWS.has(t.norm)) {
      eat();
      return t.norm;
    }
    return null;
  };

  const checkExpr = (
    expr: Expr,
    srcMap: ReadonlyMap<string | null, Readonly<Record<string, ColType>>>,
    allCols: Readonly<Record<string, ColType>>,
    single: boolean,
    params: Set<string>,
    aliases?: Readonly<Record<string, ColType>>,
  ): ColType => {
    switch (expr.k) {
      case "null":
        return "json";
      case "star":
        return "int";
      case "str":
        return "string";
      case "num":
        return Number.isInteger(expr.val) ? "int" : "number";
      case "param":
        params.add(expr.name);
        return "json";
      case "paren":
        return checkExpr(expr.expr, srcMap, allCols, single, params, aliases);
      case "not":
        checkExpr(expr.expr, srcMap, allCols, single, params, aliases);
        return "boolean";
      case "neg":
        if (!["int", "number"].includes(checkExpr(expr.expr, srcMap, allCols, single, params, aliases)))
          fail(viewId, "unary '-' requires a numeric operand");
        return "number";
      case "is_null":
        checkExpr(expr.expr, srcMap, allCols, single, params, aliases);
        return "boolean";
      case "in":
        checkExpr(expr.expr, srcMap, allCols, single, params, aliases);
        for (const item of expr.items) checkExpr(item, srcMap, allCols, single, params, aliases);
        return "boolean";
      case "bin": {
        const lt = checkExpr(expr.left, srcMap, allCols, single, params, aliases);
        const rt = checkExpr(expr.right, srcMap, allCols, single, params, aliases);
        if (expr.op === "+" || expr.op === "-" || expr.op === "*" || expr.op === "/") {
          if (!["int", "number"].includes(lt) || !["int", "number"].includes(rt))
            fail(viewId, `arithmetic operator '${expr.op}' requires numeric operands`);
          return "number";
        }
        if (expr.op === "and" || expr.op === "or") {
          if (lt !== "boolean" || rt !== "boolean") fail(viewId, `logical operator '${expr.op}' requires boolean operands`);
          return "boolean";
        }
        if (CMP_OPS.has(expr.op) && lt !== "json" && rt !== "json") {
          const numCompat = (lt === "int" || lt === "number") && (rt === "int" || rt === "number");
          if (!numCompat && lt !== rt) {
            fail(viewId, `incompatible operand types '${lt}' ${expr.op} '${rt}'`);
          }
          if ((expr.op === "like" || expr.op === "not_like") && (lt !== "string" || rt !== "string"))
            fail(viewId, `LIKE requires string operands, got '${lt}' and '${rt}'`);
        }
        return expr.op === "||"
          ? "string"
          : expr.op === "=" ||
              expr.op === "!=" ||
              expr.op === "<" ||
              expr.op === "<=" ||
              expr.op === ">" ||
              expr.op === ">=" ||
              expr.op === "like" ||
              expr.op === "not_like"
            ? "boolean"
            : lt;
      }
      case "col": {
        if (expr.tbl !== null) {
          const tableCols = srcMap.get(expr.tbl);
          if (tableCols === undefined) fail(viewId, `unknown table alias ${expr.tbl}`);
          const t = tableCols[expr.name];
          if (t === undefined) fail(viewId, `unknown column ${expr.tbl}.${expr.name}`);
          return t;
        }
        const aliasType = aliases?.[expr.name];
        if (aliasType !== undefined) return aliasType;
        if (!single) {
          const matches = [...srcMap.values()].filter((cols) => hasOwn(cols, expr.name));
          if (matches.length > 1) fail(viewId, `ambiguous column ${expr.name}`);
        }
        const t = allCols[expr.name];
        if (t === undefined) fail(viewId, `unknown column ${expr.name}`);
        return t;
      }
      case "call": {
        const ret = ALLOWED_FUNCS[expr.name];
        if (ret === undefined) fail(viewId, `forbidden function ${expr.name}`);
        const arity = FUNC_ARITY[expr.name];
        if (arity !== undefined && (expr.args.length < arity[0] || expr.args.length > arity[1]))
          fail(viewId, `function ${expr.name} expects ${arity[0]}..${arity[1]} args`);
        if (expr.name === "json_extract") {
          const pathArg = expr.args[1];
          if (pathArg === undefined || pathArg.k !== "str" || !pathArg.val.startsWith("$."))
            fail(viewId, "json_extract path must be static '$.*' literal");
        }
        const argTypes = expr.args.map((a) => checkExpr(a, srcMap, allCols, single, params, aliases));
        return ret === "arg0" ? (argTypes[0] ?? "json") : ret;
      }
    }
  };

  const parseSource = (): TableSrc => {
    if (isTok("punct", "(")) {
      eat();
      const sub = proveSelect(false);
      expectPunct(")");
      const alias = parseAlias();
      return { alias, table: null, cols: Object.fromEntries(sub.cols.map((c) => [c.name, c.type])), subProven: true };
    }
    const tbl = eat();
    if (tbl.kind !== "ident") fail(viewId, "expected table name");
    const cols = TABLES[tbl.norm];
    if (cols === undefined) fail(viewId, `forbidden or unknown table ${tbl.raw}`);
    const alias = parseAlias();
    return { alias, table: tbl.norm, cols, subProven: false };
  };

  const parseSelect = (): SelectAst => {
    expectKw("select");
    const distinct = eatOptKw("distinct");
    const projs: Proj[] = [];
    const readProj = (idx: number): Proj => {
      const expr = parseOr();
      const alias = eatOptKw("as")
        ? (() => {
            const id = eat();
            if (id.kind !== "ident") fail(viewId, "expected column alias");
            return id.norm;
          })()
        : defaultAlias(viewId, expr, idx);
      return { expr, alias };
    };
    projs.push(readProj(0));
    while (isTok("punct", ",")) {
      eat();
      projs.push(readProj(projs.length));
    }
    expectKw("from");
    const sources: TableSrc[] = [parseSource()];
    const onExprs: Expr[] = [];
    while (isKw("inner") || isKw("join")) {
      eatOptKw("inner");
      expectKw("join");
      sources.push(parseSource());
      expectKw("on");
      onExprs.push(parseOr());
    }
    if (isKw("left") || isKw("right") || isKw("full") || isKw("cross") || isKw("natural")) fail(viewId, "only INNER JOIN permitted");
    const where = eatOptKw("where") ? parseOr() : null;
    const groupBy: Expr[] = [];
    if (eatOptKw("group")) {
      expectKw("by");
      groupBy.push(parseOr());
      while (isTok("punct", ",")) {
        eat();
        groupBy.push(parseOr());
      }
    }
    const having = eatOptKw("having") ? parseOr() : null;
    const orderBy: { readonly expr: Expr; readonly dir: "asc" | "desc" }[] = [];
    if (eatOptKw("order")) {
      expectKw("by");
      const readOrd = (): { readonly expr: Expr; readonly dir: "asc" | "desc" } => {
        const expr = parseOr();
        let dir: "asc" | "desc" = "asc";
        if (eatOptKw("desc")) dir = "desc";
        else eatOptKw("asc");
        return { expr, dir };
      };
      orderBy.push(readOrd());
      while (isTok("punct", ",")) {
        eat();
        orderBy.push(readOrd());
      }
    }
    const limit = eatOptKw("limit") ? parsePrimary() : null;
    if (isKw("union") || isKw("intersect") || isKw("except")) fail(viewId, "set operations forbidden");
    return { distinct, projs, sources, onExprs, where, groupBy, having, orderBy, limit };
  };

  const proveSelect = (
    isOuter: boolean,
  ): {
    readonly cols: readonly RegistryViewColumn[];
    readonly keyCol: string;
    readonly keyCell?: string | undefined;
    readonly optionalParams: readonly string[];
    readonly distinct: boolean;
  } => {
    const ast = parseSelect();
    const single = ast.sources.length === 1;
    const srcMap = new Map<string | null, Readonly<Record<string, ColType>>>();
    const allCols: Record<string, ColType> = {};
    for (const s of ast.sources) {
      const srcKey = s.alias ?? s.table;
      if (!single && (srcKey === null || srcMap.has(srcKey))) fail(viewId, `duplicate or missing table alias ${srcKey ?? "<subquery>"}`);
      srcMap.set(srcKey, s.cols);
      if (single) srcMap.set(null, s.cols);
      for (const [k, v] of Object.entries(s.cols)) allCols[k] = v;
    }
    const params = new Set<string>();
    const aliasMap: Record<string, ColType> = {};
    const projEntries = ast.projs.map((p) => {
      if (hasOwn(aliasMap, p.alias)) fail(viewId, `duplicate projection alias ${p.alias}`);
      const t = checkExpr(p.expr, srcMap, allCols, single, params);
      aliasMap[p.alias] = t;
      return { proj: p, type: t };
    });
    for (const on of ast.onExprs) checkExpr(on, srcMap, allCols, single, params);
    const whereConj = ast.where === null ? [] : conjuncts(ast.where);
    if (ast.where !== null) checkExpr(ast.where, srcMap, allCols, single, params);
    for (const s of ast.sources) {
      if (s.subProven || (s.table !== null && ROOT_ONLY_TABLES.has(s.table))) continue;
      const targetAlias = s.alias ?? s.table;
      if (!whereConj.some((c) => isScopeGuard(c, targetAlias, single)))
        fail(viewId, `missing mandatory tenant scope guard for ${targetAlias ?? "table"}`);
    }
    for (const g of ast.groupBy) checkExpr(g, srcMap, allCols, single, params, aliasMap);
    if (ast.having !== null) checkExpr(ast.having, srcMap, allCols, single, params, aliasMap);
    for (const o of ast.orderBy) checkExpr(o.expr, srcMap, allCols, single, params, aliasMap);
    if (ast.limit !== null) checkExpr(ast.limit, srcMap, allCols, single, params);
    const cellTypeVal = whereConj.reduce<string | undefined>((hit, c) => {
      if (hit !== undefined || c.k !== "bin" || c.op !== "=") return hit;
      const l = unwrap(c.left);
      const r = unwrap(c.right);
      return l.k === "col" && l.name === "cell_type" && r.k === "str" ? r.val : undefined;
    }, undefined);
    const keyCell = cellTypeVal !== undefined && hasOwn(stateSchemas, cellTypeVal) ? cellTypeVal : undefined;
    const cellSchema = keyCell !== undefined ? stateSchemas[keyCell] : undefined;
    const optParams = [
      ...new Set(
        whereConj.flatMap((c) => {
          const p = isOptNullParam(c);
          return p !== null && !RESERVED_PARAMS.has(p) ? [p] : [];
        }),
      ),
    ].sort(cmpLex);
    let keyCol = projEntries[0]?.proj.alias ?? "";
    if (isOuter) {
      const firstOrd = ast.orderBy[0];
      if (firstOrd === undefined || firstOrd.dir !== "asc" || unwrap(firstOrd.expr).k !== "col")
        fail(viewId, "outer view requires ORDER BY <key_col> ASC");
      const ordCol = unwrap(firstOrd.expr);
      keyCol = ordCol.k === "col" ? ordCol.name : "";
      const keyProj = projEntries.find((e) => e.proj.alias === keyCol);
      if (keyProj === undefined) fail(viewId, `ORDER BY key column ${keyCol} must be projected`);
      if (ast.limit === null || !isParam(ast.limit, "limit")) fail(viewId, "outer view requires LIMIT :limit");
      const keyExprSig = exprSig(keyProj.proj.expr);
      const hasCursor = whereConj.some((c) => {
        if (c.k !== "bin" || c.op !== "or") return false;
        const pair = [unwrap(c.left), unwrap(c.right)];
        const nullBranch = pair.find((p) => p.k === "is_null" && !p.negated && isParam(p.expr, "cursor"));
        const gtBranch = pair.find((p) => p.k === "bin" && p.op === ">" && isParam(p.right, "cursor"));
        if (nullBranch === undefined || gtBranch === undefined || gtBranch.k !== "bin") return false;
        const lhs = unwrap(gtBranch.left);
        return (lhs.k === "col" && lhs.name === keyCol) || exprSig(lhs) === keyExprSig;
      });
      if (!hasCursor) fail(viewId, `outer view requires (:cursor IS NULL OR ${keyCol} > :cursor)`);
    }
    const cols: RegistryViewColumn[] = projEntries.map(({ proj, type }) => {
      const u = unwrap(proj.expr);
      const jsonNode =
        cellSchema !== undefined && u.k === "call" && u.name === "json_extract" && u.args[1]?.k === "str"
          ? schemaNodeAt(cellSchema, u.args[1].val)
          : null;
      const fieldClass: FieldClass =
        proj.alias === keyCol
          ? "key"
          : jsonNode !== null
            ? (metaFieldClass(jsonNode.meta) ?? "semantic")
            : IDENTITY_COLS.has(proj.alias)
              ? "identity"
              : VOLATILE_COLS.has(proj.alias)
                ? "volatile"
                : "semantic";
      return { name: proj.alias, type: jsonNode !== null ? colTypeOfSchema(jsonNode) : type, field_class: fieldClass };
    });
    return { cols, keyCol, keyCell, optionalParams: optParams, distinct: ast.distinct };
  };

  const proven = proveSelect(true);
  if (pos !== toks.length) fail(viewId, `unexpected trailing token '${toks[pos]?.raw ?? ""}'`);
  const fenceCols = proven.cols.filter((c) => c.field_class === "semantic").map((c) => c.name);
  return {
    entry: {
      key_col: proven.keyCol,
      ...(proven.keyCell !== undefined ? { key_cell: proven.keyCell } : {}),
      ...(proven.cols.some((c) => c.name === "priority") ? { priority_col: "priority" } : {}),
      optional_params: proven.optionalParams,
      fence_cols: fenceCols.length > 0 ? fenceCols : [proven.keyCol],
      columns: proven.cols,
    },
    distinct: proven.distinct,
  };
}

export function parseAndProveViewSqlCore(
  viewId: string,
  sqlText: string,
  stateSchemas: Readonly<Record<string, SchemaNode>>,
): RegistryViewEntry {
  return parseAndProveViewSqlDetailedCore(viewId, sqlText, stateSchemas).entry;
}

export const SQL_PROOF_TABLES: Readonly<Record<string, Readonly<Record<string, ColType>>>> = TABLES;
