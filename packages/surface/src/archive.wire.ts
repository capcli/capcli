import { putBlob, readActiveRegistryJson } from "@capcli/engine";
import { DiagCode } from "@capcli/protocol";
import {
  DEFAULT_SYSTEM_BLOBS,
  type EngineStoreHandle,
  type SystemBlobConfig,
  assertSafeRelativePath,
  createCapcliError,
} from "@capcli/protocol";
import { assertBlobMimeMatches } from "@capcli/protocol";
import { relativizeWorkspacePath } from "@capcli/runtime";
import { readWorktreeBlobBytes } from "./blob-source.adapter.js";
import { validateBundleExportFilesCore } from "./archive.core.js";
import { writeBundleFilesAdapter } from "./fs.adapter.js";

export function readWorkspaceBlobPolicy(store: EngineStoreHandle): SystemBlobConfig {
  return readActiveRegistryJson(store)?.blobs ?? DEFAULT_SYSTEM_BLOBS;
}

export function uploadWorkspaceBlob(
  store: EngineStoreHandle,
  scopeKey: string,
  bytes: Uint8Array,
  mime = "application/octet-stream",
): string {
  assertBlobMimeMatches(bytes, mime);
  const policy = readWorkspaceBlobPolicy(store);
  return putBlob({
    store,
    bytes,
    mime,
    allowedMime: policy.allowed_mime,
    maxBytes: policy.max_upload_bytes,
    ref: {
      scopeKey,
      refKind: "workspace_upload",
      refId: "workspace",
    },
  });
}

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  validateBundleExportFilesCore(bundleFiles);
  writeBundleFilesAdapter(outDir, bundleFiles);
}

export function readWorkspaceBlobSource(workspaceDir: string, target: string): Uint8Array {
  const relPath = relativizeWorkspacePath(workspaceDir, target, { realpathBase: true });
  try {
    assertSafeRelativePath(relPath);
  } catch {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `blob source ${JSON.stringify(target)} must be a regular file inside the workspace; absolute paths outside the workspace and ../ paths are rejected`,
      culprit: "caller",
    });
  }
  return readWorktreeBlobBytes(relPath, workspaceDir);
}
