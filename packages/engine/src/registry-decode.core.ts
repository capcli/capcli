import {
  type CellConcurrency,
  type CellMessageManifest,
  type CellSubscribeManifest,
  DiagCode,
  EFFECT_KINDS,
  type ExpectedEffectSpec,
  type JcsObject,
  type JcsValue,
  type PrefetchBindingSpec,
  type PrefetchParamBinding,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryRefEdge,
  type RegistryViewColumn,
  type RegistryViewEntry,
  type RegistryViewParam,
  TAINT_VALUES,
  type TransitionPair,
  createCapcliError,
  fromEntries,
  isArrayOf,
  isPlainObject,
  objectEntries,
  optEnum,
  optNum,
  optStr,
  reqBool,
  reqEnum,
  reqNonNegInt,
  reqPlainObj,
  reqPosInt,
  reqStr,
  reqStrArr,
} from "@capcli/protocol";
import { optSchema, reqObjArr, reqRecordOf, reqSchema } from "./registry-schema.core.js";

const VIEW_COLUMN_TYPES: readonly RegistryViewColumn["type"][] = ["string", "int", "number", "boolean", "json"];
const VIEW_FIELD_CLASSES: readonly RegistryViewColumn["field_class"][] = ["key", "identity", "semantic", "volatile", "secret", "noise"];

const decodeConcurrency = (rec: JcsObject): CellConcurrency => {
  const raw = reqPlainObj(rec, "concurrency");
  const mode = reqStr(raw, "mode");
  if (mode === "stateless" || mode === "singleton") return { mode };
  if (mode === "partitioned") return { mode, partition_by: reqStr(raw, "partition_by") };
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "concurrency.mode must be stateless|singleton|partitioned" });
};

const decodeTransitions = (value: JcsValue | undefined, label: string): readonly TransitionPair[] => {
  if (value === undefined) return [];
  if (!isArrayOf(value)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${label} must be transition array` });
  return value.map((pair): TransitionPair => {
    if (!isArrayOf(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string")
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${label} entries must be [string, string]` });
    return [pair[0], pair[1]];
  });
};

const isScalarValue = (v: JcsValue | undefined): v is string | number | boolean | null =>
  v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";

const decodePrefetchParam = (slot: string, key: string, raw: JcsValue): PrefetchParamBinding => {
  if (!isPlainObject(raw))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetch.${slot}.params.${key} must be object` });
  const source = reqStr(raw, "source");
  if (source === "const") {
    const value = raw["value"];
    if (!isScalarValue(value))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetch.${slot}.params.${key}.value must be scalar` });
    return { source, value };
  }
  if (source === "payload" || source === "state") {
    const fallback = raw["fallback"];
    return {
      source,
      path: reqStr(raw, "path"),
      ...(isScalarValue(fallback) ? { fallback } : {}),
    };
  }
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetch.${slot}.params.${key}.source invalid` });
};

const decodePrefetch = (raw: JcsObject): Readonly<Record<string, PrefetchBindingSpec>> =>
  fromEntries(
    objectEntries(raw).map(([k, v]) => {
      if (!isPlainObject(v)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetch.${k} must be object` });
      const paramsRaw = v["params"];
      const params = isPlainObject(paramsRaw)
        ? fromEntries(objectEntries(paramsRaw).map(([pk, pv]) => [pk, decodePrefetchParam(k, pk, pv)]))
        : undefined;
      return [k, { view_id: reqStr(v, "view_id"), ...(params !== undefined ? { params } : {}) }];
    }),
  );

const decodeIndexes = (rec: JcsObject): readonly (string | readonly string[])[] => {
  const v = rec["indexes"];
  if (v === undefined || v === null) return [];
  if (!isArrayOf(v)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "indexes must be array" });
  return v.map((entry): string | readonly string[] => {
    if (typeof entry === "string") return entry;
    if (isArrayOf(entry) && entry.every((s): s is string => typeof s === "string")) return entry;
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "indexes entries must be string | string[]" });
  });
};

const decodeFixturePrefetch = (raw: JcsValue | undefined): RegistryFixtureEntry["prefetched"] => {
  if (!isPlainObject(raw)) return undefined;
  return fromEntries(
    objectEntries(raw).map(([k, v]) => {
      if (!isPlainObject(v) || !isArrayOf(v["items"]) || !v["items"].every(isPlainObject))
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetched.${k}.items must be object[]` });
      return [k, { items: v["items"] }];
    }),
  );
};

const decodeFixture = (raw: JcsObject): RegistryFixtureEntry => {
  const schemaVer = optNum(raw, "schema_ver");
  const taint = optEnum(raw, "taint", TAINT_VALUES);
  const ts = optNum(raw, "ts");
  const payload = raw["payload"];
  if (payload === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "fixture payload is required" });
  const prefetched = decodeFixturePrefetch(raw["prefetched"]);
  return {
    name: reqStr(raw, "name"),
    golden: reqBool(raw, "golden"),
    state: raw["state"] ?? null,
    payload,
    message: reqStr(raw, "message"),
    ...(schemaVer !== undefined ? { schema_ver: schemaVer } : {}),
    ...(prefetched !== undefined ? { prefetched } : {}),
    ...(taint !== undefined ? { taint } : {}),
    ...(ts !== undefined ? { ts } : {}),
    expect_effects: reqObjArr(raw, "expect_effects").map((e): ExpectedEffectSpec => {
      const target = optStr(e, "target");
      return { kind: reqEnum(e, "kind", EFFECT_KINDS), ...(target !== undefined ? { target } : {}) };
    }),
  };
};

const decodeMessage = (raw: JcsObject): CellMessageManifest => {
  const requireRight = optStr(raw, "require_right");
  const prefetchRaw = raw["prefetch"];
  const transitions = raw["transitions"] !== undefined ? decodeTransitions(raw["transitions"], "transitions") : undefined;
  return {
    schema: reqSchema(raw, "schema"),
    require_clean: reqBool(raw, "require_clean"),
    ...(isPlainObject(prefetchRaw) ? { prefetch: decodePrefetch(prefetchRaw) } : {}),
    ...(requireRight !== undefined ? { require_right: requireRight } : {}),
    ...(transitions !== undefined ? { transitions } : {}),
  };
};

const decodeSubscribe = (raw: JcsObject): CellSubscribeManifest => ({
  schema: reqSchema(raw, "schema"),
  require_clean: reqBool(raw, "require_clean"),
  ...(raw["transitions"] !== undefined ? { transitions: decodeTransitions(raw["transitions"], "transitions") } : {}),
});

export const decodeRegistryCell = (raw: JcsObject): RegistryCellEntry => {
  const summary = optStr(raw, "summary");
  const supersedes = optStr(raw, "supersedes");
  const turnBudgetCeiling = raw["turn_budget_ceiling"] !== undefined ? reqPosInt(raw, "turn_budget_ceiling") : undefined;
  const prefetchRaw = raw["prefetch"];
  return {
    doc: optStr(raw, "doc") ?? "",
    schema_ver: reqNonNegInt(raw, "schema_ver"),
    concurrency: decodeConcurrency(raw),
    ...(summary !== undefined ? { summary } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    ...(raw["retired"] === true ? { retired: true } : {}),
    ...(turnBudgetCeiling !== undefined ? { turn_budget_ceiling: turnBudgetCeiling } : {}),
    required_rights: reqStrArr(raw, "required_rights"),
    ...(isPlainObject(prefetchRaw) ? { prefetch: decodePrefetch(prefetchRaw) } : {}),
    indexes: decodeIndexes(raw),
    refs:
      raw["refs"] === undefined
        ? []
        : reqObjArr(raw, "refs").map((r): RegistryRefEdge => ({ path: reqStr(r, "path"), target_cell: reqStr(r, "target_cell") })),
    outbound_edges: raw["outbound_edges"] === undefined ? [] : reqStrArr(raw, "outbound_edges"),
    transitions: fromEntries(
      objectEntries(reqPlainObj(raw, "transitions")).map(([msg, pairs]) => [msg, decodeTransitions(pairs, `transitions.${msg}`)]),
    ),
    state_schema: optSchema(raw, "state_schema"),
    messages: fromEntries(reqRecordOf(raw, "messages").map(([msg, spec]) => [msg, decodeMessage(spec)])),
    subscribes: fromEntries(reqRecordOf(raw, "subscribes").map(([sub, spec]) => [sub, decodeSubscribe(spec)])),
    fixtures: raw["fixtures"] === undefined ? [] : reqObjArr(raw, "fixtures").map(decodeFixture),
  };
};

export const decodeRegistryView = (raw: JcsObject): RegistryViewEntry => {
  const keyCell = optStr(raw, "key_cell");
  const priorityCol = optStr(raw, "priority_col");
  if (raw["root_only"] !== undefined && typeof raw["root_only"] !== "boolean")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "view root_only must be boolean" });
  return {
    key_col: reqStr(raw, "key_col"),
    ...(keyCell !== undefined ? { key_cell: keyCell } : {}),
    ...(priorityCol !== undefined ? { priority_col: priorityCol } : {}),
    optional_params: reqStrArr(raw, "optional_params"),
    ...(raw["params"] !== undefined
      ? {
          params: reqObjArr(raw, "params").map(
            (p): RegistryViewParam => ({
              name: reqStr(p, "name"),
              type: reqEnum(p, "type", VIEW_COLUMN_TYPES),
              optional: reqBool(p, "optional"),
            }),
          ),
        }
      : {}),
    fence_cols: reqStrArr(raw, "fence_cols"),
    ...(typeof raw["root_only"] === "boolean" ? { root_only: raw["root_only"] } : {}),
    columns: reqObjArr(raw, "columns").map(
      (c): RegistryViewColumn => ({
        name: reqStr(c, "name"),
        type: reqEnum(c, "type", VIEW_COLUMN_TYPES),
        field_class: reqEnum(c, "field_class", VIEW_FIELD_CLASSES),
      }),
    ),
  };
};
