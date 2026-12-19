import {
  DEFAULT_SYSTEM_BLOBS,
  FROZEN_LIMITS,
  type JcsValue,
  type SourceArchive,
  type SourceArchiveEntry,
  assertSafeRelativePath,
  createCapcliError,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { assertSafeId } from "@dyffr/contracts";

const FORBIDDEN_DIRS = new Set([".capcli", ".git", "node_modules"]);
const BUNDLE_FILE_RE = /^(?:registry\.json|contracts\.d\.ts|cells\/[A-Za-z0-9_-]+\.js|views\/[A-Za-z0-9_-]+\.sql)$/;
const MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const MAX_ARCHIVE_FILES = 1_024;
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const cmpLex = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const assertArchiveBudget = (count: number, bytes: number, label: string): void => {
  if (count > MAX_ARCHIVE_FILES)
    throw createCapcliError("E_EGRESS_OVERFLOW", `${label} exceeds ${MAX_ARCHIVE_FILES} files`, "caller", count, MAX_ARCHIVE_FILES);
  if (bytes > MAX_ARCHIVE_BYTES)
    throw createCapcliError("E_EGRESS_OVERFLOW", `${label} exceeds ${MAX_ARCHIVE_BYTES} bytes`, "caller", bytes, MAX_ARCHIVE_BYTES);
};

export function normalizeWorktreeArchiveCore(entries: readonly SourceArchiveEntry[], sliceCell?: string): SourceArchive {
  const slice = sliceCell !== undefined && sliceCell.length > 0 ? assertSafeId(sliceCell, "slice") : undefined;
  assertArchiveBudget(entries.length, 0, "archive");
  const seen = new Set<string>();
  let totalBytes = 0;
  const out = entries.map((entry) => {
    const path = assertSafeRelativePath(entry.path);
    if (path.split("/").some((seg) => FORBIDDEN_DIRS.has(seg)))
      throw createCapcliError("E_CONTRACT_VIOLATION", `forbidden archive path ${path}`, "caller");
    if (seen.has(path)) throw createCapcliError("E_CONTRACT_VIOLATION", `duplicate archive path ${path}`, "caller");
    seen.add(path);
    totalBytes += entry.bytes.byteLength;
    assertArchiveBudget(seen.size, totalBytes, "archive");
    return { path, bytes: entry.bytes.slice() };
  });
  return { entries: out.sort((a, b) => cmpLex(a.path, b.path)), ...(slice !== undefined ? { sliceCell: slice } : {}) };
}

export function validateBundleExportFilesCore(bundleFiles: Readonly<Record<string, Uint8Array>>): readonly string[] {
  const keys = Object.keys(bundleFiles).sort(cmpLex);
  assertArchiveBudget(keys.length, 0, "bundle");
  let totalBytes = 0;
  for (const key of keys) {
    if (assertSafeRelativePath(key) !== key || !BUNDLE_FILE_RE.test(key))
      throw createCapcliError("E_CONTRACT_VIOLATION", `disallowed bundle file ${key}`, "caller");
    const bytes = bundleFiles[key];
    if (!(bytes instanceof Uint8Array)) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid bundle bytes for ${key}`, "caller");
    totalBytes += bytes.byteLength;
    assertArchiveBudget(keys.length, totalBytes, "bundle");
  }
  if (!Object.hasOwn(bundleFiles, "registry.json") || !Object.hasOwn(bundleFiles, "contracts.d.ts")) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "bundle missing registry.json or contracts.d.ts", "caller");
  }
  return keys;
}

export function mapBlobRefsCore(value: JcsValue, resolve: (blobPath: string) => JcsValue): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:")) return resolve(value.slice(6));
  if (Array.isArray(value)) return value.map((item) => mapBlobRefsCore(item, resolve));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapBlobRefsCore(v, resolve)]));
  return value;
}

export function assertResolvedPayloadCore(value: JcsValue): JcsValue {
  return mapBlobRefsCore(value, () => {
    throw createCapcliError("E_CONTRACT_VIOLATION", "unresolved @blob: reference in remote payload", "caller");
  });
}

export function parseSystemBlobPolicyCore(manifestJson: string | null): {
  readonly maxUploadBytes: number;
  readonly allowedMime: readonly string[];
  readonly strictBlobIsolation: boolean;
} {
  if (manifestJson === null)
    return {
      maxUploadBytes: DEFAULT_SYSTEM_BLOBS.max_upload_bytes,
      allowedMime: [...DEFAULT_SYSTEM_BLOBS.allowed_mime],
      strictBlobIsolation: DEFAULT_SYSTEM_BLOBS.strict_blob_isolation,
    };
  const root = parseJcs(manifestJson);
  if (!isJcsObject(root) || !isJcsObject(root["blobs"]))
    throw createCapcliError("E_CONTRACT_VIOLATION", "system.manifest requires object blobs config", "caller");
  const { max_upload_bytes: maxUploadBytes, allowed_mime: rawMime, strict_blob_isolation: strictBlobIsolation } = root["blobs"];
  if (
    typeof maxUploadBytes !== "number" ||
    !Number.isSafeInteger(maxUploadBytes) ||
    maxUploadBytes <= 0 ||
    maxUploadBytes > FROZEN_LIMITS.MAX_RPC_BYTES
  ) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `blobs.max_upload_bytes must be 1..${FROZEN_LIMITS.MAX_RPC_BYTES}`, "caller");
  }
  if (!Array.isArray(rawMime) || rawMime.length === 0 || !rawMime.every((m): m is string => typeof m === "string" && MIME_RE.test(m))) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "blobs.allowed_mime must be non-empty RFC MIME list", "caller");
  }
  if (typeof strictBlobIsolation !== "boolean")
    throw createCapcliError("E_CONTRACT_VIOLATION", "blobs.strict_blob_isolation must be boolean", "caller");
  return { maxUploadBytes, allowedMime: [...new Set(rawMime.map((m) => m.toLowerCase()))], strictBlobIsolation };
}
