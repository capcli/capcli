import { decodeSchemaNode } from "@capcli/engine";
import {
  type CellConcurrency,
  type CellLifecycle,
  type CellMessageManifest,
  type CellSubscribeManifest,
  type EndpointRef,
  type ExpectedEffectSpec,
  type JcsObject,
  type JcsValue,
  type PrefetchBindingSpec,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryJson,
  type RegistryRefEdge,
  type RegistryViewColumn,
  type RegistryViewEntry,
  type ResourceOpSpec,
  type ResourceSpec,
  type SchemaNode,
  type TransitionPair,
  type VaultRef,
  type WebhookSpec,
  AUTH_TYPES,
  DELIVERY_MODES,
  EFFECT_KINDS,
  HTTP_METHODS,
  TAINT_VALUES,
  WEBHOOK_SCHEMES,
  assertBundleSha64,
  createCapcliError,
  isPlainObject,
  optNum,
  optStr,
  reqBool,
  reqNonNegInt,
  reqStr,
  reqStrArr,
} from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";

const VIEW_COLUMN_TYPES: readonly RegistryViewColumn["type"][] = ["string", "int", "number", "boolean", "json"];
const VIEW_FIELD_CLASSES: readonly RegistryViewColumn["field_class"][] = [
  "key",
  "identity",
  "semantic",
  "volatile",
  "secret",
  "noise",
];

const isOneOf = <T extends string>(values: readonly T[], s: string): s is T => values.some((v) => v === s);

const reqEnumOf = <T extends string>(rec: JcsObject, key: string, values: readonly T[]): T => {
  const raw = reqStr(rec, key);
  if (!isOneOf(values, raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be one of: ${values.join(", ")}`);
  return raw;
};

const optEnumOf = <T extends string>(rec: JcsObject, key: string, values: readonly T[]): T | undefined => {
  const raw = optStr(rec, key);
  if (raw === undefined) return undefined;
  if (!isOneOf(values, raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be one of: ${values.join(", ")}`);
  return raw;
};

const reqJcsObject = (rec: JcsObject, key: string): JcsObject => {
  const value = rec[key];
  if (!isPlainObject(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a plain object`);
  return value;
};

const optJcsObject = (rec: JcsObject, key: string): JcsObject | undefined => {
  if (rec[key] === undefined) return undefined;
  return reqJcsObject(rec, key);
};

const reqJcsValue = (rec: JcsObject, key: string): JcsValue => {
  const value = rec[key];
  if (value === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} is required`);
  return value;
};

const reqRecordOf = (rec: JcsObject, key: string): readonly (readonly [string, JcsObject])[] => {
  const value = reqJcsObject(rec, key);
  return Object.entries(value).map(([k, v]) => {
    if (!isPlainObject(v)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key}.${k} must be a plain object`);
    return [k, v] as const;
  });
};

const reqPlainObjArray = (rec: JcsObject, key: string): readonly JcsObject[] => {
  const value = rec[key];
  if (!Array.isArray(value) || !value.every((item): item is JcsObject => isPlainObject(item)))
    throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be an array of objects`);
  return value;
};

const reqVaultRefOf = (raw: string, label: string): VaultRef => {
  if (!raw.startsWith("vault://")) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be a vault:// ref`);
  return `vault://${raw.slice("vault://".length)}`;
};

const reqVaultRef = (rec: JcsObject, key: string): VaultRef => reqVaultRefOf(reqStr(rec, key), key);

const reqVaultRefArray = (rec: JcsObject, key: string): readonly VaultRef[] => {
  const value = rec[key];
  if (!Array.isArray(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be an array of vault:// refs`);
  return value.map((entry) => {
    if (typeof entry !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `${key} entries must be vault:// refs`);
    return reqVaultRefOf(entry, key);
  });
};

const reqVaultRefs = (rec: JcsObject, key: string): readonly VaultRef[] => reqVaultRefArray(rec, key);

const reqEndpointRef = (rec: JcsObject, key: string): EndpointRef => {
  const raw = reqStr(rec, key);
  if (!raw.startsWith("endpoint://")) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be an endpoint:// ref`);
  return `endpoint://${raw.slice("endpoint://".length)}`;
};

const reqSchemaNode = (rec: JcsObject, key: string): SchemaNode => decodeSchemaNode(reqJcsValue(rec, key));

const optSchemaNodeOrNull = (rec: JcsObject, key: string): SchemaNode | null =>
  rec[key] === null || rec[key] === undefined ? null : decodeSchemaNode(rec[key]);

const decodeConcurrency = (rec: JcsObject): CellConcurrency => {
  const raw = reqJcsObject(rec, "concurrency");
  const mode = reqStr(raw, "mode");
  if (mode === "stateless") return { mode };
  if (mode === "singleton") return { mode };
  if (mode === "partitioned") return { mode, partition_by: reqStr(raw, "partition_by") };
  throw createCapcliError("E_CONTRACT_VIOLATION", "concurrency.mode must be stateless|singleton|partitioned");
};

const decodeLifecycle = (rec: JcsObject): CellLifecycle => {
  const raw = reqJcsObject(rec, "lifecycle");
  const mode = reqStr(raw, "mode");
  if (mode === "permanent") return { mode };
  if (mode === "ephemeral") return { mode, ttl_ms: reqNonNegInt(raw, "ttl_ms") };
  throw createCapcliError("E_CONTRACT_VIOLATION", "lifecycle.mode must be permanent|ephemeral");
};

const decodeTransitionPairs = (rec: JcsObject, key: string): readonly TransitionPair[] => {
  const value = rec[key];
  if (!Array.isArray(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a transition array`);
  return value.map((pair): TransitionPair => {
    if (!Array.isArray(pair) || pair.length !== 2)
      throw createCapcliError("E_CONTRACT_VIOLATION", `${key} entries must be [from, to]`);
    const [from, to] = pair;
    if (typeof from !== "string" || typeof to !== "string")
      throw createCapcliError("E_CONTRACT_VIOLATION", `${key} entries must be string pairs`);
    return [from, to];
  });
};

const optTransitions = (rec: JcsObject): readonly TransitionPair[] | undefined =>
  rec["transitions"] === undefined ? undefined : decodeTransitionPairs(rec, "transitions");

const decodeIndexes = (rec: JcsObject): readonly (string | readonly string[])[] => {
  const value = rec["indexes"];
  if (!Array.isArray(value)) throw createCapcliError("E_CONTRACT_VIOLATION", "indexes must be an array");
  return value.map((entry): string | readonly string[] => {
    if (typeof entry === "string") return entry;
    if (Array.isArray(entry) && entry.every((s): s is string => typeof s === "string")) return entry;
    throw createCapcliError("E_CONTRACT_VIOLATION", "indexes entries must be strings or string arrays");
  });
};

const decodePrefetch = (raw: JcsObject): Readonly<Record<string, PrefetchBindingSpec>> =>
  Object.fromEntries(
    Object.entries(raw).map(([k, v]) => {
      if (!isPlainObject(v)) throw createCapcliError("E_CONTRACT_VIOLATION", `prefetch.${k} must be an object`);
      return [k, { view_id: reqStr(v, "view_id") } satisfies PrefetchBindingSpec];
    }),
  );

const optPrefetch = (rec: JcsObject): Readonly<Record<string, PrefetchBindingSpec>> | undefined => {
  const raw = optJcsObject(rec, "prefetch");
  return raw === undefined ? undefined : decodePrefetch(raw);
};

const decodeRefEdge = (raw: JcsObject): RegistryRefEdge => ({
  path: reqStr(raw, "path"),
  target_cell: reqStr(raw, "target_cell"),
});

const decodeExpectedEffect = (raw: JcsObject): ExpectedEffectSpec => {
  const target = optStr(raw, "target");
  return {
    kind: reqEnumOf(raw, "kind", EFFECT_KINDS),
    ...(target !== undefined ? { target } : {}),
  };
};

const decodePrefetchedItems = (raw: JcsObject): Readonly<Record<string, { readonly items: readonly JcsObject[] }>> =>
  Object.fromEntries(
    Object.entries(raw).map(([k, v]) => {
      if (!isPlainObject(v)) throw createCapcliError("E_CONTRACT_VIOLATION", `prefetched.${k} must be an object`);
      const items = v["items"];
      if (!Array.isArray(items) || !items.every((item): item is JcsObject => isPlainObject(item)))
        throw createCapcliError("E_CONTRACT_VIOLATION", `prefetched.${k}.items must be object arrays`);
      return [k, { items }];
    }),
  );

const decodeFixture = (raw: JcsObject): RegistryFixtureEntry => {
  const schemaVer = optNum(raw, "schema_ver");
  const taint = optEnumOf(raw, "taint", TAINT_VALUES);
  const ts = optNum(raw, "ts");
  const prefetched = optJcsObject(raw, "prefetched");
  return {
    name: reqStr(raw, "name"),
    golden: reqBool(raw, "golden"),
    ...(schemaVer !== undefined ? { schema_ver: schemaVer } : {}),
    state: raw["state"] ?? null,
    payload: reqJcsValue(raw, "payload"),
    message: reqStr(raw, "message"),
    ...(prefetched !== undefined ? { prefetched: decodePrefetchedItems(prefetched) } : {}),
    ...(taint !== undefined ? { taint } : {}),
    ...(ts !== undefined ? { ts } : {}),
    expect_effects: reqPlainObjArray(raw, "expect_effects").map(decodeExpectedEffect),
  };
};

const decodeMessage = (raw: JcsObject): CellMessageManifest => {
  const requireRight = optStr(raw, "require_right");
  const prefetch = optPrefetch(raw);
  const transitions = optTransitions(raw);
  return {
    schema: reqSchemaNode(raw, "schema"),
    ...(prefetch !== undefined ? { prefetch } : {}),
    require_clean: reqBool(raw, "require_clean"),
    ...(requireRight !== undefined ? { require_right: requireRight } : {}),
    ...(transitions !== undefined ? { transitions } : {}),
  };
};

const decodeSubscribe = (raw: JcsObject): CellSubscribeManifest => {
  const transitions = optTransitions(raw);
  return {
    schema: reqSchemaNode(raw, "schema"),
    require_clean: reqBool(raw, "require_clean"),
    ...(transitions !== undefined ? { transitions } : {}),
  };
};

const decodeCellEntry = (raw: JcsObject): RegistryCellEntry => {
  const summary = optStr(raw, "summary");
  const supersedes = optStr(raw, "supersedes");
  const retired = raw["retired"];
  const prefetch = optPrefetch(raw);
  return {
    doc: reqStr(raw, "doc"),
    ...(summary !== undefined ? { summary } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    schema_ver: reqNonNegInt(raw, "schema_ver"),
    concurrency: decodeConcurrency(raw),
    lifecycle: decodeLifecycle(raw),
    ...(retired === true ? { retired: true } : {}),
    required_rights: reqStrArr(raw, "required_rights"),
    ...(prefetch !== undefined ? { prefetch } : {}),
    indexes: decodeIndexes(raw),
    refs: reqPlainObjArray(raw, "refs").map(decodeRefEdge),
    outbound_edges: reqStrArr(raw, "outbound_edges"),
    transitions: Object.fromEntries(
      reqRecordOf(raw, "transitions").map(([msg, pairs]) => [msg, decodeTransitionPairs(pairs, "entries")]),
    ),
    state_schema: optSchemaNodeOrNull(raw, "state_schema"),
    messages: Object.fromEntries(reqRecordOf(raw, "messages").map(([msg, spec]) => [msg, decodeMessage(spec)])),
    subscribes: Object.fromEntries(reqRecordOf(raw, "subscribes").map(([sub, spec]) => [sub, decodeSubscribe(spec)])),
    fixtures: reqPlainObjArray(raw, "fixtures").map(decodeFixture),
  };
};

const decodeViewColumn = (raw: JcsObject): RegistryViewColumn => ({
  name: reqStr(raw, "name"),
  type: reqEnumOf(raw, "type", VIEW_COLUMN_TYPES),
  field_class: reqEnumOf(raw, "field_class", VIEW_FIELD_CLASSES),
});

const decodeViewEntry = (raw: JcsObject): RegistryViewEntry => {
  const keyCell = optStr(raw, "key_cell");
  const priorityCol = optStr(raw, "priority_col");
  return {
    key_col: reqStr(raw, "key_col"),
    ...(keyCell !== undefined ? { key_cell: keyCell } : {}),
    ...(priorityCol !== undefined ? { priority_col: priorityCol } : {}),
    optional_params: reqStrArr(raw, "optional_params"),
    fence_cols: reqStrArr(raw, "fence_cols"),
    columns: reqPlainObjArray(raw, "columns").map(decodeViewColumn),
  };
};

const decodeHttpTransport = (raw: JcsObject): ResourceSpec["http"] => {
  const rateLimit = reqJcsObject(raw, "rateLimit");
  return {
    baseUrlRef: reqEndpointRef(raw, "baseUrlRef"),
    auth: {
      type: reqEnumOf(reqJcsObject(raw, "auth"), "type", AUTH_TYPES),
      vaultRef: reqVaultRef(reqJcsObject(raw, "auth"), "vaultRef"),
    },
    rateLimit: {
      callsPerMin: reqNonNegInt(rateLimit, "callsPerMin"),
      callsPerMonth: reqNonNegInt(rateLimit, "callsPerMonth"),
    },
  };
};

const decodeOpSpec = (raw: JcsObject): ResourceOpSpec => {
  const idempotencyHeader = optStr(raw, "idempotencyHeader");
  const simMock = raw["simMock"];
  return {
    method: reqEnumOf(raw, "method", HTTP_METHODS),
    path: reqStr(raw, "path"),
    delivery: reqEnumOf(raw, "delivery", DELIVERY_MODES),
    ...(idempotencyHeader !== undefined ? { idempotencyHeader } : {}),
    req: reqSchemaNode(raw, "req"),
    res: reqSchemaNode(raw, "res"),
    ...(simMock !== undefined ? { simMock } : {}),
  };
};

const decodeWebhook = (raw: JcsObject): WebhookSpec => {
  const scopeKey = optStr(raw, "scopeKey");
  const scopeKeyFrom = optStr(raw, "scopeKeyFrom");
  if ((scopeKey === undefined) === (scopeKeyFrom === undefined))
    throw createCapcliError("E_CONTRACT_VIOLATION", "webhook needs exactly one of scopeKey | scopeKeyFrom");
  const partitionKeyFrom = optStr(raw, "partitionKeyFrom");
  const payloadMapRaw = optJcsObject(raw, "payloadMap");
  const vaultRefRaw = raw["vaultRef"];
  const vaultRef: VaultRef | readonly VaultRef[] =
    typeof vaultRefRaw === "string" ? reqVaultRef(raw, "vaultRef") : reqVaultRefArray(raw, "vaultRef");
  const base = {
    signatureHeader: reqStr(raw, "signatureHeader"),
    scheme: reqEnumOf(raw, "scheme", WEBHOOK_SCHEMES),
    vaultRef,
    toleranceSeconds: reqNonNegInt(raw, "toleranceSeconds"),
    target: reqStr(raw, "target"),
    ...(partitionKeyFrom !== undefined ? { partitionKeyFrom } : {}),
    ...(payloadMapRaw !== undefined
      ? {
          payloadMap: Object.fromEntries(
            Object.entries(payloadMapRaw).map(([k, v]) => {
              if (typeof v !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `payloadMap.${k} must be a string`);
              return [k, v] as const;
            }),
          ),
        }
      : {}),
  };
  if (scopeKey !== undefined) return { ...base, scopeKey, scopeKeyFrom: undefined };
  return { ...base, scopeKeyFrom: reqStr(raw, "scopeKeyFrom") };
};

const decodeResource = (raw: JcsObject): ResourceSpec => {
  const openapiLockRaw = optJcsObject(raw, "openapi_lock");
  const webhookRaw = optJcsObject(raw, "webhook");
  return {
    id: reqStr(raw, "id"),
    http: decodeHttpTransport(reqJcsObject(raw, "http")),
    ...(openapiLockRaw !== undefined
      ? { openapi_lock: { specSha256: reqStr(openapiLockRaw, "specSha256"), ops: reqStrArr(openapiLockRaw, "ops") } }
      : {}),
    operations: Object.fromEntries(reqRecordOf(raw, "operations").map(([op, spec]) => [op, decodeOpSpec(spec)])),
    ...(webhookRaw !== undefined ? { webhook: decodeWebhook(webhookRaw) } : {}),
    vault_refs: reqVaultRefs(raw, "vault_refs"),
  };
};

export function parseRegistryWireJsonCore(rawJson: string): RegistryJson {
  const parsed = parseJcs(rawJson);
  if (!isPlainObject(parsed)) throw createCapcliError("E_SCHEMA_DRIFT", "registry_json must be an object");
  const bundleSha = reqStr(parsed, "bundle_sha256");
  assertBundleSha64(bundleSha, "engine");
  return {
    bundle_sha256: bundleSha,
    cells: Object.fromEntries(reqRecordOf(parsed, "cells").map(([id, cell]) => [id, decodeCellEntry(cell)])),
    views: Object.fromEntries(reqRecordOf(parsed, "views").map(([id, view]) => [id, decodeViewEntry(view)])),
    resources: Object.fromEntries(reqRecordOf(parsed, "resources").map(([rid, res]) => [rid, decodeResource(res)])),
  };
}
