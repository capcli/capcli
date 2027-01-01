import { assertClosedKeys, decodeStruct, reqObjValue } from "./decode.core.js";
import { DiagCode, contractFail, createCapcliError } from "./diagnostics.core.js";
import { SHA256_HEX_RE, assertEntityId } from "./ids.core.js";
import { parseJcsObjectCore } from "./jcs.core.js";
import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, FROZEN_LIMITS, SYSTEM_MANIFEST_VERSION } from "./limits.core.js";
import { isModuleIdCore, isModuleIdQualifiedCore } from "./module.core.js";
import { isArrayOf, isJcsObject } from "./object.core.js";
import type {
  CapcliRootConfig,
  ModuleExportsSpec,
  ModuleManifestEntry,
  SystemBlobConfig,
  SystemLimits,
  SystemManifest,
  VaultBackend,
} from "./system.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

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

const expectPosNum = (raw: JcsObject, key: string): number => expectPos(raw, key, "number");
const expectPosInt = (raw: JcsObject, key: string): number => expectPos(raw, key, "integer");

const expectBoundedBytes = (raw: JcsObject, section: string, key: string): number => {
  const value = raw[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > FROZEN_LIMITS.MAX_RPC_BYTES) {
    contractFail(`system.manifest ${section}.${key} must be an integer 1..${FROZEN_LIMITS.MAX_RPC_BYTES}`);
  }
  return value;
};

const LIMIT_KEYS: readonly string[] = [
  "timeout_ms",
  "lease_ttl_ms",
  "max_attempts",
  "max_prefetch_bytes",
  "max_call_egress_bytes",
  "max_indexes",
  "max_webhook_payload_bytes",
  "dedup_ttl_ms",
  "max_pending_applies",
  "max_journal_hot_days",
];
const BLOB_KEYS: readonly string[] = ["max_upload_bytes", "allowed_mime", "strict_blob_isolation"];

function parseLimits(raw: JcsValue): SystemLimits {
  const obj = reqObjValue(raw, "system.manifest limits");
  assertClosedKeys(obj, LIMIT_KEYS, "system.manifest limits");
  return Object.freeze({
    timeout_ms: expectPosNum(obj, "timeout_ms"),
    lease_ttl_ms: expectPosNum(obj, "lease_ttl_ms"),
    max_attempts: expectPosInt(obj, "max_attempts"),
    max_prefetch_bytes: expectPosNum(obj, "max_prefetch_bytes"),
    max_call_egress_bytes: expectPosNum(obj, "max_call_egress_bytes"),
    max_indexes: expectPosInt(obj, "max_indexes"),
    max_webhook_payload_bytes: expectBoundedBytes(obj, "limits", "max_webhook_payload_bytes"),
    dedup_ttl_ms: expectPosNum(obj, "dedup_ttl_ms"),
    max_pending_applies: expectPosInt(obj, "max_pending_applies"),
    max_journal_hot_days: expectPosInt(obj, "max_journal_hot_days"),
  });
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
  assertClosedKeys(obj, BLOB_KEYS, "system.manifest blobs");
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
