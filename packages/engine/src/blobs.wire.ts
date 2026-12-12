import type { BlobRefInput } from "./driver.types";
import { assertBlobScopeAccessCore, assertBlobUploadPolicyCore } from "./privacy.core";
import { attachBlobRefAdapter, detachBlobRefsAdapter, getBlobAdapter, putBlobAdapter } from "./sqlite-store.adapter";
import type { BlobRow, EngineStoreHandle } from "./store.types";

export function putBlob(
  store: EngineStoreHandle,
  scopeKey: string,
  bytes: Uint8Array,
  mime: string,
  allowedMime: readonly string[],
  maxBytes: number,
  ref?: BlobRefInput,
): string {
  assertBlobUploadPolicyCore(bytes.byteLength, mime, allowedMime, maxBytes);
  return putBlobAdapter(store, scopeKey, bytes, mime, ref);
}

export function getBlob(store: EngineStoreHandle, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
  const found = getBlobAdapter(store, sha256);
  if (found === null) return null;
  assertBlobScopeAccessCore(found.scopes, scopeKey, strictIsolation);
  return found.blob;
}

export function attachBlobRef(store: EngineStoreHandle, sha256: string, ref: BlobRefInput): void {
  attachBlobRefAdapter(store, sha256, ref);
}

export function detachBlobRefs(store: EngineStoreHandle, scopeKey: string, refKind: string, refId: string): number {
  return detachBlobRefsAdapter(store, scopeKey, refKind, refId);
}
