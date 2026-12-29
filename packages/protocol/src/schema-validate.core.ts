import { hasCtrlChar } from "./ids.core.js";
import { isArrayOf, isJcsObject, isValidJcsValueCore } from "./object.core.js";
import type { SchemaNode, SchemaPrimitiveKind } from "./schema.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

type IoResSchemaResolver = (resourceId: string, op: string) => SchemaNode | undefined;

const IO_REPLY_KEYS: readonly string[] = Object.freeze(["ok", "data", "error_code", "http_status", "io_id"]);
const PRIMITIVE_CHECKS: Readonly<Record<SchemaPrimitiveKind, (v: JcsValue) => boolean>> = {
  string: (v) => typeof v === "string" && !hasCtrlChar(v, "\t\n\r"),
  int: (v) => typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0),
  number: (v) => typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0),
  boolean: (v) => typeof v === "boolean",
};

type ObjectCheck = { readonly obj: JcsObject } | { readonly errs: readonly string[] };

const checkObjectValue = (value: JcsValue, path: string, expected: string): ObjectCheck => {
  if (!isJcsObject(value)) return { errs: [`${path}: expected ${expected}`] };
  if (Object.hasOwn(value, "__proto__")) return { errs: [`${path}.__proto__: forbidden key`] };
  return { obj: value };
};

type ObjectValidator<TNode> = (node: TNode, value: JcsValue, path: string, resolveIoRes?: IoResSchemaResolver) => readonly string[];

const validateObject: ObjectValidator<Extract<SchemaNode, { readonly kind: "object" }>> = (node, value, path, resolveIoRes) => {
  const check = checkObjectValue(value, path, "object");
  if ("errs" in check) return check.errs;
  const obj = check.obj;
  const errs: string[] = [];
  for (const k of node.required) if (!Object.hasOwn(obj, k)) errs.push(`${path}.${k}: missing required field`);
  for (const k of Object.keys(obj)) {
    if (!Object.hasOwn(node.properties, k)) {
      errs.push(`${path}.${k}: unexpected field`);
      continue;
    }
    const prop = node.properties[k];
    if (prop !== undefined) errs.push(...validateAt(prop, obj[k] ?? null, `${path}.${k}`, resolveIoRes));
  }
  return errs;
};

const ioReplyScalarErrs = (value: Readonly<Record<string, JcsValue>>, path: string): string[] => {
  const errs: string[] = typeof value["ok"] === "boolean" ? [] : [`${path}.ok: expected boolean`];
  if (value["error_code"] !== undefined && typeof value["error_code"] !== "string") errs.push(`${path}.error_code: expected string`);
  if (value["io_id"] !== undefined && typeof value["io_id"] !== "string") errs.push(`${path}.io_id: expected string`);
  if (value["http_status"] !== undefined && (typeof value["http_status"] !== "number" || !Number.isFinite(value["http_status"]))) {
    errs.push(`${path}.http_status: expected number`);
  }
  return errs;
};

const ioReplyOkErrs = (
  node: Extract<SchemaNode, { readonly kind: "io_reply" }>,
  value: Readonly<Record<string, JcsValue>>,
  path: string,
  resolveIoRes: IoResSchemaResolver | undefined,
): readonly string[] => {
  const errs: string[] = [];
  if (!Object.hasOwn(value, "data")) errs.push(`${path}.data: io_reply ok:true requires data`);
  if (value["error_code"] !== undefined) errs.push(`${path}.error_code: io_reply ok:true must not carry error_code`);
  const resSchema = resolveIoRes?.(node.resource, node.op);
  if (resSchema !== undefined && Object.hasOwn(value, "data")) {
    errs.push(...validateAt(resSchema, value["data"] ?? null, `${path}.data`, resolveIoRes));
  }
  return errs;
};

const ioReplyFailErrs = (value: Readonly<Record<string, JcsValue>>, path: string): readonly string[] => {
  const errs: string[] = [];
  if (value["data"] !== undefined) errs.push(`${path}.data: io_reply ok:false must not carry data`);
  if (typeof value["error_code"] !== "string" || value["error_code"].length === 0)
    errs.push(`${path}.error_code: io_reply ok:false requires non-empty error_code`);
  return errs;
};

const validateIoReply: ObjectValidator<Extract<SchemaNode, { readonly kind: "io_reply" }>> = (node, value, path, resolveIoRes) => {
  const check = checkObjectValue(value, path, "io_reply object");
  if ("errs" in check) return check.errs;
  const obj = check.obj;
  const errs = ioReplyScalarErrs(obj, path);
  for (const k of Object.keys(obj)) if (!IO_REPLY_KEYS.includes(k)) errs.push(`${path}.${k}: unexpected io_reply field`);
  if (obj["ok"] === true) errs.push(...ioReplyOkErrs(node, obj, path, resolveIoRes));
  else if (obj["ok"] === false) errs.push(...ioReplyFailErrs(obj, path));
  return errs;
};

const VALIDATORS: Readonly<
  Record<SchemaNode["kind"], (node: SchemaNode, value: JcsValue, path: string, resolveIoRes?: IoResSchemaResolver) => readonly string[]>
> = {
  primitive: (n, v, p) =>
    n.kind === "primitive" && PRIMITIVE_CHECKS[n.primitive](v)
      ? []
      : [`${p}: expected ${n.kind === "primitive" ? n.primitive : "primitive"}`],
  enum: (n, v, p) => (n.kind === "enum" && !Object.is(v, -0) && n.values.some((x) => Object.is(x, v)) ? [] : [`${p}: value not in enum`]),
  literal: (n, v, p) => (n.kind === "literal" && !Object.is(v, -0) && Object.is(n.value, v) ? [] : [`${p}: expected literal`]),
  optional: (n, v, p, r) => (n.kind !== "optional" || v === undefined ? [] : validateAt(n.inner, v, p, r)),
  nullable: (n, v, p, r) => (n.kind !== "nullable" || v === null ? [] : validateAt(n.inner, v, p, r)),
  array: (n, v, p, r) =>
    n.kind === "array" && isArrayOf(v) ? v.flatMap((item, i) => validateAt(n.items, item, `${p}[${i}]`, r)) : [`${p}: expected array`],
  object: (n, v, p, r) => (n.kind === "object" ? validateObject(n, v, p, r) : []),
  io_reply: (n, v, p, r) => (n.kind === "io_reply" ? validateIoReply(n, v, p, r) : []),
  opaque: (n, v, p) =>
    n.kind === "opaque" && isJcsObject(v) && !Object.hasOwn(v, "__proto__") && isValidJcsValueCore(v)
      ? []
      : [`${p}: expected opaque JCS object`],
};

const validateAt = (node: SchemaNode, value: JcsValue, path: string, resolveIoRes?: IoResSchemaResolver): readonly string[] =>
  VALIDATORS[node.kind](node, value, path, resolveIoRes);

export const validateSchemaNode = (node: SchemaNode, value: JcsValue, resolveIoRes?: IoResSchemaResolver): readonly string[] =>
  validateAt(node, value, "$", resolveIoRes);
