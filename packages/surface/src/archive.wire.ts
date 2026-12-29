import type { EngineStore } from "@capcli/engine";
import { readActiveRegistry } from "@capcli/engine";
import { putBlob } from "@capcli/engine";
import { DEFAULT_SYSTEM_BLOBS, type SystemBlobConfig, assertBlobMimeMatches } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { validateBundleExportFilesCore } from "./archive.core.js";
import { writeBundleFiles } from "./materialize.wire.js";

export function readWorkspaceBlobPolicy(store: EngineStore): SystemBlobConfig {
  return readActiveRegistry(store)?.blobs ?? DEFAULT_SYSTEM_BLOBS;
}

export function uploadWorkspaceBlob(store: EngineStore, scopeKey: string, bytes: Uint8Array, mime = "application/octet-stream"): string {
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
    nowMs: nowMs(),
  });
}

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  validateBundleExportFilesCore(bundleFiles);
  writeBundleFiles(outDir, bundleFiles);
}
