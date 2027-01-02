import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, FROZEN_LIMITS } from "./constants.core.js";
import { SYSTEM_MANIFEST_VERSION, assertEntityId } from "./constants.core.js";
import { NON_EMPTY_STRING_SPEC, assertClosedKeys, decodeStruct, sha256FieldSpecCore } from "./decode.core.js";
import { DiagCode, contractFail, createCapcliError, decodeFail } from "./diagnostics.core.js";
import { parseJcsObjectCore } from "./jcs.core.js";
import { isModuleIdCore, isModuleIdQualifiedCore } from "./module.core.js";
import { isArrayOf, isJcsObject } from "./record.core.js";
import { decodeSchemaNodeCore } from "./schema.core.js";
import type { SchemaDecodeFail } from "./schema.core.js";
import type { CapcliRootConfig, ExternalViewSpec, ModuleExportsSpec, ModuleManifestEntry, SystemBlobConfig } from "./system.types.js";
import type { SystemLimits, SystemManifest, TaintPolicy, VaultBackend } from "./system.types.js";
import type { JcsValue } from "./wire.types.js";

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

const positiveLimit = (key: string, kind: "number" | "integer") => ({
  kind: "custom" as const,
  required_message: `system.manifest limits.${key} must be a positive ${kind}`,
  decode: (value: JcsValue): number => {
    const valid = typeof value === "number" && value > 0 && (kind === "integer" ? Number.isSafeInteger(value) : Number.isFinite(value));
    if (!valid) contractFail(`system.manifest limits.${key} must be a positive ${kind}`);
    return value;
  },
});

const boundedBytes = (section: string, key: string) => ({
  kind: "custom" as const,
  required_message: `system.manifest ${section}.${key} must be an integer 1..${FROZEN_LIMITS.MAX_RPC_BYTES}`,
  decode: (value: JcsValue): number => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > FROZEN_LIMITS.MAX_RPC_BYTES)
      contractFail(`system.manifest ${section}.${key} must be an integer 1..${FROZEN_LIMITS.MAX_RPC_BYTES}`);
    return value;
  },
});

function parseLimits(raw: JcsValue): SystemLimits {
  if (!isJcsObject(raw)) contractFail("system.manifest limits must be an object");
  const obj = decodeStruct(
    raw,
    {
      timeout_ms: positiveLimit("timeout_ms", "number"),
      lease_ttl_ms: positiveLimit("lease_ttl_ms", "number"),
      max_attempts: positiveLimit("max_attempts", "integer"),
      max_prefetch_bytes: positiveLimit("max_prefetch_bytes", "number"),
      max_call_egress_bytes: positiveLimit("max_call_egress_bytes", "number"),
      max_indexes: positiveLimit("max_indexes", "integer"),
      max_webhook_payload_bytes: boundedBytes("limits", "max_webhook_payload_bytes"),
      dedup_ttl_ms: positiveLimit("dedup_ttl_ms", "number"),
      max_pending_applies: positiveLimit("max_pending_applies", "integer"),
      max_journal_hot_days: positiveLimit("max_journal_hot_days", "integer"),
    },
    { label: "system.manifest limits" },
  );
  return Object.freeze(obj);
}

function parseBlobs(raw: JcsValue): SystemBlobConfig {
  if (!isJcsObject(raw)) contractFail("system.manifest blobs must be an object");
  const obj = decodeStruct(
    raw,
    {
      max_upload_bytes: boundedBytes("blobs", "max_upload_bytes"),
      allowed_mime: {
        kind: "custom",
        required_message: "system.manifest blobs.allowed_mime must be a non-empty RFC MIME list",
        decode: (value: JcsValue): readonly string[] => {
          if (
            !isArrayOf(value) ||
            value.length === 0 ||
            !value.every((item): item is string => typeof item === "string" && RFC_MIME_RE.test(item))
          )
            contractFail("system.manifest blobs.allowed_mime must be a non-empty RFC MIME list");
          return Object.freeze([...new Set(value.map((mime) => mime.toLowerCase()))]);
        },
      },
      strict_blob_isolation: {
        kind: "custom",
        required_message: "system.manifest blobs.strict_blob_isolation must be boolean",
        decode: (value: JcsValue): boolean => {
          if (typeof value !== "boolean") contractFail("system.manifest blobs.strict_blob_isolation must be boolean");
          return value;
        },
      },
    },
    { label: "system.manifest blobs" },
  );
  return Object.freeze(obj);
}

export function parseViewProvidersCore(raw: JcsValue | undefined, label: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  const obj = decodeStruct(
    { view_providers: raw },
    {
      view_providers: {
        kind: "custom",
        decode: (value: JcsValue): readonly string[] => {
          if (!isArrayOf(value) || !value.every((item): item is string => typeof item === "string"))
            contractFail(`${label} view_providers must be an array of provider id strings`);
          const providers = value.map((provider) => assertEntityId(provider, `${label} view_providers entry`));
          if (new Set(providers).size !== providers.length) contractFail(`${label} view_providers must be unique`);
          return Object.freeze(providers);
        },
      },
    },
    { label },
  );
  return obj.view_providers;
}

const moduleExportList = (module_id: string, key: string, owner: string) => ({
  kind: "custom" as const,
  required_message: `${owner} modules.${module_id}.exports.${key} must be an array of entity id strings`,
  decode: (value: JcsValue): readonly string[] => {
    const label = `${owner} modules.${module_id}.exports.${key}`;
    if (!isArrayOf(value) || !value.every((item): item is string => typeof item === "string"))
      contractFail(`${label} must be an array of entity id strings`);
    for (const entry of value) {
      const qualified =
        key === "external_views"
          ? entry.split(".").length === 2 &&
            isModuleIdQualifiedCore(entry.split(".")[0] ?? "", module_id) &&
            isModuleIdCore(entry.split(".")[1] ?? "")
          : isModuleIdQualifiedCore(entry, module_id);
      if (!qualified)
        contractFail(`${label} entry ${JSON.stringify(entry)} must be qualified as ${JSON.stringify(`${module_id}__<local>`)}`);
    }
    if (new Set(value).size !== value.length) contractFail(`${label} must be unique`);
    return Object.freeze([...value]);
  },
});

const parseModuleExports = (raw: JcsValue | undefined, module_id: string, owner: string): ModuleExportsSpec => {
  if (!isJcsObject(raw)) contractFail(`${owner} modules.${module_id}.exports must be an object`);
  return Object.freeze(
    decodeStruct(
      raw,
      {
        cells: moduleExportList(module_id, "cells", owner),
        views: moduleExportList(module_id, "views", owner),
        external_views: moduleExportList(module_id, "external_views", owner),
        resources: moduleExportList(module_id, "resources", owner),
      },
      { label: `${owner} modules.${module_id}.exports` },
    ),
  );
};

const parseModuleEntry = (raw: JcsValue, index: number, owner: string): ModuleManifestEntry => {
  const label = `${owner} modules[${index}]`;
  if (!isJcsObject(raw)) contractFail(`${label} must be an object`);
  assertClosedKeys(raw, ["id", "source", "sha256", "exports"], label);
  const head = decodeStruct(
    { id: raw["id"] },
    {
      id: {
        kind: "custom",
        required_message: `${label}.id undefined must be a snake_case module id without __`,
        decode: (value: JcsValue): string => {
          if (typeof value !== "string" || !isModuleIdCore(value))
            contractFail(`${label}.id ${JSON.stringify(value)} must be a snake_case module id without __`);
          return value;
        },
      },
    },
    { label },
  );
  const obj = decodeStruct(
    raw,
    {
      id: { kind: "string" },
      source: {
        kind: "custom",
        required_message: `${label}.source must be ${JSON.stringify(`modules/${head.id}`)}`,
        decode: (value: JcsValue): string => {
          if (value !== `modules/${head.id}`) contractFail(`${label}.source must be ${JSON.stringify(`modules/${head.id}`)}`);
          return value;
        },
      },
      sha256: sha256FieldSpecCore(`${label}.sha256 must be a lowercase 64-hex sha256 digest`, false),
      exports: {
        kind: "custom",
        required_message: `${owner} modules.${head.id}.exports must be an object`,
        decode: (value: JcsValue): ModuleExportsSpec => parseModuleExports(value, head.id, owner),
      },
    },
    { label },
  );
  return Object.freeze(obj);
};

export function parseSystemModulesCore(raw: JcsValue | undefined, owner = "system.manifest"): readonly ModuleManifestEntry[] | undefined {
  if (raw === undefined) return undefined;
  const obj = decodeStruct(
    { modules: raw },
    {
      modules: {
        kind: "custom",
        decode: (value: JcsValue): readonly ModuleManifestEntry[] => {
          if (!isArrayOf(value)) contractFail(`${owner} modules must be an array of module entries`);
          const modules = value.map((entry, index) => parseModuleEntry(entry, index, owner));
          const ids = modules.map((entry) => entry.id);
          if (new Set(ids).size !== ids.length) contractFail(`${owner} modules ids must be unique`);
          return Object.freeze(modules);
        },
      },
    },
    { label: owner },
  );
  return obj.modules;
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
  const sections = decodeStruct(
    doc,
    {
      capcli_version: { kind: "jcs", optional: true },
      view_providers: { kind: "jcs", optional: true },
      modules: { kind: "jcs", optional: true },
      limits: { kind: "jcs", optional: true },
      blobs: { kind: "jcs", optional: true },
    },
    { label: "system.manifest" },
  );
  const head = decodeStruct(
    { capcli_version: doc["capcli_version"] },
    {
      capcli_version: {
        kind: "custom",
        required_message: "system.manifest capcli_version must be a non-empty string",
        decode: (value: JcsValue): string => {
          if (typeof value !== "string" || value.length === 0) contractFail("system.manifest capcli_version must be a non-empty string");
          if (value !== SYSTEM_MANIFEST_VERSION)
            contractFail(`system.manifest capcli_version ${JSON.stringify(value)} does not match supported ${SYSTEM_MANIFEST_VERSION}`);
          return value;
        },
      },
    },
    { label: "system.manifest" },
  );
  if (sections.limits === undefined || sections.blobs === undefined) contractFail("system.manifest requires limits and blobs");
  const view_providers = parseViewProvidersCore(sections.view_providers, "system.manifest");
  const modules = parseSystemModulesCore(sections.modules);
  return Object.freeze({
    capcli_version: head.capcli_version,
    ...(view_providers !== undefined ? { view_providers } : {}),
    ...(modules !== undefined ? { modules } : {}),
    limits: parseLimits(sections.limits),
    blobs: parseBlobs(sections.blobs),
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
      provider: NON_EMPTY_STRING_SPEC,
      view: NON_EMPTY_STRING_SPEC,
      doc: NON_EMPTY_STRING_SPEC,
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
