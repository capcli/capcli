import { EFFECT_KINDS, TAINT_VALUES } from "./constants.core.js";
import { decodeStruct, optField, optionalRecordSpecCore } from "./decode.core.js";
import { DiagCode, contractFail, createCapcliError, decodeFail } from "./diagnostics.core.js";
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
} from "./engine.types.js";
import { fromEntries, isArrayOf, isJcsObject, objectEntries } from "./record.core.js";
import { decodeSchemaMetaMapCore, decodeSchemaNodeCore } from "./schema.core.js";
import type { JcsValue, SchemaNode } from "./wire.types.js";

export const decodeCellSchemaCore = (value: JcsValue): SchemaNode =>
  decodeSchemaNodeCore(value, "registry schema", decodeFail(DiagCode.E_SCHEMA_DRIFT, "engine"));

const CONCURRENCY_MODES: readonly CellConcurrency["mode"][] = Object.freeze(["stateless", "singleton", "partitioned"] as const);

export function decodeCellConcurrencyCore(
  raw: unknown,
  label = "concurrency",
  fail: (message: string) => never = contractFail,
): CellConcurrency {
  const spec = decodeStruct(
    raw,
    {
      mode: { kind: "enum", values: CONCURRENCY_MODES, label: `${label}.mode` },
      partition_by: { kind: "string", optional: true, non_empty: true, label: `${label}.partition_by` },
    },
    { label, fail },
  );
  if (spec.mode !== "partitioned") {
    if (spec.partition_by !== undefined) return fail(`unknown ${label} key "partition_by"; closed schema allows only: mode`);
    return { mode: spec.mode };
  }
  if (spec.partition_by === undefined) return fail(`${label}.partition_by must be a non-empty string`);
  return { mode: spec.mode, partition_by: spec.partition_by };
}

export function decodeTransitionsCore(
  value: unknown,
  label: string,
  fail: (message: string) => never = contractFail,
): readonly TransitionPair[] {
  if (!isArrayOf(value)) return fail(`${label} must be transition array`);
  return value.map((pair, index): TransitionPair => {
    if (!isArrayOf(pair) || pair.length !== 2) return fail(`${label}[${index}] must be a pair`);
    const [from, to] = pair;
    if (typeof from !== "string" || from.length === 0 || typeof to !== "string" || to.length === 0)
      return fail(`${label}[${index}] must be a pair of non-empty strings`);
    return [from, to];
  });
}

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
  return decodeStruct(
    { prefetch: raw },
    {
      prefetch: {
        kind: "record",
        label: "prefetch",
        values: {
          kind: "custom",
          decode: (value: JcsValue, label: string): PrefetchBindingSpec => {
            const slot = label.slice("prefetch.".length);
            if (!isJcsObject(value))
              throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetch.${slot} must be object` });
            const obj = decodeStruct(
              value,
              { view_id: { kind: "string" }, params: { kind: "object", optional: true } },
              { label: `prefetch.${slot}` },
            );
            const params =
              obj.params !== undefined
                ? fromEntries(objectEntries(obj.params).map(([pk, pv]) => [pk, decodePrefetchParamCore(slot, pk, pv)]))
                : undefined;
            return { view_id: obj.view_id, ...(params !== undefined ? { params } : {}) };
          },
        },
      },
    },
    { label: "prefetch" },
  ).prefetch;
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
  return {
    id: obj.id,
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
      schema_ver: { kind: "number", optional: true },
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
      expect_effects: {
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
  const expect_effects: readonly ExpectedEffectSpec[] = obj.expect_effects.map((e) => ({
    kind: e.kind,
    ...(e.target !== undefined ? { target: e.target } : {}),
  }));
  return {
    name: obj.name,
    golden: obj.golden,
    state: obj.state ?? null,
    payload: obj.payload,
    message: obj.message,
    ...(obj.schema_ver !== undefined ? { schema_ver: obj.schema_ver } : {}),
    ...(obj.prefetched !== undefined ? { prefetched: obj.prefetched } : {}),
    ...(obj.taint !== undefined ? { taint: obj.taint } : {}),
    ...(obj.ts !== undefined ? { ts: obj.ts } : {}),
    expect_effects,
  };
};

export function decodeCellFixturesCore(raw: JcsValue): readonly CellFixtureTurn[] {
  if (!isArrayOf(raw)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "fixtures must be an array" });
  return raw.map((entry) => decodeCellFixtureCore(entry));
}
