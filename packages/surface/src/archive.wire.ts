import { type EngineStore, putBlob, readActiveRegistry } from "@capcli/engine";
import {
  BUNDLE_FILE_RE,
  DEFAULT_SYSTEM_BLOBS,
  type SystemBlobConfig,
  assertBlobMimeMatches,
  assertSafeRelativePath,
  cmpLex,
  contractFail,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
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

export const BUNDLE_ENTRY_RE: RegExp = /^[A-Za-z0-9_-]+\.(?:js|sql)$/;

export function validateBundleExportFilesCore(bundleFiles: Readonly<Record<string, Uint8Array>>): readonly string[] {
  const keys = Object.keys(bundleFiles).sort(cmpLex);
  for (const key of keys) {
    if (assertSafeRelativePath(key) !== key || !BUNDLE_FILE_RE.test(key)) contractFail(`disallowed bundle file ${key}`);
    const bytes = bundleFiles[key];
    if (!(bytes instanceof Uint8Array)) contractFail(`invalid bundle bytes for ${key}`);
  }
  if (!Object.hasOwn(bundleFiles, "registry.json") || !Object.hasOwn(bundleFiles, "contracts.d.ts")) {
    contractFail("bundle missing registry.json or contracts.d.ts");
  }
  return keys;
}
