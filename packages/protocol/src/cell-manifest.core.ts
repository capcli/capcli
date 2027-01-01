import type {
  CellConcurrency,
  CellFixtureTurn,
  CellLimits,
  CellManifest,
  CellMessageManifest,
  CellSubscribeManifest,
  ExpectedEffectSpec,
  PrefetchBindingSpec,
  PrefetchParamBinding,
  TransitionPair,
} from "./cell.types.js";
import { decodeStruct, optField, optionalRecordSpecCore } from "./decode.core.js";
import { DiagCode, createCapcliError, decodeFail } from "./diagnostics.core.js";
import { EFFECT_KINDS, TAINT_VALUES } from "./enums.core.js";
import { MODULE_FIELD_SPEC, decodeModuleFieldsOfCore } from "./module.core.js";
import { fromEntries, isArrayOf, isJcsObject, objectEntries } from "./object.core.js";
import { decodeSchemaMetaMapCore, decodeSchemaNodeCore } from "./schema-decode.core.js";
import type { SchemaNode } from "./schema.types.js";
import type { JcsValue } from "./wire.types.js";

export const decodeCellSchemaCore = (value: JcsValue): SchemaNode =>
  decodeSchemaNodeCore(value, "registry schema", decodeFail(DiagCode.E_SCHEMA_DRIFT, "engine"));

export const decodeCellConcurrencyCore = (raw: JcsValue): CellConcurrency => {
  const obj = decodeStruct(raw, { mode: { kind: "string" }, partition_by: { kind: "string", optional: true } }, { label: "concurrency" });
  if (obj.mode === "stateless" || obj.mode === "singleton") return { mode: obj.mode };
  if (obj.mode === "partitioned" && obj.partition_by !== undefined) return { mode: "partitioned", partition_by: obj.partition_by };
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "concurrency.mode must be stateless|singleton|partitioned" });
};

export const decodeTransitionsCore = (value: JcsValue, label: string): readonly TransitionPair[] => {
  if (!isArrayOf(value)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${label} must be transition array` });
  return value.map((pair): TransitionPair => {
    if (!isArrayOf(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string")
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${label} entries must be [string, string]` });
    return [pair[0], pair[1]];
  });
};

const isScalarValue = (v: JcsValue | undefined): v is string | number | boolean | null =>
  v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";

const decodePrefetchParamCore = (slot: string, key: string, raw: JcsValue): PrefetchParamBinding => {
  if (!isJcsObject(raw))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetch.${slot}.params.${key} must be object` });
  const obj = decodeStruct(
    raw,
    {
      source: { kind: "string" },
      path: { kind: "string", optional: true },
      value: { kind: "jcs", optional: true },
      fallback: { kind: "jcs", optional: true },
    },
    { label: `prefetch.${slot}.params.${key}` },
  );
  if (obj.source === "const") {
    if (!isScalarValue(obj.value))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetch.${slot}.params.${key}.value must be scalar` });
    return { source: "const", value: obj.value };
  }
  if (obj.source === "payload" || obj.source === "state") {
    if (obj.path === undefined)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetch.${slot}.params.${key}.path is required` });
    return { source: obj.source, path: obj.path, ...(isScalarValue(obj.fallback) ? { fallback: obj.fallback } : {}) };
  }
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetch.${slot}.params.${key}.source invalid` });
};

export const decodePrefetchCore = (raw: JcsValue): Readonly<Record<string, PrefetchBindingSpec>> | undefined => {
  if (!isJcsObject(raw)) return undefined;
  return fromEntries(
    objectEntries(raw).map(([k, v]) => {
      if (!isJcsObject(v)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetch.${k} must be object` });
      const obj = decodeStruct(v, { view_id: { kind: "string" }, params: { kind: "object", optional: true } }, { label: `prefetch.${k}` });
      const params =
        obj.params !== undefined
          ? fromEntries(objectEntries(obj.params).map(([pk, pv]) => [pk, decodePrefetchParamCore(k, pk, pv)]))
          : undefined;
      return [k, { view_id: obj.view_id, ...(params !== undefined ? { params } : {}) }];
    }),
  );
};

export const decodeIndexesCore = (value: JcsValue | undefined): readonly (string | readonly string[])[] => {
  if (value === undefined || value === null) return [];
  if (!isArrayOf(value)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "indexes must be array" });
  return value.map((entry): string | readonly string[] => {
    if (typeof entry === "string") return entry;
    if (isArrayOf(entry) && entry.every((s): s is string => typeof s === "string")) return entry;
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "indexes entries must be string | string[]" });
  });
};

const HANDLER_SPEC_BASE = {
  schema: { kind: "custom", decode: (value: JcsValue) => decodeCellSchemaCore(value) },
  require_clean: { kind: "boolean" },
  transitions: { kind: "custom", optional: true, decode: (value: JcsValue) => decodeTransitionsCore(value, "transitions") },
} as const;

export const CELL_IDENTITY_SPEC = {
  summary: { kind: "string", optional: true },
  supersedes: { kind: "string", optional: true },
  schema_ver: { kind: "int", min: 0 },
  concurrency: { kind: "custom", decode: (value: JcsValue): CellConcurrency => decodeCellConcurrencyCore(value) },
} as const;

export const CELL_HANDLERS_SPEC = {
  messages: { kind: "record", values: { kind: "custom", decode: (value: JcsValue): CellMessageManifest => decodeCellMessageCore(value) } },
  subscribes: {
    kind: "record",
    values: { kind: "custom", decode: (value: JcsValue): CellSubscribeManifest => decodeCellSubscribeCore(value) },
  },
} as const;

export const decodeCellMessageCore = (raw: JcsValue): CellMessageManifest => {
  const obj = decodeStruct(
    raw,
    {
      ...HANDLER_SPEC_BASE,
      prefetch: { kind: "custom", optional: true, decode: (value) => decodePrefetchCore(value) },
      require_right: { kind: "string", optional: true },
    },
    { label: "message" },
  );
  return {
    schema: obj.schema,
    require_clean: obj.require_clean,
    ...optField("prefetch", obj.prefetch),
    ...optField("require_right", obj.require_right),
    ...optField("transitions", obj.transitions),
  };
};

export const decodeCellSubscribeCore = (raw: JcsValue): CellSubscribeManifest => {
  const obj = decodeStruct(raw, HANDLER_SPEC_BASE, { label: "subscribe" });
  return {
    schema: obj.schema,
    require_clean: obj.require_clean,
    ...optField("transitions", obj.transitions),
  };
};

export function decodeCellManifestCore(raw: JcsValue): CellManifest {
  const obj = decodeStruct(
    raw,
    {
      id: { kind: "string", non_empty: true },
      ...MODULE_FIELD_SPEC,
      doc: { kind: "string" },
      ...CELL_IDENTITY_SPEC,
      retired: { kind: "boolean" },
      indexes: { kind: "custom", decode: (value) => decodeIndexesCore(value) },
      prefetch: { kind: "custom", optional: true, decode: (value) => decodePrefetchCore(value) },
      state_schema: { kind: "custom", nullable: true, decode: (value) => decodeCellSchemaCore(value) },
      required_rights: { kind: "array", items: { kind: "string" } },
      limits: {
        kind: "struct",
        fields: { turn_budget_ceiling: { kind: "int", min: 1, optional: true } },
      },
      meta: { kind: "custom", optional: true, decode: (value) => decodeSchemaMetaMapCore(value, "meta") },
      ...CELL_HANDLERS_SPEC,
    },
    { label: "cell manifest" },
  );
  const limits: CellLimits = obj.limits.turn_budget_ceiling !== undefined ? { turn_budget_ceiling: obj.limits.turn_budget_ceiling } : {};
  const moduleFields = decodeModuleFieldsOfCore(obj, obj.id, "cell manifest");
  return {
    id: obj.id,
    ...moduleFields,
    doc: obj.doc,
    ...optField("summary", obj.summary),
    ...optField("supersedes", obj.supersedes),
    schema_ver: obj.schema_ver,
    concurrency: obj.concurrency,
    retired: obj.retired,
    indexes: obj.indexes,
    ...(obj.prefetch !== undefined ? { prefetch: obj.prefetch } : {}),
    state_schema: obj.state_schema ?? null,
    required_rights: obj.required_rights,
    limits,
    ...(obj.meta !== undefined ? { meta: obj.meta } : {}),
    messages: obj.messages,
    subscribes: obj.subscribes,
  };
}

export const decodeCellFixtureCore = (raw: JcsValue): CellFixtureTurn => {
  const obj = decodeStruct(
    raw,
    {
      name: { kind: "string" },
      golden: { kind: "boolean" },
      schemaVer: { kind: "number", optional: true },
      state: { kind: "jcs", optional: true },
      message: { kind: "string" },
      payload: { kind: "jcs", optional: true },
      prefetched: optionalRecordSpecCore((k, v) => {
        if (!isJcsObject(v) || !isArrayOf(v["items"]) || !v["items"].every(isJcsObject))
          throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetched.${k}.items must be object[]` });
        return { items: v["items"] };
      }),
      taint: { kind: "enum", values: TAINT_VALUES, optional: true },
      ts: { kind: "number", optional: true },
      expectEffects: {
        kind: "array",
        items: {
          kind: "struct",
          fields: {
            kind: { kind: "enum", values: EFFECT_KINDS },
            target: { kind: "string", optional: true },
          },
        },
      },
    },
    { label: "fixture" },
  );
  if (obj.payload === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "fixture payload is required" });
  const expectEffects: readonly ExpectedEffectSpec[] = obj.expectEffects.map((e) => ({
    kind: e.kind,
    ...(e.target !== undefined ? { target: e.target } : {}),
  }));
  return {
    name: obj.name,
    golden: obj.golden,
    state: obj.state ?? null,
    payload: obj.payload,
    message: obj.message,
    ...(obj.schemaVer !== undefined ? { schemaVer: obj.schemaVer } : {}),
    ...(obj.prefetched !== undefined ? { prefetched: obj.prefetched } : {}),
    ...(obj.taint !== undefined ? { taint: obj.taint } : {}),
    ...(obj.ts !== undefined ? { ts: obj.ts } : {}),
    expectEffects,
  };
};

export function decodeCellFixturesCore(raw: JcsValue): readonly CellFixtureTurn[] {
  if (!isArrayOf(raw)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "fixtures must be an array" });
  return raw.map((entry) => decodeCellFixtureCore(entry));
}
