import { assertBlobUploadPolicyCore, getBlobCore, putBlobCore } from "./privacy.core";
import type { BlobRow, EngineStoreHandle } from "./store.types";

export function putBlob(
  _store: EngineStoreHandle,
  _scopeKey: string,
  bytes: Uint8Array,
  mime: string,
  allowedMime: readonly string[],
  maxBytes: number,
): string {
  assertBlobUploadPolicyCore(bytes.byteLength, mime, allowedMime, maxBytes);
  return putBlobCore(bytes.byteLength, mime, allowedMime, maxBytes);
}

export function getBlob(_store: EngineStoreHandle, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
  return getBlobCore(scopeKey, sha256, strictIsolation);
}
