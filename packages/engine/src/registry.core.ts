import {
  AUTH_TYPES,
  type CellConcurrency,
  type CellMessageManifest,
  type CellSubscribeManifest,
  DELIVERY_MODES,
  DiagCode,
  EFFECT_KINDS,
  type EngineRegistryView,
  type ExpectedEffectSpec,
  type ExternalViewSpec,
  HTTP_METHODS,
  type JcsObject,
  type JcsValue,
  type PrefetchBindingSpec,
  type PrefetchParamBinding,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryJson,
  type RegistryRefEdge,
  type RegistryViewColumn,
  type RegistryViewEntry,
  type RegistryViewParam,
  type ResourceOpSpec,
  type ResourceSpec,
  SYSTEM_MANIFEST_VERSION,
  TAINT_VALUES,
  type TransitionPair,
  type VaultRef,
  WEBHOOK_SCHEMES,
  type WebhookSpec,
  assertBundleSha64,
  canonicalizeJcs,
  createCapcliError,
  fromEntries,
  isArrayOf,
  isJcsObject,
  objectEntries,
  optEnum,
  optNum,
  optStr,
  parseJcs,
  parseSystemManifest,
  reqBool,
  reqEnum,
  reqNonNegInt,
  reqPlainObj,
  reqPosInt,
  reqStr,
  reqStrArr,
  validateResourceSpec,
} from "@capcli/protocol";
import {
  decodeSchemaMetaMapCore,
  optSchema,
  reqEndpointRef,
  reqObjArr,
  reqRecordOf,
  reqSchema,
  toVaultRef,
} from "./registry-schema.core.js";
import type { EngineRegistry, EngineRegistryCell, EngineRegistryResource } from "./registry.types.js";

const VIEW_COLUMN_TYPES: readonly RegistryViewColumn["type"][] = ["string", "int", "number", "boolean", "json"];
const VIEW_FIELD_CLASSES: readonly RegistryViewColumn["field_class"][] = ["key", "identity", "semantic", "volatile", "secret", "noise"];

/** Single registry_json decoder: full field-by-field validation into RegistryJson. */
export function parseRegistryJsonCore(rawJson: string): RegistryJson {
  const parsed = parseJcs(rawJson);
  if (!isJcsObject(parsed))
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "registry_json must be object", culprit: "engine" });
  const bundleSha = assertBundleSha64(reqStr(parsed, "bundle_sha256"), "engine");
  const sys = parseSystemManifest(
    canonicalizeJcs({
      capcli_version: SYSTEM_MANIFEST_VERSION,
      limits: reqPlainObj(parsed, "limits"),
      blobs: reqPlainObj(parsed, "blobs"),
    }),
  );
  return {
    bundle_sha256: bundleSha,
    limits: sys.limits,
    blobs: sys.blobs,
    cells: fromEntries(reqRecordOf(parsed, "cells").map(([id, cell]) => [id, decodeRegistryCell(cell)])),
    views: fromEntries(reqRecordOf(parsed, "views").map(([id, view]) => [id, decodeRegistryView(view)])),
    resources: fromEntries(reqRecordOf(parsed, "resources").map(([id, res]) => [id, decodeRegistryResource(res)])),
    ...(parsed["external_views"] !== undefined
      ? {
          external_views: fromEntries(reqRecordOf(parsed, "external_views").map(([id, spec]) => [id, decodeExternalViewSpec(id, spec)])),
        }
      : {}),
  };
}

const decodeExternalViewSpec = (id: string, raw: JcsObject): ExternalViewSpec => {
  const provider = reqStr(raw, "provider");
  const view = reqStr(raw, "view");
  if (id !== `${provider}.${view}`)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `external_views key ${id} != ${provider}.${view}`,
      culprit: "engine",
    });
  const simMockRaw = raw["sim_mock"];
  if (!isArrayOf(simMockRaw) || !simMockRaw.every(isJcsObject))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `external_views.${id}.sim_mock must be object[]` });
  return {
    provider,
    view,
    doc: reqStr(raw, "doc"),
    taint_policy: reqEnum(raw, "taint_policy", ["aggregate", "clean_only"] as const),
    params: reqSchema(raw, "params"),
    row: reqSchema(raw, "row"),
    sim_mock: simMockRaw,
  };
};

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
  if (!isJcsObject(raw))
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
      if (!isJcsObject(v)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `prefetch.${k} must be object` });
      const paramsRaw = v["params"];
      const params = isJcsObject(paramsRaw)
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
  if (!isJcsObject(raw)) return undefined;
  return fromEntries(
    objectEntries(raw).map(([k, v]) => {
      if (!isJcsObject(v) || !isArrayOf(v["items"]) || !v["items"].every(isJcsObject))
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
  const require_right = optStr(raw, "require_right");
  const prefetchRaw = raw["prefetch"];
  const transitions = raw["transitions"] !== undefined ? decodeTransitions(raw["transitions"], "transitions") : undefined;
  return {
    schema: reqSchema(raw, "schema"),
    require_clean: reqBool(raw, "require_clean"),
    ...(isJcsObject(prefetchRaw) ? { prefetch: decodePrefetch(prefetchRaw) } : {}),
    ...(require_right !== undefined ? { require_right } : {}),
    ...(transitions !== undefined ? { transitions } : {}),
  };
};

const decodeSubscribe = (raw: JcsObject): CellSubscribeManifest => ({
  schema: reqSchema(raw, "schema"),
  require_clean: reqBool(raw, "require_clean"),
  ...(raw["transitions"] !== undefined ? { transitions: decodeTransitions(raw["transitions"], "transitions") } : {}),
});

const decodeRegistryCell = (raw: JcsObject): RegistryCellEntry => {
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
    ...(decodeSchemaMetaMapCore(raw["meta"]) !== undefined ? { meta: decodeSchemaMetaMapCore(raw["meta"]) } : {}),
    required_rights: reqStrArr(raw, "required_rights"),
    ...(isJcsObject(prefetchRaw) ? { prefetch: decodePrefetch(prefetchRaw) } : {}),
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
        ...(typeof c["nullable"] === "boolean" ? { nullable: c["nullable"] } : {}),
        ...(isArrayOf(c["values"]) && c["values"].every((v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
          ? { values: c["values"] }
          : {}),
      }),
    ),
  };
};

const decodeWebhookVaultRef = (raw: JcsValue | undefined): VaultRef | readonly VaultRef[] => {
  if (typeof raw === "string") return toVaultRef(raw, "vault_ref");
  if (isArrayOf(raw) && raw.every((v): v is string => typeof v === "string")) return raw.map((v) => toVaultRef(v, "vault_ref"));
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "webhook.vault_ref must be vault:// string or string[]" });
};

const decodePayloadMap = (raw: JcsValue | undefined): Readonly<Record<string, string>> | undefined => {
  if (!isJcsObject(raw)) return undefined;
  return fromEntries(
    objectEntries(raw).map(([k, v]) => {
      if (typeof v !== "string")
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `payload_map.${k} must be string` });
      return [k, v];
    }),
  );
};

const decodeWebhook = (raw: JcsObject): WebhookSpec => {
  const scope_key = optStr(raw, "scope_key");
  const scope_key_from = optStr(raw, "scope_key_from");
  if ((scope_key === undefined) === (scope_key_from === undefined))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "webhook requires exactly one of scope_key | scope_key_from" });
  const partition_key_from = optStr(raw, "partition_key_from");
  const payload_map = decodePayloadMap(raw["payload_map"]);
  const base = {
    signature_header: reqStr(raw, "signature_header"),
    scheme: reqEnum(raw, "scheme", WEBHOOK_SCHEMES),
    vault_ref: decodeWebhookVaultRef(raw["vault_ref"]),
    tolerance_seconds: reqNonNegInt(raw, "tolerance_seconds"),
    target: reqStr(raw, "target"),
    ...(partition_key_from !== undefined ? { partition_key_from } : {}),
    ...(payload_map !== undefined ? { payload_map } : {}),
  };
  return scope_key !== undefined ? { ...base, scope_key } : { ...base, scope_key_from: reqStr(raw, "scope_key_from") };
};

const decodeRegistryResource = (raw: JcsObject): ResourceSpec => {
  const http = reqPlainObj(raw, "http");
  const auth = reqPlainObj(http, "auth");
  const rate_limit = reqPlainObj(http, "rate_limit");
  const lockRaw = raw["openapi_lock"];
  const webhookRaw = raw["webhook"];
  return {
    id: reqStr(raw, "id"),
    http: {
      base_url_ref: reqEndpointRef(http, "base_url_ref"),
      auth: { type: reqEnum(auth, "type", AUTH_TYPES), vault_ref: toVaultRef(reqStr(auth, "vault_ref"), "auth.vault_ref") },
      rate_limit: {
        calls_per_min: reqNonNegInt(rate_limit, "calls_per_min"),
        calls_per_month: reqNonNegInt(rate_limit, "calls_per_month"),
      },
    },
    ...(isJcsObject(lockRaw) ? { openapi_lock: { spec_sha256: reqStr(lockRaw, "spec_sha256"), ops: reqStrArr(lockRaw, "ops") } } : {}),
    operations: fromEntries(
      reqRecordOf(raw, "operations").map(([op, spec]): readonly [string, ResourceOpSpec] => {
        const idempotency_header = optStr(spec, "idempotency_header");
        return [
          op,
          {
            method: reqEnum(spec, "method", HTTP_METHODS),
            path: reqStr(spec, "path"),
            delivery: reqEnum(spec, "delivery", DELIVERY_MODES),
            ...(idempotency_header !== undefined ? { idempotency_header } : {}),
            req: reqSchema(spec, "req"),
            res: reqSchema(spec, "res"),
            ...(spec["sim_mock"] !== undefined ? { sim_mock: spec["sim_mock"] } : {}),
          },
        ];
      }),
    ),
    ...(isJcsObject(webhookRaw) ? { webhook: decodeWebhook(webhookRaw) } : {}),
    vault_refs: reqStrArr(raw, "vault_refs").map((v) => toVaultRef(v, "vault_refs")),
  };
};

/**
 * Single resource-spec decoder for unknown staged descriptors: structural
 * decode (schema nodes, webhook, vault refs) plus the protocol semantic
 * validator. Throws on any malformed field; callers map to their diagnostic.
 */
export function decodeResourceSpecCore(raw: unknown): ResourceSpec {
  if (!isJcsObject(raw))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "resource spec must be object", culprit: "cell" });
  const spec = decodeRegistryResource(raw);
  validateResourceSpec(spec);
  return spec;
}

export const engineRegistryViewOf = (v: RegistryViewEntry): EngineRegistryView => ({
  keyCol: v.key_col,
  keyCell: v.key_cell,
  priorityCol: v.priority_col,
  optionalParams: v.optional_params,
  ...(v.params !== undefined ? { params: v.params } : {}),
  columns: v.columns,
  fenceCols: v.fence_cols,
  volatileCols: v.columns.filter((col) => col.field_class === "volatile").map((col) => col.name),
  secretCols: v.columns.filter((col) => col.field_class === "secret").map((col) => col.name),
  rootOnly: v.root_only === true,
});

function toEngineRegistryCore(reg: RegistryJson): EngineRegistry {
  const cells: Record<string, EngineRegistryCell> = {};
  for (const [cid, c] of objectEntries(reg.cells)) {
    cells[cid] = {
      schemaVer: c.schema_ver,
      concurrency: c.concurrency,
      requiredRights: c.required_rights,
      stateSchema: c.state_schema,
      transitions: c.transitions,
      prefetch: c.prefetch ?? {},
      turnBudgetCeiling: c.turn_budget_ceiling ?? null,
      messages: c.messages,
      subscribes: c.subscribes,
      ...(c.meta !== undefined ? { meta: c.meta } : {}),
    };
  }
  const views: Record<string, EngineRegistryView> = {};
  for (const [vid, v] of objectEntries(reg.views)) views[vid] = engineRegistryViewOf(v);
  const resources: Record<string, EngineRegistryResource> = {};
  for (const [rid, r] of objectEntries(reg.resources)) {
    resources[rid] = {
      vaultRefs: r.vault_refs,
      operations: r.operations,
      rateLimit: { callsPerMin: r.http.rate_limit.calls_per_min, callsPerMonth: r.http.rate_limit.calls_per_month },
    };
  }
  return {
    bundleSha256: reg.bundle_sha256,
    limits: reg.limits,
    blobs: reg.blobs,
    cells,
    views,
    resources,
    externalViews: reg.external_views ?? {},
  };
}

export const parseEngineRegistryCore = (rawJson: string): EngineRegistry => toEngineRegistryCore(parseRegistryJsonCore(rawJson));
