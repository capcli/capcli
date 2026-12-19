import {
  AUTH_TYPES,
  type CellConcurrency,
  type CellLifecycle,
  type CellMessageManifest,
  type CellSubscribeManifest,
  DELIVERY_MODES,
  EFFECT_KINDS,
  type EndpointRef,
  type ExpectedEffectSpec,
  HTTP_METHODS,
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
  type SchemaLiteral,
  type SchemaMeta,
  type SchemaNode,
  type SchemaPrimitiveKind,
  TAINT_VALUES,
  type TransitionPair,
  type VaultRef,
  WEBHOOK_SCHEMES,
  type WebhookSpec,
  assertBundleSha64,
  createCapcliError,
  isPlainObject,
  optNum,
  optStr,
  reqBool,
  reqEnum,
  reqNonNegInt,
  reqPlainObj,
  reqStr,
  reqStrArr,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import type { EngineRegistry, EngineRegistryCell, EngineRegistryOp, EngineRegistryResource, EngineRegistryView } from "./driver.types";

const SCHEMA_PRIMITIVES: readonly SchemaPrimitiveKind[] = ["string", "int", "number", "boolean"];
const VIEW_COLUMN_TYPES: readonly RegistryViewColumn["type"][] = ["string", "int", "number", "boolean", "json"];
const VIEW_FIELD_CLASSES: readonly RegistryViewColumn["field_class"][] = ["key", "identity", "semantic", "volatile", "secret", "noise"];

const pick = <T extends string>(values: readonly T[], raw: string, label: string): T => {
  const hit = values.find((v) => v === raw);
  if (hit === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} ${raw}`, "engine");
  return hit;
};
const reqEnumOf = <T extends string>(rec: JcsObject, key: string, values: readonly T[]): T => pick(values, reqEnum(rec, key, values), key);
const optEnumOf = <T extends string>(rec: JcsObject, key: string, values: readonly T[]): T | undefined => {
  const raw = optStr(rec, key);
  return raw === undefined ? undefined : pick(values, raw, key);
};
const reqRecordOf = (rec: JcsObject, key: string): readonly (readonly [string, JcsObject])[] =>
  Object.entries(reqPlainObj(rec, key)).map(([k, v]) => {
    if (!isPlainObject(v)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key}.${k} must be a plain object`);
    return [k, v];
  });
const reqObjArr = (rec: JcsObject, key: string): readonly JcsObject[] => {
  const v = rec[key];
  if (!Array.isArray(v) || !v.every(isPlainObject)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be object[]`);
  return v;
};
const toVaultRef = (raw: string, label: string): VaultRef => {
  if (!raw.startsWith("vault://") || raw.length <= 8) throw createCapcliError("E_CONTRACT_VIOLATION", `${label} must be vault:// ref`);
  return `vault://${raw.slice(8)}`;
};
const reqEndpointRef = (rec: JcsObject, key: string): EndpointRef => {
  const raw = reqStr(rec, key);
  if (!raw.startsWith("endpoint://") || raw.length <= 11) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be endpoint:// ref`);
  return `endpoint://${raw.slice(11)}`;
};
const reqSchema = (rec: JcsObject, key: string): SchemaNode => {
  const v = rec[key];
  if (v === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} is required`);
  return decodeSchemaNode(v);
};
const optSchema = (rec: JcsObject, key: string): SchemaNode | null =>
  rec[key] === null || rec[key] === undefined ? null : decodeSchemaNode(rec[key]);
const reqPrimitive = (v: string): SchemaPrimitiveKind => {
  const hit = SCHEMA_PRIMITIVES.find((p) => p === v);
  if (hit === undefined) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema primitive ${v}`, "engine");
  return hit;
};
const decodeMeta = (v: JcsValue | undefined): SchemaMeta => {
  const out: {
    pii?: boolean;
    secret?: boolean;
    volatile?: boolean;
    noise?: boolean;
    indexed?: boolean;
    refCell?: string;
    doc?: string;
  } = {};
  if (!isJcsObject(v)) return out;
  if (typeof v["pii"] === "boolean") out.pii = v["pii"];
  if (typeof v["secret"] === "boolean") out.secret = v["secret"];
  if (typeof v["volatile"] === "boolean") out.volatile = v["volatile"];
  if (typeof v["noise"] === "boolean") out.noise = v["noise"];
  if (typeof v["indexed"] === "boolean") out.indexed = v["indexed"];
  if (typeof v["refCell"] === "string") out.refCell = v["refCell"];
  if (typeof v["doc"] === "string") out.doc = v["doc"];
  return out;
};

export function decodeSchemaNode(v: JcsValue): SchemaNode {
  if (!isJcsObject(v)) throw createCapcliError("E_SCHEMA_DRIFT", "schema node must be object", "engine");
  switch (v["kind"]) {
    case "primitive": {
      const rawPrimitive = v["primitive"];
      if (typeof rawPrimitive !== "string") {
        throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema primitive ${String(rawPrimitive)}`, "engine");
      }
      return { kind: "primitive", primitive: reqPrimitive(rawPrimitive), meta: decodeMeta(v["meta"]) };
    }
    case "enum": {
      const rawValues = v["values"];
      if (!Array.isArray(rawValues) || rawValues.length === 0) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema enum", "engine");
      const values: SchemaLiteral[] = [];
      for (const item of rawValues) {
        if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") {
          throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema enum value", "engine");
        }
        values.push(item);
      }
      const [head, ...tail] = values;
      if (head === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema enum", "engine");
      return { kind: "enum", values: [head, ...tail], meta: decodeMeta(v["meta"]) };
    }
    case "literal": {
      const value = v["value"];
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
        throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema literal", "engine");
      }
      return { kind: "literal", value, meta: decodeMeta(v["meta"]) };
    }
    case "array": {
      const items = v["items"];
      if (items === undefined || items === null) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema array", "engine");
      return { kind: "array", items: decodeSchemaNode(items), meta: decodeMeta(v["meta"]) };
    }
    case "object": {
      const propsRaw = v["properties"];
      const requiredRaw = v["required"];
      if (!isJcsObject(propsRaw)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema object properties", "engine");
      const properties: Record<string, SchemaNode> = {};
      for (const [k, prop] of Object.entries(propsRaw)) {
        if (prop === undefined || prop === null) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema object property", "engine");
        properties[k] = decodeSchemaNode(prop);
      }
      if (!Array.isArray(requiredRaw)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema object required", "engine");
      const required: string[] = [];
      for (const r of requiredRaw) {
        if (typeof r !== "string") throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema required field", "engine");
        required.push(r);
      }
      return { kind: "object", properties, required, additionalProperties: false, meta: decodeMeta(v["meta"]) };
    }
    case "optional": {
      const inner = v["inner"];
      if (inner === undefined || inner === null) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema optional", "engine");
      return { kind: "optional", inner: decodeSchemaNode(inner), meta: decodeMeta(v["meta"]) };
    }
    case "nullable": {
      const inner = v["inner"];
      if (inner === undefined || inner === null) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt schema nullable", "engine");
      return { kind: "nullable", inner: decodeSchemaNode(inner), meta: decodeMeta(v["meta"]) };
    }
    case "io_reply": {
      const resource = v["resource"];
      const op = v["op"];
      if (typeof resource !== "string" || typeof op !== "string") {
        throw createCapcliError("E_SCHEMA_DRIFT", "corrupt io_reply schema", "engine");
      }
      return { kind: "io_reply", resource, op, meta: decodeMeta(v["meta"]) };
    }
    default:
      throw createCapcliError("E_SCHEMA_DRIFT", `corrupt schema kind ${String(v["kind"])}`, "engine");
  }
}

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
const decodeFixture = (raw: JcsObject): RegistryFixtureEntry => {
  const schemaVer = optNum(raw, "schema_ver");
  const taint = optEnumOf(raw, "taint", TAINT_VALUES);
  const ts = optNum(raw, "ts");
  const prefetchedRaw = raw["prefetched"];
  const payload = raw["payload"];
  if (payload === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", "fixture payload is required");
  const prefetched = isPlainObject(prefetchedRaw)
    ? Object.fromEntries(
        Object.entries(prefetchedRaw).map(([k, v]) => {
          if (!isPlainObject(v) || !Array.isArray(v["items"]) || !v["items"].every(isPlainObject))
            throw createCapcliError("E_CONTRACT_VIOLATION", `prefetched.${k}.items must be object[]`);
          return [k, { items: v["items"] }];
        }),
      )
    : undefined;
  return {
    name: reqStr(raw, "name"),
    golden: reqBool(raw, "golden"),
    ...(schemaVer !== undefined ? { schema_ver: schemaVer } : {}),
    state: raw["state"] ?? null,
    payload,
    message: reqStr(raw, "message"),
    ...(prefetched !== undefined ? { prefetched } : {}),
    ...(taint !== undefined ? { taint } : {}),
    ...(ts !== undefined ? { ts } : {}),
    expect_effects: reqObjArr(raw, "expect_effects").map((e): ExpectedEffectSpec => {
      const target = optStr(e, "target");
      return { kind: reqEnumOf(e, "kind", EFFECT_KINDS), ...(target !== undefined ? { target } : {}) };
    }),
  };
};
const decodeMessage = (raw: JcsObject): CellMessageManifest => {
  const requireRight = optStr(raw, "require_right");
  const prefetchRaw = raw["prefetch"];
  const transitions = raw["transitions"] !== undefined ? decodeTransitions(raw["transitions"], "transitions") : undefined;
  return {
    schema: reqSchema(raw, "schema"),
    ...(isPlainObject(prefetchRaw) ? { prefetch: decodePrefetch(prefetchRaw) } : {}),
    require_clean: reqBool(raw, "require_clean"),
    ...(requireRight !== undefined ? { require_right: requireRight } : {}),
    ...(transitions !== undefined ? { transitions } : {}),
  };
};
const decodeSubscribe = (raw: JcsObject): CellSubscribeManifest => {
  const transitions = raw["transitions"] !== undefined ? decodeTransitions(raw["transitions"], "transitions") : undefined;
  return {
    schema: reqSchema(raw, "schema"),
    require_clean: reqBool(raw, "require_clean"),
    ...(transitions !== undefined ? { transitions } : {}),
  };
};
const decodeRegistryCell = (raw: JcsObject): RegistryCellEntry => {
  const summary = optStr(raw, "summary");
  const supersedes = optStr(raw, "supersedes");
  const prefetchRaw = raw["prefetch"];
  return {
    doc: optStr(raw, "doc") ?? "",
    ...(summary !== undefined ? { summary } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    schema_ver: reqNonNegInt(raw, "schema_ver"),
    concurrency: decodeConcurrency(raw),
    lifecycle: decodeLifecycle(raw),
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
const decodeRegistryView = (raw: JcsObject): RegistryViewEntry => {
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
        type: reqEnumOf(c, "type", VIEW_COLUMN_TYPES),
        field_class: reqEnumOf(c, "field_class", VIEW_FIELD_CLASSES),
      }),
    ),
  };
};
const decodeWebhook = (raw: JcsObject): WebhookSpec => {
  const scopeKey = optStr(raw, "scopeKey");
  const scopeKeyFrom = optStr(raw, "scopeKeyFrom");
  if ((scopeKey === undefined) === (scopeKeyFrom === undefined))
    throw createCapcliError("E_CONTRACT_VIOLATION", "webhook requires exactly one of scopeKey | scopeKeyFrom");
  const partitionKeyFrom = optStr(raw, "partitionKeyFrom");
  const payloadMapRaw = raw["payloadMap"];
  const vaultRefRaw = raw["vaultRef"];
  const vaultRef: VaultRef | readonly VaultRef[] =
    typeof vaultRefRaw === "string"
      ? toVaultRef(vaultRefRaw, "vaultRef")
      : Array.isArray(vaultRefRaw) && vaultRefRaw.every((v): v is string => typeof v === "string")
        ? vaultRefRaw.map((v) => toVaultRef(v, "vaultRef"))
        : (() => {
            throw createCapcliError("E_CONTRACT_VIOLATION", "webhook.vaultRef must be vault:// string or string[]");
          })();
  const base = {
    signatureHeader: reqStr(raw, "signatureHeader"),
    scheme: reqEnumOf(raw, "scheme", WEBHOOK_SCHEMES),
    vaultRef,
    toleranceSeconds: reqNonNegInt(raw, "toleranceSeconds"),
    target: reqStr(raw, "target"),
    ...(partitionKeyFrom !== undefined ? { partitionKeyFrom } : {}),
    ...(isPlainObject(payloadMapRaw)
      ? {
          payloadMap: Object.fromEntries(
            Object.entries(payloadMapRaw).map(([k, v]) => {
              if (typeof v !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `payloadMap.${k} must be string`);
              return [k, v];
            }),
          ),
        }
      : {}),
  };
  return scopeKey !== undefined ? { ...base, scopeKey } : { ...base, scopeKeyFrom: reqStr(raw, "scopeKeyFrom") };
};
const decodeRegistryResource = (raw: JcsObject): ResourceSpec => {
  const http = reqPlainObj(raw, "http");
  const auth = reqPlainObj(http, "auth");
  const rateLimit = reqPlainObj(http, "rateLimit");
  const lockRaw = raw["openapi_lock"];
  const webhookRaw = raw["webhook"];
  return {
    id: reqStr(raw, "id"),
    http: {
      baseUrlRef: reqEndpointRef(http, "baseUrlRef"),
      auth: { type: reqEnumOf(auth, "type", AUTH_TYPES), vaultRef: toVaultRef(reqStr(auth, "vaultRef"), "auth.vaultRef") },
      rateLimit: { callsPerMin: reqNonNegInt(rateLimit, "callsPerMin"), callsPerMonth: reqNonNegInt(rateLimit, "callsPerMonth") },
    },
    ...(isPlainObject(lockRaw) ? { openapi_lock: { specSha256: reqStr(lockRaw, "specSha256"), ops: reqStrArr(lockRaw, "ops") } } : {}),
    operations: Object.fromEntries(
      reqRecordOf(raw, "operations").map(([op, spec]): readonly [string, ResourceOpSpec] => {
        const idempotencyHeader = optStr(spec, "idempotencyHeader");
        return [
          op,
          {
            method: reqEnumOf(spec, "method", HTTP_METHODS),
            path: reqStr(spec, "path"),
            delivery: reqEnumOf(spec, "delivery", DELIVERY_MODES),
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

export function parseRegistryJsonCore(rawJson: string): RegistryJson {
  const parsed = parseJcs(rawJson);
  if (!isPlainObject(parsed)) throw createCapcliError("E_SCHEMA_DRIFT", "registry_json must be object", "engine");
  const bundleSha = assertBundleSha64(reqStr(parsed, "bundle_sha256"), "engine");
  return {
    bundle_sha256: bundleSha,
    cells: Object.fromEntries(reqRecordOf(parsed, "cells").map(([id, cell]) => [id, decodeRegistryCell(cell)])),
    views: Object.fromEntries(reqRecordOf(parsed, "views").map(([id, view]) => [id, decodeRegistryView(view)])),
    resources: Object.fromEntries(reqRecordOf(parsed, "resources").map(([id, res]) => [id, decodeRegistryResource(res)])),
  };
}

export function toEngineRegistryCore(reg: RegistryJson): EngineRegistry {
  const cells: Record<string, EngineRegistryCell> = {};
  for (const [cid, c] of Object.entries(reg.cells)) {
    cells[cid] = {
      schemaVer: c.schema_ver,
      concurrency: c.concurrency,
      requiredRights: c.required_rights,
      stateSchema: c.state_schema,
      transitions: c.transitions,
      messages: Object.fromEntries(
        Object.entries(c.messages).map(([m, spec]) => [
          m,
          {
            schema: spec.schema,
            requireClean: spec.require_clean,
            requireRight: spec.require_right,
            transitions: spec.transitions ?? [],
            prefetch: spec.prefetch ?? {},
          },
        ]),
      ),
      subscribes: Object.fromEntries(
        Object.entries(c.subscribes).map(([t, spec]) => [
          t,
          { schema: spec.schema, requireClean: spec.require_clean, transitions: spec.transitions ?? [] },
        ]),
      ),
      prefetch: c.prefetch ?? {},
      turnBudgetCeiling: null,
    };
  }
  const views: Record<string, EngineRegistryView> = {};
  for (const [vid, v] of Object.entries(reg.views)) {
    views[vid] = {
      keyCol: v.key_col,
      keyCell: v.key_cell,
      priorityCol: v.priority_col,
      optionalParams: v.optional_params,
      fenceCols: v.fence_cols,
      volatileCols: v.columns.filter((col) => col.field_class === "volatile").map((col) => col.name),
      secretCols: v.columns.filter((col) => col.field_class === "secret").map((col) => col.name),
    };
  }
  const resources: Record<string, EngineRegistryResource> = {};
  for (const [rid, r] of Object.entries(reg.resources)) {
    resources[rid] = {
      vaultRefs: r.vault_refs,
      operations: Object.fromEntries(
        Object.entries(r.operations).map(([op, spec]): readonly [string, EngineRegistryOp] => [
          op,
          {
            method: spec.method,
            path: spec.path,
            delivery: spec.delivery,
            idempotencyHeader: spec.idempotencyHeader,
            req: spec.req,
            res: spec.res,
            simMock: spec.simMock,
          },
        ]),
      ),
    };
  }
  return { bundleSha256: reg.bundle_sha256, cells, views, resources };
}

export const parseEngineRegistryCore = (rawJson: string): EngineRegistry => toEngineRegistryCore(parseRegistryJsonCore(rawJson));
