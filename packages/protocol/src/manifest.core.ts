import { parseJcsObjectCore } from "./codec.core.js";
import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, EFFECT_KINDS, FROZEN_LIMITS, SHA256_HEX_RE } from "./constants.core.js";
import { SYSTEM_MANIFEST_VERSION, TAINT_VALUES, assertEntityId, isModuleIdCore, isModuleIdQualifiedCore } from "./constants.core.js";
import { assertClosedKeys, decodeStruct, optField, optionalRecordSpecCore, reqObjValue } from "./decode.core.js";
import { DiagCode, contractFail, createCapcliError, decodeFail } from "./diagnostics.core.js";
import type { CellConcurrency, CellFixtureTurn, CellLimits, CellManifest, CellMessageManifest } from "./engine.types.js";
import type {
  CellSubscribeManifest,
  ExpectedEffectSpec,
  PrefetchBindingSpec,
  PrefetchParamBinding,
  TransitionPair,
} from "./engine.types.js";
import { fromEntries, isArrayOf, isJcsObject, objectEntries } from "./primitives.core.js";
import { decodeSchemaMetaMapCore, decodeSchemaNodeCore } from "./schema.core.js";
import type { SchemaDecodeFail } from "./schema.core.js";
import type { CapcliRootConfig, ExternalViewSpec, ModuleExportsSpec, ModuleManifestEntry, SystemBlobConfig } from "./system.types.js";
import type { SystemLimits, SystemManifest, TaintPolicy, VaultBackend } from "./system.types.js";
import type { JcsObject, JcsValue, SchemaNode } from "./wire.types.js";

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

export const STARTER_CONTRACTS_DTS: string = `declare module "@capcli/sdk" {
  interface CellMessages {}
  interface CellStates {}
  interface TopicMessages {}
  interface IoOperations {}
  interface Views {}
  interface ExternalViews {}
}

export {};
`;

const RFC_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

const expectPos = (raw: JcsObject, key: string, kind: "number" | "integer"): number => {
  const value = raw[key];
  const valid = typeof value === "number" && value > 0 && (kind === "integer" ? Number.isSafeInteger(value) : Number.isFinite(value));
  if (!valid) contractFail(`system.manifest limits.${key} must be a positive ${kind}`);
  return value;
};

const expectBoundedBytes = (raw: JcsObject, section: string, key: string): number => {
  const value = raw[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > FROZEN_LIMITS.MAX_RPC_BYTES) {
    contractFail(`system.manifest ${section}.${key} must be an integer 1..${FROZEN_LIMITS.MAX_RPC_BYTES}`);
  }
  return value;
};

const LIMIT_KINDS: Readonly<Record<keyof SystemLimits, "number" | "integer" | "bounded">> = {
  timeout_ms: "number",
  lease_ttl_ms: "number",
  max_attempts: "integer",
  max_prefetch_bytes: "number",
  max_call_egress_bytes: "number",
  max_indexes: "integer",
  max_webhook_payload_bytes: "bounded",
  dedup_ttl_ms: "number",
  max_pending_applies: "integer",
  max_journal_hot_days: "integer",
};

function parseLimits(raw: JcsValue): SystemLimits {
  const obj = reqObjValue(raw, "system.manifest limits");
  assertClosedKeys(obj, Object.keys(DEFAULT_SYSTEM_LIMITS), "system.manifest limits");
  return Object.freeze(
    fromEntries(
      objectEntries(LIMIT_KINDS).map(([key, kind]) => [
        key,
        kind === "bounded" ? expectBoundedBytes(obj, "limits", key) : expectPos(obj, key, kind),
      ]),
    ),
  );
}

const parseMaxUploadBytes = (raw: JcsObject): number => expectBoundedBytes(raw, "blobs", "max_upload_bytes");

const parseAllowedMime = (raw: JcsObject): readonly string[] => {
  const rawMime = raw["allowed_mime"];
  if (
    !isArrayOf(rawMime) ||
    rawMime.length === 0 ||
    !rawMime.every((item): item is string => typeof item === "string" && RFC_MIME_RE.test(item))
  ) {
    contractFail("system.manifest blobs.allowed_mime must be a non-empty RFC MIME list");
  }
  return Object.freeze([...new Set(rawMime.map((mime) => mime.toLowerCase()))]);
};

function parseBlobs(raw: JcsValue): SystemBlobConfig {
  const obj = reqObjValue(raw, "system.manifest blobs");
  assertClosedKeys(obj, Object.keys(DEFAULT_SYSTEM_BLOBS), "system.manifest blobs");
  const maxUpload = parseMaxUploadBytes(obj);
  const allowedMime = parseAllowedMime(obj);
  const strictIsolation = obj["strict_blob_isolation"];
  if (typeof strictIsolation !== "boolean") contractFail("system.manifest blobs.strict_blob_isolation must be boolean");
  return Object.freeze({
    max_upload_bytes: maxUpload,
    allowed_mime: allowedMime,
    strict_blob_isolation: strictIsolation,
  });
}

export function parseViewProvidersCore(raw: JcsValue | undefined, label: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!isArrayOf(raw) || !raw.every((item): item is string => typeof item === "string"))
    contractFail(`${label} view_providers must be an array of provider id strings`);
  const providers = raw.map((provider) => assertEntityId(provider, `${label} view_providers entry`));
  if (new Set(providers).size !== providers.length) contractFail(`${label} view_providers must be unique`);
  return Object.freeze(providers);
}

const MODULE_ENTRY_KEYS: readonly string[] = ["id", "source", "sha256", "exports"];
const MODULE_EXPORT_KEYS: readonly string[] = ["cells", "views", "external_views", "resources"];

const parseModuleExportList = (raw: JcsValue | undefined, moduleId: string, key: string, owner: string): readonly string[] => {
  const label = `${owner} modules.${moduleId}.exports.${key}`;
  if (!isArrayOf(raw) || !raw.every((item): item is string => typeof item === "string"))
    contractFail(`${label} must be an array of entity id strings`);
  for (const entry of raw) {
    const qualified =
      key === "external_views"
        ? entry.split(".").length === 2 &&
          isModuleIdQualifiedCore(entry.split(".")[0] ?? "", moduleId) &&
          isModuleIdCore(entry.split(".")[1] ?? "")
        : isModuleIdQualifiedCore(entry, moduleId);
    if (!qualified) contractFail(`${label} entry ${JSON.stringify(entry)} must be qualified as ${JSON.stringify(`${moduleId}__<local>`)}`);
  }
  if (new Set(raw).size !== raw.length) contractFail(`${label} must be unique`);
  return Object.freeze([...raw]);
};

const parseModuleExports = (raw: JcsValue | undefined, moduleId: string, owner: string): ModuleExportsSpec => {
  const obj = reqObjValue(raw, `${owner} modules.${moduleId}.exports`);
  assertClosedKeys(obj, MODULE_EXPORT_KEYS, `${owner} modules.${moduleId}.exports`);
  return Object.freeze({
    cells: parseModuleExportList(obj["cells"], moduleId, "cells", owner),
    views: parseModuleExportList(obj["views"], moduleId, "views", owner),
    external_views: parseModuleExportList(obj["external_views"], moduleId, "external_views", owner),
    resources: parseModuleExportList(obj["resources"], moduleId, "resources", owner),
  });
};

const parseModuleEntry = (raw: JcsValue, index: number, owner: string): ModuleManifestEntry => {
  const label = `${owner} modules[${index}]`;
  if (!isJcsObject(raw)) contractFail(`${label} must be an object`);
  assertClosedKeys(raw, MODULE_ENTRY_KEYS, label);
  const id = raw["id"];
  if (typeof id !== "string" || !isModuleIdCore(id))
    contractFail(`${label}.id ${JSON.stringify(id)} must be a snake_case module id without __`);
  const source = raw["source"];
  if (source !== `modules/${id}`) contractFail(`${label}.source must be ${JSON.stringify(`modules/${id}`)}`);
  const sha256 = raw["sha256"];
  if (typeof sha256 !== "string" || !SHA256_HEX_RE.test(sha256)) contractFail(`${label}.sha256 must be a lowercase 64-hex sha256 digest`);
  return Object.freeze({ id, source, sha256, exports: parseModuleExports(raw["exports"], id, owner) });
};

export function parseSystemModulesCore(raw: JcsValue | undefined, owner = "system.manifest"): readonly ModuleManifestEntry[] | undefined {
  if (raw === undefined) return undefined;
  if (!isArrayOf(raw)) contractFail(`${owner} modules must be an array of module entries`);
  const modules = raw.map((entry, index) => parseModuleEntry(entry, index, owner));
  const ids = modules.map((entry) => entry.id);
  if (new Set(ids).size !== ids.length) contractFail(`${owner} modules ids must be unique`);
  return Object.freeze(modules);
}

export function parseSystemManifest(rawJson: string | null): SystemManifest {
  if (rawJson === null) {
    return Object.freeze({
      capcli_version: SYSTEM_MANIFEST_VERSION,
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
    });
  }
  if (rawJson.length === 0 || rawJson.length > FROZEN_LIMITS.MAX_RPC_BYTES)
    contractFail(`system.manifest must be 1..${FROZEN_LIMITS.MAX_RPC_BYTES} bytes`);
  const doc = parseJcsObjectCore(rawJson, "system.manifest");
  assertClosedKeys(doc, ["capcli_version", "view_providers", "modules", "limits", "blobs"], "system.manifest");
  const version = doc["capcli_version"];
  if (typeof version !== "string" || version.length === 0) contractFail("system.manifest capcli_version must be a non-empty string");
  if (version !== SYSTEM_MANIFEST_VERSION)
    contractFail(`system.manifest capcli_version ${JSON.stringify(version)} does not match supported ${SYSTEM_MANIFEST_VERSION}`);
  const limitsRaw = doc["limits"];
  const blobsRaw = doc["blobs"];
  if (limitsRaw === undefined || blobsRaw === undefined) contractFail("system.manifest requires limits and blobs");
  const viewProviders = parseViewProvidersCore(doc["view_providers"], "system.manifest");
  const modules = parseSystemModulesCore(doc["modules"]);
  return Object.freeze({
    capcli_version: version,
    ...(viewProviders !== undefined ? { view_providers: viewProviders } : {}),
    ...(modules !== undefined ? { modules } : {}),
    limits: parseLimits(limitsRaw),
    blobs: parseBlobs(blobsRaw),
  });
}

export function parseRootConfig(rawJson: string | null): CapcliRootConfig | null {
  if (rawJson === null) return null;
  const doc = parseJcsObjectCore(rawJson, ".capcli-root");
  const decoded = decodeStruct(
    doc,
    {
      instance_id: { kind: "string" },
      mirror: { kind: "string", optional: true, non_empty: true },
      endpoint: { kind: "string", optional: true, non_empty: true },
      profiles: { kind: "record", optional: true, label: ".capcli-root profiles", values: { kind: "string", non_empty: true } },
    },
    { label: ".capcli-root" },
  );
  assertEntityId(decoded.instance_id, ".capcli-root instance_id");
  return Object.freeze({
    ...decoded,
    ...(decoded.profiles !== undefined ? { profiles: Object.freeze(decoded.profiles) } : {}),
  });
}

export function normalizeVaultBackendCore(raw: string, source: string): VaultBackend {
  if (raw === "aes256gcm") return "aes256gcm";
  if (raw === "plaintext") return "plaintext";
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `invalid vault backend in ${source}: ${JSON.stringify(raw)}; valid backends: aes256gcm, plaintext`,
    culprit: "caller",
  });
}

export const EXTERNAL_VIEW_TAINT_POLICIES: readonly TaintPolicy[] = ["aggregate", "clean_only"];

export const registeredViewKeyCore = (provider: string, view: string): string => `${provider}.${view}`;

export function decodeExternalViewSpecCore(
  raw: unknown,
  fail: SchemaDecodeFail = decodeFail(DiagCode.E_VERIFY_VIEW, "cell"),
): ExternalViewSpec {
  if (!isJcsObject(raw)) return fail("external view descriptor must be an object");
  const obj = decodeStruct(
    raw,
    {
      provider: { kind: "string", non_empty: true },
      view: { kind: "string", non_empty: true },
      doc: { kind: "string", non_empty: true },
      taint_policy: { kind: "enum", values: EXTERNAL_VIEW_TAINT_POLICIES },
      params: { kind: "jcs" },
      row: { kind: "jcs" },
      sim_mock: { kind: "array", items: { kind: "object" } },
    },
    { label: "external view descriptor", fail },
  );
  const provider = assertEntityId(obj.provider, "external view provider");
  const view = assertEntityId(obj.view, "external view view");
  const label = `external view ${registeredViewKeyCore(provider, view)}`;
  return {
    provider,
    view,
    doc: obj.doc,
    taint_policy: obj.taint_policy,
    params: decodeSchemaNodeCore(obj.params, `${label} params`, fail),
    row: decodeSchemaNodeCore(obj.row, `${label} row`, fail),
    sim_mock: obj.sim_mock,
  };
}
