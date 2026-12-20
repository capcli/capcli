import {
  type EndpointRef,
  type JcsObject,
  type JcsValue,
  type SchemaLiteral,
  type SchemaMeta,
  type SchemaNode,
  type SchemaPrimitiveKind,
  type VaultRef,
  createCapcliError,
  isEndpointRef,
  isJcsObject,
  isPlainObject,
  isVaultRef,
  pickOneOf,
  reqPlainObj,
  reqStr,
} from "@capcli/protocol";

const SCHEMA_PRIMITIVES: readonly SchemaPrimitiveKind[] = ["string", "int", "number", "boolean"];
const META_BOOL_KEYS: readonly ("pii" | "secret" | "volatile" | "noise" | "indexed")[] = ["pii", "secret", "volatile", "noise", "indexed"];
const META_STR_KEYS: readonly ("refCell" | "doc")[] = ["refCell", "doc"];

export const reqRecordOf = (rec: JcsObject, key: string): readonly (readonly [string, JcsObject])[] =>
  Object.entries(reqPlainObj(rec, key)).map(([k, v]) => {
    if (!isPlainObject(v)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key}.${k} must be a plain object`);
    return [k, v];
  });

export const reqObjArr = (rec: JcsObject, key: string): readonly JcsObject[] => {
  const v = rec[key];
  if (!Array.isArray(v) || !v.every(isPlainObject)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be object[]`);
  return v;
};

export const toVaultRef = (raw: string, label: string): VaultRef => {
  if (!isVaultRef(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be vault:// ref`);
  return raw;
};

export const reqEndpointRef = (rec: JcsObject, key: string): EndpointRef => {
  const raw = reqStr(rec, key);
  if (!isEndpointRef(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be endpoint:// ref`);
  return raw;
};

const reqPrimitive = (v: string): SchemaPrimitiveKind => {
  const hit = pickOneOf(SCHEMA_PRIMITIVES, v);
  if (hit === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema primitive ${v}`, "engine");
  return hit;
};

const isSchemaLit = (item: JcsValue): item is SchemaLiteral =>
  typeof item === "string" || typeof item === "number" || typeof item === "boolean";

const decodeMeta = (v: JcsValue | undefined): SchemaMeta => {
  if (!isJcsObject(v)) return {};
  const out: { pii?: boolean; secret?: boolean; volatile?: boolean; noise?: boolean; indexed?: boolean; refCell?: string; doc?: string } =
    {};
  for (const k of META_BOOL_KEYS) if (typeof v[k] === "boolean") out[k] = v[k];
  for (const k of META_STR_KEYS) if (typeof v[k] === "string") out[k] = v[k];
  return out;
};

const reqInnerNode = (v: JcsObject, key: string, label: string): SchemaNode => {
  const inner = v[key];
  if (inner === undefined || inner === null) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema ${label}`, "engine");
  return decodeSchemaNode(inner);
};

const decodeEnumNode = (v: JcsObject): SchemaNode => {
  const rawValues = v["values"];
  if (!Array.isArray(rawValues) || rawValues.length === 0 || !rawValues.every(isSchemaLit)) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema enum", "engine");
  }
  const [head, ...tail] = rawValues;
  if (head === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema enum", "engine");
  return { kind: "enum", values: [head, ...tail], meta: decodeMeta(v["meta"]) };
};

const decodeObjectNode = (v: JcsObject): SchemaNode => {
  const propsRaw = v["properties"];
  const requiredRaw = v["required"];
  if (!isJcsObject(propsRaw) || !Array.isArray(requiredRaw) || !requiredRaw.every((r): r is string => typeof r === "string")) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema object", "engine");
  }
  const properties: Record<string, SchemaNode> = {};
  for (const [k, prop] of Object.entries(propsRaw)) {
    if (prop === undefined || prop === null) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema object property", "engine");
    properties[k] = decodeSchemaNode(prop);
  }
  return { kind: "object", properties, required: requiredRaw, additionalProperties: false, meta: decodeMeta(v["meta"]) };
};

const SCHEMA_DECODERS: Readonly<Record<string, (v: JcsObject) => SchemaNode>> = {
  primitive: (v) => {
    const raw = v["primitive"];
    if (typeof raw !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema primitive ${String(raw)}`, "engine");
    return { kind: "primitive", primitive: reqPrimitive(raw), meta: decodeMeta(v["meta"]) };
  },
  enum: decodeEnumNode,
  literal: (v) => {
    const value = v["value"];
    if (value === undefined || value === null || !isSchemaLit(value))
      throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema literal", "engine");
    return { kind: "literal", value, meta: decodeMeta(v["meta"]) };
  },
  array: (v) => ({ kind: "array", items: reqInnerNode(v, "items", "array"), meta: decodeMeta(v["meta"]) }),
  object: decodeObjectNode,
  optional: (v) => ({ kind: "optional", inner: reqInnerNode(v, "inner", "optional"), meta: decodeMeta(v["meta"]) }),
  nullable: (v) => ({ kind: "nullable", inner: reqInnerNode(v, "inner", "nullable"), meta: decodeMeta(v["meta"]) }),
  io_reply: (v) => {
    const resource = v["resource"];
    const op = v["op"];
    if (typeof resource !== "string" || typeof op !== "string")
      throw createCapcliError("E_SCHEMA_DRIFT", "corrupt io_reply schema", "engine");
    return { kind: "io_reply", resource, op, meta: decodeMeta(v["meta"]) };
  },
};

export function decodeSchemaNode(v: JcsValue): SchemaNode {
  if (!isJcsObject(v)) throw createCapcliError("E_SCHEMA_DRIFT", "schema node must be object", "engine");
  const kind = v["kind"];
  const decoder = typeof kind === "string" && Object.hasOwn(SCHEMA_DECODERS, kind) ? SCHEMA_DECODERS[kind] : undefined;
  if (decoder === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema kind ${String(kind)}`, "engine");
  return decoder(v);
}

export const reqSchema = (rec: JcsObject, key: string): SchemaNode => {
  const v = rec[key];
  if (v === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} is required`);
  return decodeSchemaNode(v);
};

export const optSchema = (rec: JcsObject, key: string): SchemaNode | null =>
  rec[key] === null || rec[key] === undefined ? null : decodeSchemaNode(rec[key]);
