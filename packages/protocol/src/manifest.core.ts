import { isJcsValueValue } from "./decode.core.js";
import { createCapcliError } from "./errors.core.js";
import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, FROZEN_LIMITS, SYSTEM_MANIFEST_VERSION } from "./limits.core.js";
import type { CapcliRootConfig, SystemBlobConfig, SystemLimits, SystemManifest } from "./system.types.js";
import { assertEntityId, isPlainObject } from "./validators.core.js";
import type { JcsValue } from "./wire.types.js";

const RFC_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

function parseJsonDoc(rawJson: string): JcsValue {
  let parsed: JcsValue | object | bigint | symbol;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid JSON document: ${err instanceof Error ? err.message : "parse failure"}`,
      "caller",
    );
  }
  if (!isJcsValueValue(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", "JSON document must contain only JCS values", "caller");
  return parsed;
}

function parseLimits(raw: JcsValue): SystemLimits {
  if (!isPlainObject(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", "system.manifest limits must be an object", "caller");
  const expectPosNum = (key: string): number => {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
      throw createCapcliError("E_CONTRACT_VIOLATION", `system.manifest limits.${key} must be a positive number`, "caller");
    return value;
  };
  const expectPosInt = (key: string): number => {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
      throw createCapcliError("E_CONTRACT_VIOLATION", `system.manifest limits.${key} must be a positive integer`, "caller");
    return value;
  };
  return Object.freeze({
    timeout_ms: expectPosNum("timeout_ms"),
    lease_ttl_ms: expectPosNum("lease_ttl_ms"),
    max_attempts: expectPosInt("max_attempts"),
    max_prefetch_bytes: expectPosNum("max_prefetch_bytes"),
    max_call_egress_bytes: expectPosNum("max_call_egress_bytes"),
    max_indexes: expectPosInt("max_indexes"),
    max_webhook_payload_bytes: expectPosNum("max_webhook_payload_bytes"),
    dedup_ttl_ms: expectPosNum("dedup_ttl_ms"),
    max_pending_applies: expectPosInt("max_pending_applies"),
    max_journal_hot_days: expectPosInt("max_journal_hot_days"),
  });
}

function parseBlobs(raw: JcsValue): SystemBlobConfig {
  if (!isPlainObject(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", "system.manifest blobs must be an object", "caller");
  const maxUpload = raw["max_upload_bytes"];
  if (typeof maxUpload !== "number" || !Number.isSafeInteger(maxUpload) || maxUpload < 1 || maxUpload > FROZEN_LIMITS.MAX_RPC_BYTES) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `system.manifest blobs.max_upload_bytes must be 1..${FROZEN_LIMITS.MAX_RPC_BYTES}`,
      "caller",
    );
  }
  const rawMime = raw["allowed_mime"];
  if (
    !Array.isArray(rawMime) ||
    rawMime.length === 0 ||
    !rawMime.every((item): item is string => typeof item === "string" && RFC_MIME_RE.test(item))
  ) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "system.manifest blobs.allowed_mime must be a non-empty RFC MIME list", "caller");
  }
  const strictIsolation = raw["strict_blob_isolation"];
  if (typeof strictIsolation !== "boolean")
    throw createCapcliError("E_CONTRACT_VIOLATION", "system.manifest blobs.strict_blob_isolation must be boolean", "caller");
  return Object.freeze({
    max_upload_bytes: maxUpload,
    allowed_mime: Object.freeze([...new Set(rawMime.map((mime) => mime.toLowerCase()))]),
    strict_blob_isolation: strictIsolation,
  });
}

export function parseSystemManifestCore(rawJson: string | null): SystemManifest {
  if (rawJson === null) {
    return Object.freeze({
      capcli_version: SYSTEM_MANIFEST_VERSION,
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
    });
  }
  if (rawJson.length === 0 || rawJson.length > FROZEN_LIMITS.MAX_RPC_BYTES)
    throw createCapcliError("E_CONTRACT_VIOLATION", `system.manifest must be 1..${FROZEN_LIMITS.MAX_RPC_BYTES} bytes`, "caller");
  const doc = parseJsonDoc(rawJson);
  if (!isPlainObject(doc)) throw createCapcliError("E_CONTRACT_VIOLATION", "system.manifest must be a JSON object", "caller");
  const version = doc["capcli_version"];
  if (typeof version !== "string" || version.length === 0)
    throw createCapcliError("E_CONTRACT_VIOLATION", "system.manifest capcli_version must be a non-empty string", "caller");
  const limitsRaw = doc["limits"];
  const blobsRaw = doc["blobs"];
  if (limitsRaw === undefined || blobsRaw === undefined)
    throw createCapcliError("E_CONTRACT_VIOLATION", "system.manifest requires limits and blobs", "caller");
  return Object.freeze({
    capcli_version: version,
    limits: parseLimits(limitsRaw),
    blobs: parseBlobs(blobsRaw),
  });
}

export function parseRootConfigCore(rawJson: string | null): CapcliRootConfig | null {
  if (rawJson === null) return null;
  const doc = parseJsonDoc(rawJson);
  if (!isPlainObject(doc)) throw createCapcliError("E_CONTRACT_VIOLATION", ".capcli-root must be a JSON object", "caller");
  const instanceId = doc["instance_id"];
  if (typeof instanceId !== "string")
    throw createCapcliError("E_CONTRACT_VIOLATION", ".capcli-root instance_id must be a string", "caller");
  assertEntityId(instanceId, ".capcli-root instance_id");
  const mirror = doc["mirror"];
  const endpoint = doc["endpoint"];
  const profilesRaw = doc["profiles"];
  for (const key of Object.keys(doc)) {
    if (key !== "instance_id" && key !== "mirror" && key !== "endpoint" && key !== "profiles")
      throw createCapcliError("E_CONTRACT_VIOLATION", `unknown .capcli-root key ${JSON.stringify(key)}`, "caller");
  }
  if (mirror !== undefined && (typeof mirror !== "string" || mirror.length === 0))
    throw createCapcliError("E_CONTRACT_VIOLATION", ".capcli-root mirror must be a non-empty string", "caller");
  if (endpoint !== undefined && (typeof endpoint !== "string" || endpoint.length === 0))
    throw createCapcliError("E_CONTRACT_VIOLATION", ".capcli-root endpoint must be a non-empty string", "caller");
  let profiles: Readonly<Record<string, string>> | undefined;
  if (profilesRaw !== undefined) {
    if (!isPlainObject(profilesRaw)) throw createCapcliError("E_CONTRACT_VIOLATION", ".capcli-root profiles must be an object", "caller");
    const entries: Record<string, string> = {};
    for (const [env, target] of Object.entries(profilesRaw)) {
      if (typeof target !== "string" || target.length === 0)
        throw createCapcliError("E_CONTRACT_VIOLATION", `.capcli-root profiles.${env} must be a non-empty string`, "caller");
      entries[env] = target;
    }
    profiles = Object.freeze(entries);
  }
  return Object.freeze({
    instance_id: instanceId,
    ...(mirror !== undefined ? { mirror } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(profiles !== undefined ? { profiles } : {}),
  });
}
