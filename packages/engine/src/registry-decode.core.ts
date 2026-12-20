import {
  AUTH_TYPES,
  type CellConcurrency,
  type CellLifecycle,
  type CellMessageManifest,
  type CellSubscribeManifest,
  DELIVERY_MODES,
  EFFECT_KINDS,
  type ExpectedEffectSpec,
  HTTP_METHODS,
  type JcsObject,
  type JcsValue,
  type PrefetchBindingSpec,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryRefEdge,
  type RegistryViewColumn,
  type RegistryViewEntry,
  type ResourceOpSpec,
  type ResourceSpec,
  TAINT_VALUES,
  type TransitionPair,
  type VaultRef,
  WEBHOOK_SCHEMES,
  type WebhookSpec,
  createCapcliError,
  isPlainObject,
  optEnum,
  optNum,
  optStr,
  reqBool,
  reqEnum,
  reqNonNegInt,
  reqPlainObj,
  reqStr,
  reqStrArr,
} from "@capcli/protocol";
import { optSchema, reqEndpointRef, reqObjArr, reqRecordOf, reqSchema, toVaultRef } from "./registry-schema.core";

const VIEW_COLUMN_TYPES: readonly RegistryViewColumn["type"][] = ["string", "int", "number", "boolean", "json"];
const VIEW_FIELD_CLASSES: readonly RegistryViewColumn["field_class"][] = ["key", "identity", "semantic", "volatile", "secret", "noise"];

const decodeConcurrency = (rec: JcsObject): CellConcurrency => {
  const raw = reqPlainObj(rec, "concurrency");
  const mode = reqStr(raw, "mode");
  if (mode === "stateless" || mode === "singleton") return { mode };
  if (mode === "partitioned") return { mode, partition_by: reqStr(raw, "partition_by") };
  throw createCapcliError("E_CONTRACT_VIOLATION", "concurrency.mode must be stateless|singleton|partitioned");
};

const decodeLifecycle = (rec: JcsObject): CellLifecycle => {
  const raw = rec["lifecycle"];
  if (raw === undefined || raw === null) return { mode: "permanent" };
  if (!isPlainObject(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", "lifecycle must be a plain object");
  const mode = reqStr(raw, "mode");
  if (mode === "permanent") return { mode };
  if (mode === "ephemeral") return { mode, ttl_ms: reqNonNegInt(raw, "ttl_ms") };
  throw createCapcliError("E_CONTRACT_VIOLATION", "lifecycle.mode must be permanent|ephemeral");
};

const decodeTransitions = (value: JcsValue | undefined, label: string): readonly TransitionPair[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be transition array`);
  return value.map((pair): TransitionPair => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string")
      throw createCapcliError("E_CONTRACT_VIOLATION", `${label} entries must be [string, string]`);
    return [pair[0], pair[1]];
  });
};

const decodePrefetch = (raw: JcsObject): Readonly<Record<string, PrefetchBindingSpec>> =>
  Object.fromEntries(
    Object.entries(raw).map(([k, v]) => {
      if (!isPlainObject(v)) throw createCapcliError("E_CONTRACT_VIOLATION", `prefetch.${k} must be object`);
      return [k, { view_id: reqStr(v, "view_id") }];
    }),
  );

const decodeIndexes = (rec: JcsObject): readonly (string | readonly string[])[] => {
  const v = rec["indexes"];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw createCapcliError("E_CONTRACT_VIOLATION", "indexes must be array");
  return v.map((entry): string | readonly string[] => {
    if (typeof entry === "string") return entry;
    if (Array.isArray(entry) && entry.every((s): s is string => typeof s === "string")) return entry;
    throw createCapcliError("E_CONTRACT_VIOLATION", "indexes entries must be string | string[]");
  });
};

const decodeFixturePrefetch = (raw: JcsValue | undefined): RegistryFixtureEntry["prefetched"] => {
  if (!isPlainObject(raw)) return undefined;
  return Object.fromEntries(
    Object.entries(raw).map(([k, v]) => {
      if (!isPlainObject(v) || !Array.isArray(v["items"]) || !v["items"].every(isPlainObject))
        throw createCapcliError("E_CONTRACT_VIOLATION", `prefetched.${k}.items must be object[]`);
      return [k, { items: v["items"] }];
    }),
  );
};

const decodeFixture = (raw: JcsObject): RegistryFixtureEntry => {
  const schemaVer = optNum(raw, "schema_ver");
  const taint = optEnum(raw, "taint", TAINT_VALUES);
  const ts = optNum(raw, "ts");
  const payload = raw["payload"];
  if (payload === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", "fixture payload is required");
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
  const prefetchRaw = raw["prefetch"];
  return {
    doc: optStr(raw, "doc") ?? "",
    schema_ver: reqNonNegInt(raw, "schema_ver"),
    concurrency: decodeConcurrency(raw),
    lifecycle: decodeLifecycle(raw),
    ...(summary !== undefined ? { summary } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    ...(raw["retired"] === true ? { retired: true } : {}),
    required_rights: reqStrArr(raw, "required_rights"),
    ...(isPlainObject(prefetchRaw) ? { prefetch: decodePrefetch(prefetchRaw) } : {}),
    indexes: decodeIndexes(raw),
    refs:
      raw["refs"] === undefined
        ? []
        : reqObjArr(raw, "refs").map((r): RegistryRefEdge => ({ path: reqStr(r, "path"), target_cell: reqStr(r, "target_cell") })),
    outbound_edges: raw["outbound_edges"] === undefined ? [] : reqStrArr(raw, "outbound_edges"),
    transitions: Object.fromEntries(
      reqRecordOf(raw, "transitions").map(([msg, pairs]) => [msg, decodeTransitions(pairs["entries"] ?? pairs, `transitions.${msg}`)]),
    ),
    state_schema: optSchema(raw, "state_schema"),
    messages: Object.fromEntries(reqRecordOf(raw, "messages").map(([msg, spec]) => [msg, decodeMessage(spec)])),
    subscribes: Object.fromEntries(reqRecordOf(raw, "subscribes").map(([sub, spec]) => [sub, decodeSubscribe(spec)])),
    fixtures: raw["fixtures"] === undefined ? [] : reqObjArr(raw, "fixtures").map(decodeFixture),
  };
};

export const decodeRegistryView = (raw: JcsObject): RegistryViewEntry => {
  const keyCell = optStr(raw, "key_cell");
  const priorityCol = optStr(raw, "priority_col");
  return {
    key_col: reqStr(raw, "key_col"),
    ...(keyCell !== undefined ? { key_cell: keyCell } : {}),
    ...(priorityCol !== undefined ? { priority_col: priorityCol } : {}),
    optional_params: reqStrArr(raw, "optional_params"),
    fence_cols: reqStrArr(raw, "fence_cols"),
    columns: reqObjArr(raw, "columns").map(
      (c): RegistryViewColumn => ({
        name: reqStr(c, "name"),
        type: reqEnum(c, "type", VIEW_COLUMN_TYPES),
        field_class: reqEnum(c, "field_class", VIEW_FIELD_CLASSES),
      }),
    ),
  };
};

const decodeWebhookVaultRef = (raw: JcsValue | undefined): VaultRef | readonly VaultRef[] => {
  if (typeof raw === "string") return toVaultRef(raw, "vaultRef");
  if (Array.isArray(raw) && raw.every((v): v is string => typeof v === "string")) return raw.map((v) => toVaultRef(v, "vaultRef"));
  throw createCapcliError("E_CONTRACT_VIOLATION", "webhook.vaultRef must be vault:// string or string[]");
};

const decodePayloadMap = (raw: JcsValue | undefined): Readonly<Record<string, string>> | undefined => {
  if (!isPlainObject(raw)) return undefined;
  return Object.fromEntries(
    Object.entries(raw).map(([k, v]) => {
      if (typeof v !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `payloadMap.${k} must be string`);
      return [k, v];
    }),
  );
};

const decodeWebhook = (raw: JcsObject): WebhookSpec => {
  const scopeKey = optStr(raw, "scopeKey");
  const scopeKeyFrom = optStr(raw, "scopeKeyFrom");
  if ((scopeKey === undefined) === (scopeKeyFrom === undefined))
    throw createCapcliError("E_CONTRACT_VIOLATION", "webhook requires exactly one of scopeKey | scopeKeyFrom");
  const partitionKeyFrom = optStr(raw, "partitionKeyFrom");
  const payloadMap = decodePayloadMap(raw["payloadMap"]);
  const base = {
    signatureHeader: reqStr(raw, "signatureHeader"),
    scheme: reqEnum(raw, "scheme", WEBHOOK_SCHEMES),
    vaultRef: decodeWebhookVaultRef(raw["vaultRef"]),
    toleranceSeconds: reqNonNegInt(raw, "toleranceSeconds"),
    target: reqStr(raw, "target"),
    ...(partitionKeyFrom !== undefined ? { partitionKeyFrom } : {}),
    ...(payloadMap !== undefined ? { payloadMap } : {}),
  };
  return scopeKey !== undefined ? { ...base, scopeKey } : { ...base, scopeKeyFrom: reqStr(raw, "scopeKeyFrom") };
};

export const decodeRegistryResource = (raw: JcsObject): ResourceSpec => {
  const http = reqPlainObj(raw, "http");
  const auth = reqPlainObj(http, "auth");
  const rateLimit = reqPlainObj(http, "rateLimit");
  const lockRaw = raw["openapi_lock"];
  const webhookRaw = raw["webhook"];
  return {
    id: reqStr(raw, "id"),
    http: {
      baseUrlRef: reqEndpointRef(http, "baseUrlRef"),
      auth: { type: reqEnum(auth, "type", AUTH_TYPES), vaultRef: toVaultRef(reqStr(auth, "vaultRef"), "auth.vaultRef") },
      rateLimit: { callsPerMin: reqNonNegInt(rateLimit, "callsPerMin"), callsPerMonth: reqNonNegInt(rateLimit, "callsPerMonth") },
    },
    ...(isPlainObject(lockRaw) ? { openapi_lock: { specSha256: reqStr(lockRaw, "specSha256"), ops: reqStrArr(lockRaw, "ops") } } : {}),
    operations: Object.fromEntries(
      reqRecordOf(raw, "operations").map(([op, spec]): readonly [string, ResourceOpSpec] => {
        const idempotencyHeader = optStr(spec, "idempotencyHeader");
        return [
          op,
          {
            method: reqEnum(spec, "method", HTTP_METHODS),
            path: reqStr(spec, "path"),
            delivery: reqEnum(spec, "delivery", DELIVERY_MODES),
            ...(idempotencyHeader !== undefined ? { idempotencyHeader } : {}),
            req: reqSchema(spec, "req"),
            res: reqSchema(spec, "res"),
            ...(spec["simMock"] !== undefined ? { simMock: spec["simMock"] } : {}),
          },
        ];
      }),
    ),
    ...(isPlainObject(webhookRaw) ? { webhook: decodeWebhook(webhookRaw) } : {}),
    vault_refs: reqStrArr(raw, "vault_refs").map((v) => toVaultRef(v, "vault_refs")),
  };
};
