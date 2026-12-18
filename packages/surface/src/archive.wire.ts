import { putBlob } from "@capcli/engine";
import type { EngineStoreHandle, JcsObject, JcsValue, SourceArchive } from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import {
  decodeBase64Core,
  encodeBase64Core,
  normalizeWorktreeArchiveCore,
  parseSystemBlobPolicyCore,
  validateBundleExportFilesCore,
} from "./archive.core";
import {
  readOptionalTextFileAdapter,
  readPayloadFileSafeAdapter,
  readWorktreeBlobSafeAdapter,
  walkWorktreeSafeAdapter,
  writeBinaryFileAdapter,
  writeBundleFilesAdapter,
} from "./fs.adapter";

export function encodeBase64(bytes: Uint8Array): string {
  return encodeBase64Core(bytes);
}

export function decodeBase64(b64: string): Uint8Array {
  return decodeBase64Core(b64);
}

export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
  return normalizeWorktreeArchiveCore(walkWorktreeSafeAdapter(worktreeDir, sliceCell), sliceCell);
}

function resolveBlobRefs(value: JcsValue, worktreeDir: string, uploadBlob: (bytes: Uint8Array) => string): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:")) {
    return `blob://${uploadBlob(readWorktreeBlobSafeAdapter(value.slice(6), worktreeDir))}`;
  }
  if (Array.isArray(value)) return value.map((item) => resolveBlobRefs(item, worktreeDir, uploadBlob));
  if (isJcsObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveBlobRefs(v, worktreeDir, uploadBlob)]));
  }
  return value;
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
  return { sliceCell: archive.sliceCell ?? null, entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64Core(e.bytes) })) };
}

export function decodeTransportArchive(rawArchive: JcsValue | undefined): SourceArchive | undefined {
  if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"])) return undefined;
  const entries = rawArchive["entries"]
    .filter((e): e is JcsObject => isJcsObject(e) && typeof e["path"] === "string" && typeof e["b64"] === "string")
    .map((e) => ({ path: String(e["path"]), bytes: decodeBase64Core(String(e["b64"])) }));
  return { entries, sliceCell: typeof rawArchive["sliceCell"] === "string" ? rawArchive["sliceCell"] : undefined };
}

export function resolveClientPayloadInput(rawArg: string, worktreeDir: string, uploadBlob?: (bytes: Uint8Array) => string): JcsValue {
  const text = rawArg.startsWith("@") ? readPayloadFileSafeAdapter(rawArg.slice(1), worktreeDir) : rawArg;
  const parsed = parseJcs(text);
  return uploadBlob !== undefined ? resolveBlobRefs(parsed, worktreeDir, uploadBlob) : parsed;
}

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  validateBundleExportFilesCore(bundleFiles);
  writeBundleFilesAdapter(outDir, bundleFiles);
}

export function writeClientOutputFile(outPath: string, bytes: Uint8Array): void {
  writeBinaryFileAdapter(outPath, bytes);
}
