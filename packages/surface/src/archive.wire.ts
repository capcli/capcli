import { putBlob, readActiveRegistryJson } from "@capcli/engine";
import { DEFAULT_SYSTEM_BLOBS, type EngineStoreHandle, type SystemBlobConfig, assertBlobMimeMatches } from "@capcli/protocol";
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
      scope_key: scopeKey,
      ref_kind: "workspace_upload",
      ref_id: "workspace",
    },
  });
}

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  validateBundleExportFilesCore(bundleFiles);
  writeBundleFilesAdapter(outDir, bundleFiles);
}
