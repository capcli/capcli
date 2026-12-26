import { assertClosedKeys, optStrField } from "./decode.core.js";
import { createCapcliError } from "./diagnostics.core.js";
import { assertEntityId } from "./ids.core.js";
import { parseJcs } from "./jcs.core.js";
import { CAPCLI_VERSION, DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, FROZEN_LIMITS, SYSTEM_MANIFEST_VERSION } from "./limits.core.js";
import { isArrayOf, isJcsObject, objectEntries } from "./object.core.js";
import type { CapcliRootConfig, SystemBlobConfig, SystemLimits, SystemManifest } from "./system.types.js";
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

const expectPosNum = (raw: JcsObject, key: string): number => {
  const value = raw[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `system.manifest limits.${key} must be a positive number`,
      culprit: "caller",
    });
  return value;
};

const expectPosInt = (raw: JcsObject, key: string): number => {
  const value = raw[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `system.manifest limits.${key} must be a positive integer`,
      culprit: "caller",
    });
  return value;
};

const expectBoundedBytes = (raw: JcsObject, section: string, key: string): number => {
  const value = raw[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > FROZEN_LIMITS.MAX_RPC_BYTES) {
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `system.manifest ${section}.${key} must be an integer 1..${FROZEN_LIMITS.MAX_RPC_BYTES}`,
      culprit: "caller",
    });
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
  if (!isJcsObject(raw))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "system.manifest limits must be an object", culprit: "caller" });
  assertClosedKeys(raw, LIMIT_KEYS, "system.manifest limits");
  return Object.freeze({
    timeout_ms: expectPosNum(raw, "timeout_ms"),
    lease_ttl_ms: expectPosNum(raw, "lease_ttl_ms"),
    max_attempts: expectPosInt(raw, "max_attempts"),
    max_prefetch_bytes: expectPosNum(raw, "max_prefetch_bytes"),
    max_call_egress_bytes: expectPosNum(raw, "max_call_egress_bytes"),
    max_indexes: expectPosInt(raw, "max_indexes"),
    max_webhook_payload_bytes: expectBoundedBytes(raw, "limits", "max_webhook_payload_bytes"),
    dedup_ttl_ms: expectPosNum(raw, "dedup_ttl_ms"),
    max_pending_applies: expectPosInt(raw, "max_pending_applies"),
    max_journal_hot_days: expectPosInt(raw, "max_journal_hot_days"),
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
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: "system.manifest blobs.allowed_mime must be a non-empty RFC MIME list",
      culprit: "caller",
    });
  }
  return Object.freeze([...new Set(rawMime.map((mime) => mime.toLowerCase()))]);
};

function parseBlobs(raw: JcsValue): SystemBlobConfig {
  if (!isJcsObject(raw))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "system.manifest blobs must be an object", culprit: "caller" });
  assertClosedKeys(raw, BLOB_KEYS, "system.manifest blobs");
  const maxUpload = parseMaxUploadBytes(raw);
  const allowedMime = parseAllowedMime(raw);
  const strictIsolation = raw["strict_blob_isolation"];
  if (typeof strictIsolation !== "boolean")
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: "system.manifest blobs.strict_blob_isolation must be boolean",
      culprit: "caller",
    });
  return Object.freeze({
    max_upload_bytes: maxUpload,
    allowed_mime: allowedMime,
    strict_blob_isolation: strictIsolation,
  });
}

function parseViewProviders(raw: JcsValue | undefined): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!isArrayOf(raw) || !raw.every((item): item is string => typeof item === "string"))
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: "system.manifest view_providers must be a string array",
      culprit: "caller",
    });
  const providers = raw.map((provider) => assertEntityId(provider, "system.manifest view_providers entry"));
  if (new Set(providers).size !== providers.length)
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: "system.manifest view_providers must be unique",
      culprit: "caller",
    });
  return Object.freeze(providers);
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
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `system.manifest must be 1..${FROZEN_LIMITS.MAX_RPC_BYTES} bytes`,
      culprit: "caller",
    });
  const doc = parseJcs(rawJson);
  if (!isJcsObject(doc))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "system.manifest must be a JSON object", culprit: "caller" });
  assertClosedKeys(doc, ["capcli_version", "view_providers", "limits", "blobs"], "system.manifest");
  const version = doc["capcli_version"];
  if (typeof version !== "string" || version.length === 0)
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: "system.manifest capcli_version must be a non-empty string",
      culprit: "caller",
    });
  if (version !== SYSTEM_MANIFEST_VERSION && version !== CAPCLI_VERSION)
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `system.manifest capcli_version ${JSON.stringify(version)} does not match supported ${CAPCLI_VERSION} (manifest v${SYSTEM_MANIFEST_VERSION})`,
      culprit: "caller",
    });
  const limitsRaw = doc["limits"];
  const blobsRaw = doc["blobs"];
  if (limitsRaw === undefined || blobsRaw === undefined)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "system.manifest requires limits and blobs", culprit: "caller" });
  const viewProviders = parseViewProviders(doc["view_providers"]);
  return Object.freeze({
    capcli_version: version,
    ...(viewProviders !== undefined ? { view_providers: viewProviders } : {}),
    limits: parseLimits(limitsRaw),
    blobs: parseBlobs(blobsRaw),
  });
}

const ROOT_CONFIG_KEYS: readonly string[] = ["instance_id", "mirror", "endpoint", "profiles"];

function assertRootConfigKeys(doc: JcsObject): void {
  assertClosedKeys(doc, ROOT_CONFIG_KEYS, ".capcli-root");
}

function parseRootProfiles(raw: JcsValue | undefined): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: ".capcli-root profiles must be an object", culprit: "caller" });
  const entries: Record<string, string> = {};
  for (const [env, target] of objectEntries(raw)) {
    if (typeof target !== "string" || target.length === 0)
      throw createCapcliError({
        code: "E_CONTRACT_VIOLATION",
        remedy: `.capcli-root profiles.${env} must be a non-empty string`,
        culprit: "caller",
      });
    entries[env] = target;
  }
  return Object.freeze(entries);
}

export function parseRootConfig(rawJson: string | null): CapcliRootConfig | null {
  if (rawJson === null) return null;
  const doc = parseJcs(rawJson);
  if (!isJcsObject(doc))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: ".capcli-root must be a JSON object", culprit: "caller" });
  const instanceId = doc["instance_id"];
  if (typeof instanceId !== "string")
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: ".capcli-root instance_id must be a string", culprit: "caller" });
  assertEntityId(instanceId, ".capcli-root instance_id");
  assertRootConfigKeys(doc);
  const mirror = optStrField(doc, "mirror", ".capcli-root mirror", { nonEmpty: true });
  const endpoint = optStrField(doc, "endpoint", ".capcli-root endpoint", { nonEmpty: true });
  const profiles = parseRootProfiles(doc["profiles"]);
  return Object.freeze({
    instance_id: instanceId,
    ...(mirror !== undefined ? { mirror } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(profiles !== undefined ? { profiles } : {}),
  });
}
