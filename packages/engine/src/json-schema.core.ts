import type { SchemaNode, SchemaPrimitiveKind } from "@capcli/protocol";

const IO_REPLY_KEYS = new Set(["ok", "data", "error_code", "http_status", "io_id"]);
const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p: unknown = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
const PRIMITIVE_CHECKS: Readonly<Record<SchemaPrimitiveKind, (v: unknown) => boolean>> = {
  string: (v) => typeof v === "string",
  int: (v) => typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0),
  number: (v) => typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0),
  boolean: (v) => typeof v === "boolean",
};
type ValidatorMap = {
  readonly [K in SchemaNode["kind"]]: (n: Extract<SchemaNode, { kind: K }>, v: unknown, p: string) => readonly string[];
};

const VALIDATORS: ValidatorMap = {
  primitive: (n, v, p) => (PRIMITIVE_CHECKS[n.primitive](v) ? [] : [`${p}: expected ${n.primitive}`]),
  enum: (n, v, p) => (!Object.is(v, -0) && n.values.some((x) => Object.is(x, v)) ? [] : [`${p}: value not in enum`]),
  literal: (n, v, p) => (!Object.is(v, -0) && Object.is(n.value, v) ? [] : [`${p}: expected literal ${String(n.value)}`]),
  optional: (n, v, p) => (v === undefined ? [] : validateAt(n.inner, v, p)),
  nullable: (n, v, p) => (v === null ? [] : validateAt(n.inner, v, p)),
  array: (n, v, p) => (Array.isArray(v) ? v.flatMap((item, i) => validateAt(n.items, item, `${p}[${i}]`)) : [`${p}: expected array`]),
  object: (n, v, p) => {
    if (!isPlain(v)) return [`${p}: expected object`];
    if (Object.hasOwn(v, "__proto__")) return [`${p}.__proto__: forbidden key`];
    const errs: string[] = [];
    for (const k of n.required) if (!Object.hasOwn(v, k)) errs.push(`${p}.${k}: missing required field`);
    for (const k of Object.keys(v)) {
      if (!Object.hasOwn(n.properties, k)) {
        errs.push(`${p}.${k}: unexpected field`);
        continue;
      }
      const prop = n.properties[k];
      if (prop !== undefined) errs.push(...validateAt(prop, v[k], `${p}.${k}`));
    }
    return errs;
  },
  io_reply: (_n, v, p) => {
    if (!isPlain(v)) return [`${p}: expected io_reply object`];
    if (Object.hasOwn(v, "__proto__")) return [`${p}.__proto__: forbidden key`];
    const errs: string[] = typeof v["ok"] === "boolean" ? [] : [`${p}.ok: expected boolean`];
    if (v["error_code"] !== undefined && typeof v["error_code"] !== "string") errs.push(`${p}.error_code: expected string`);
    if (v["io_id"] !== undefined && typeof v["io_id"] !== "string") errs.push(`${p}.io_id: expected string`);
    if (v["http_status"] !== undefined && (typeof v["http_status"] !== "number" || !Number.isFinite(v["http_status"]))) {
      errs.push(`${p}.http_status: expected number`);
    }
    for (const k of Object.keys(v)) if (!IO_REPLY_KEYS.has(k)) errs.push(`${p}.${k}: unexpected io_reply field`);
    return errs;
  },
};

const validateAt = (node: SchemaNode, value: unknown, path: string): readonly string[] =>
  (VALIDATORS[node.kind] as (n: SchemaNode, v: unknown, p: string) => readonly string[])(node, value, path);

export const validateSchemaNodeCore = (node: SchemaNode, value: unknown): readonly string[] => validateAt(node, value, "$");
