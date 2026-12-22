import { putBlob, readActiveRegistryJson } from "@capcli/engine";
import {
  ARCHIVE_LIMITS,
  DEFAULT_SYSTEM_BLOBS,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type SourceArchive,
  type SystemBlobConfig,
  assertSafeRelativePath,
  createCapcliError,
  isJcsObject,
  normalizeArchiveEntriesCore,
  parseJcs,
} from "@capcli/protocol";
import { mapBlobRefsCore, validateBundleExportFilesCore } from "./archive.core.js";
import { assertBlobMimeMatchesCore } from "./blob-mime.core.js";
import {
  decodeBase64,
  encodeBase64Bytes,
  readPayloadFileSafeAdapter,
  readWorktreeBlobSafeAdapter,
  relativizeWorkspacePathAdapter,
  walkWorktreeEntriesAdapter,
  writeBinaryFileAdapter,
  writeBundleFilesAdapter,
} from "./fs.adapter.js";

export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
  return normalizeArchiveEntriesCore(walkWorktreeEntriesAdapter(worktreeDir), sliceCell);
}

export async function resolveBlobRefsAsync(value: JcsValue, readAndUpload: (blobPath: string) => Promise<string>): Promise<JcsValue> {
  if (typeof value === "string" && value.startsWith("@blob:")) return `blob://${await readAndUpload(value.slice(6))}`;
  if (Array.isArray(value)) return Promise.all(value.map((item) => resolveBlobRefsAsync(item, readAndUpload)));
  if (isJcsObject(value)) {
    const entries = await Promise.all(
      Object.entries(value).map(async ([k, v]) => [k, await resolveBlobRefsAsync(v, readAndUpload)] as const),
    );
    return Object.fromEntries(entries);
  }
  return value;
}

export function readWorkspaceBlobPolicy(store: EngineStoreHandle): SystemBlobConfig {
  return readActiveRegistryJson(store)?.blobs ?? DEFAULT_SYSTEM_BLOBS;
}

export function uploadWorkspaceBlob(
  store: EngineStoreHandle,
  scopeKey: string,
  bytes: Uint8Array,
  mime = "application/octet-stream",
): string {
  assertBlobMimeMatchesCore(bytes, mime);
  const policy = readWorkspaceBlobPolicy(store);
  return putBlob(store, bytes, mime, policy.allowed_mime, policy.max_upload_bytes, {
    scopeKey,
    refKind: "workspace_upload",
    refId: "workspace",
  });
}

export function encodeTransportArchive(archive: SourceArchive): JcsObject {
  return {
    sliceCell: archive.sliceCell ?? null,
    entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64Bytes(e.bytes) })),
  };
}

export function decodeTransportArchive(rawArchive: JcsValue | undefined): SourceArchive | undefined {
  if (rawArchive === undefined) return undefined;
  if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"])) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid transport archive", "caller");
  }
  const rawSlice = rawArchive["sliceCell"];
  if (rawSlice !== undefined && rawSlice !== null && typeof rawSlice !== "string")
    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid transport archive sliceCell", "caller");
  if (rawArchive["entries"].length > ARCHIVE_LIMITS.MAX_FILES) {
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} files`,
      "caller",
      rawArchive["entries"].length,
      ARCHIVE_LIMITS.MAX_FILES,
    );
  }
  let totalB64 = 0;
  const entries = rawArchive["entries"].map((e) => {
    if (!isJcsObject(e) || typeof e["path"] !== "string" || typeof e["b64"] !== "string") {
      throw createCapcliError("E_CONTRACT_VIOLATION", "corrupt transport archive entry", "caller");
    }
    totalB64 += e["b64"].length;
    if (totalB64 > FROZEN_LIMITS.MAX_RPC_BYTES)
      throw createCapcliError("E_EGRESS_OVERFLOW", "archive exceeds RPC ceiling", "caller", totalB64, FROZEN_LIMITS.MAX_RPC_BYTES);
    return { path: e["path"], bytes: decodeBase64(e["b64"]) };
  });
  return normalizeArchiveEntriesCore(entries, typeof rawSlice === "string" ? rawSlice : undefined);
}

export function resolveClientPayloadInput(rawArg: string, worktreeDir: string, uploadBlob?: (bytes: Uint8Array) => string): JcsValue {
  const text = rawArg.startsWith("@") ? readPayloadFileSafeAdapter(rawArg.slice(1), worktreeDir) : rawArg;
  const parsed = parseJcs(text);
  return uploadBlob !== undefined
    ? mapBlobRefsCore(parsed, (p) => `blob://${uploadBlob(readWorktreeBlobSafeAdapter(p, worktreeDir))}`)
    : parsed;
}

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  validateBundleExportFilesCore(bundleFiles);
  writeBundleFilesAdapter(outDir, bundleFiles);
}

export function writeClientOutputFile(outPath: string, bytes: Uint8Array): void {
  writeBinaryFileAdapter(outPath, bytes);
}

export function readWorkspaceBlobSource(workspaceDir: string, target: string): Uint8Array {
  const relPath = relativizeWorkspacePathAdapter(workspaceDir, target);
  try {
    assertSafeRelativePath(relPath);
  } catch {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `blob source ${JSON.stringify(target)} must be a regular file inside the workspace; absolute paths outside the workspace and ../ paths are rejected`,
      "caller",
    );
  }
  return readWorktreeBlobSafeAdapter(relPath, workspaceDir);
}
