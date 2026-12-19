import { putBlob } from "@capcli/engine";
import {
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type SourceArchive,
  createCapcliError,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { mapBlobRefsCore, normalizeWorktreeArchiveCore, parseSystemBlobPolicyCore, validateBundleExportFilesCore } from "./archive.core";
import {
  decodeBase64Adapter,
  encodeBase64Adapter,
  readOptionalTextFileAdapter,
  readPayloadFileSafeAdapter,
  readWorktreeBlobSafeAdapter,
  walkWorktreeSafeAdapter,
  writeBinaryFileAdapter,
  writeBundleFilesAdapter,
} from "./fs.adapter";

export function encodeBase64(bytes: Uint8Array): string {
  return encodeBase64Adapter(bytes);
}

export function decodeBase64(b64: string): Uint8Array {
  return decodeBase64Adapter(b64);
}

export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
  return normalizeWorktreeArchiveCore(walkWorktreeSafeAdapter(worktreeDir, sliceCell), sliceCell);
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

export function readWorkspaceBlobPolicy(workspaceDir: string): {
  readonly maxUploadBytes: number;
  readonly allowedMime: readonly string[];
  readonly strictBlobIsolation: boolean;
} {
  return parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${workspaceDir}/system.manifest`));
}

export function uploadWorkspaceBlob(
  store: EngineStoreHandle,
  workspaceDir: string,
  scopeKey: string,
  bytes: Uint8Array,
  mime = "application/octet-stream",
): string {
  const policy = readWorkspaceBlobPolicy(workspaceDir);
  return putBlob(store, scopeKey, bytes, mime, policy.allowedMime, policy.maxUploadBytes, policy.strictBlobIsolation);
}

export function encodeTransportArchive(archive: SourceArchive): JcsObject {
  return {
    sliceCell: archive.sliceCell ?? null,
    entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64Adapter(e.bytes) })),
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
  if (rawArchive["entries"].length > 1_024)
    throw createCapcliError("E_EGRESS_OVERFLOW", "archive exceeds 1024 files", "caller", rawArchive["entries"].length, 1_024);
  let totalB64 = 0;
  const entries = rawArchive["entries"].map((e) => {
    if (!isJcsObject(e) || typeof e["path"] !== "string" || typeof e["b64"] !== "string") {
      throw createCapcliError("E_CONTRACT_VIOLATION", "corrupt transport archive entry", "caller");
    }
    totalB64 += e["b64"].length;
    if (totalB64 > FROZEN_LIMITS.MAX_RPC_BYTES)
      throw createCapcliError("E_EGRESS_OVERFLOW", "archive exceeds RPC ceiling", "caller", totalB64, FROZEN_LIMITS.MAX_RPC_BYTES);
    return { path: e["path"], bytes: decodeBase64Adapter(e["b64"]) };
  });
  return normalizeWorktreeArchiveCore(entries, typeof rawSlice === "string" ? rawSlice : undefined);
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
