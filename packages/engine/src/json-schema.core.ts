import type { JcsObject, JcsValue, SchemaNode, SchemaPrimitiveKind } from "@capcli/protocol";

const IO_REPLY_KEYS = new Set(["ok", "data", "error_code", "http_status", "io_id"]);
const isPlain = (v: JcsValue): v is JcsObject => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
const PRIMITIVE_CHECKS: Readonly<Record<SchemaPrimitiveKind, (v: JcsValue) => boolean>> = {
  string: (v) => typeof v === "string",
  int: (v) => typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0),
  number: (v) => typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0),
  boolean: (v) => typeof v === "boolean",
};

const validateAt = (node: SchemaNode, value: JcsValue, path: string): readonly string[] => {
  switch (node.kind) {
    case "primitive":
      return PRIMITIVE_CHECKS[node.primitive](value) ? [] : [`${path}: expected ${node.primitive}`];
    case "enum":
      return !Object.is(value, -0) && node.values.some((x) => Object.is(x, value)) ? [] : [`${path}: value not in enum`];
    case "literal":
      return !Object.is(value, -0) && Object.is(node.value, value) ? [] : [`${path}: expected literal ${String(node.value)}`];
    case "optional":
      return value === undefined ? [] : validateAt(node.inner, value, path);
    case "nullable":
      return value === null ? [] : validateAt(node.inner, value, path);
    case "array":
      return Array.isArray(value)
        ? value.flatMap((item, i) => validateAt(node.items, item, `${path}[${i}]`))
        : [`${path}: expected array`];
    case "object": {
      if (!isPlain(value)) return [`${path}: expected object`];
      if (Object.hasOwn(value, "__proto__")) return [`${path}.__proto__: forbidden key`];
      const errs: string[] = [];
      for (const k of node.required) if (!Object.hasOwn(value, k)) errs.push(`${path}.${k}: missing required field`);
      for (const k of Object.keys(value)) {
        if (!Object.hasOwn(node.properties, k)) {
          errs.push(`${path}.${k}: unexpected field`);
          continue;
        }
        const prop = node.properties[k];
        if (prop !== undefined) errs.push(...validateAt(prop, value[k] ?? null, `${path}.${k}`));
      }
      return errs;
    }
    case "io_reply": {
      if (!isPlain(value)) return [`${path}: expected io_reply object`];
      if (Object.hasOwn(value, "__proto__")) return [`${path}.__proto__: forbidden key`];
      const errs: string[] = typeof value["ok"] === "boolean" ? [] : [`${path}.ok: expected boolean`];
      if (value["error_code"] !== undefined && typeof value["error_code"] !== "string") errs.push(`${path}.error_code: expected string`);
      if (value["io_id"] !== undefined && typeof value["io_id"] !== "string") errs.push(`${path}.io_id: expected string`);
      if (value["http_status"] !== undefined && (typeof value["http_status"] !== "number" || !Number.isFinite(value["http_status"]))) {
        errs.push(`${path}.http_status: expected number`);
      }
      for (const k of Object.keys(value)) if (!IO_REPLY_KEYS.has(k)) errs.push(`${path}.${k}: unexpected io_reply field`);
      return errs;
    }
  }
};

export const validateSchemaNodeCore = (node: SchemaNode, value: JcsValue): readonly string[] => validateAt(node, value, "$");
