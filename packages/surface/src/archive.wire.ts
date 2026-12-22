import {
  collectWorktreeArchiveCore,
  decodeTransportArchiveCore,
  encodeTransportArchiveCore,
  resolveBlobRefsAsyncCore,
  resolveClientPayloadInputCore,
  writeClientOutputFileCore,
} from "@capcli/client";
import { putBlob, readActiveRegistryJson } from "@capcli/engine";
import {
  DEFAULT_SYSTEM_BLOBS,
  type EngineStoreHandle,
  type SystemBlobConfig,
  assertSafeRelativePath,
  createCapcliError,
} from "@capcli/protocol";
import { validateBundleExportFilesCore } from "./archive.core.js";
import { assertBlobMimeMatchesCore } from "./blob-mime.core.js";
import { readWorktreeBlobSafeAdapter, relativizeWorkspacePathAdapter, writeBundleFilesAdapter } from "./fs.adapter.js";

export const collectWorktreeArchive = (
  ...args: Parameters<typeof collectWorktreeArchiveCore>
): ReturnType<typeof collectWorktreeArchiveCore> => collectWorktreeArchiveCore(...args);

export const resolveBlobRefsAsync = (...args: Parameters<typeof resolveBlobRefsAsyncCore>): ReturnType<typeof resolveBlobRefsAsyncCore> =>
  resolveBlobRefsAsyncCore(...args);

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

export const encodeTransportArchive = (
  ...args: Parameters<typeof encodeTransportArchiveCore>
): ReturnType<typeof encodeTransportArchiveCore> => encodeTransportArchiveCore(...args);

export const decodeTransportArchive = (
  ...args: Parameters<typeof decodeTransportArchiveCore>
): ReturnType<typeof decodeTransportArchiveCore> => decodeTransportArchiveCore(...args);
export const resolveClientPayloadInput = (
  ...args: Parameters<typeof resolveClientPayloadInputCore>
): ReturnType<typeof resolveClientPayloadInputCore> => resolveClientPayloadInputCore(...args);

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  validateBundleExportFilesCore(bundleFiles);
  writeBundleFilesAdapter(outDir, bundleFiles);
}

export const writeClientOutputFile = (
  ...args: Parameters<typeof writeClientOutputFileCore>
): ReturnType<typeof writeClientOutputFileCore> => writeClientOutputFileCore(...args);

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
