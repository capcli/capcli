import { assertBlobLookupCore, validateBlobPolicyCore } from "./privacy.core";
import type { BlobRow, EngineStoreHandle } from "./store.types";

export function putBlob(
  store: EngineStoreHandle,
  scopeKey: string,
  bytes: Uint8Array,
  mime: string,
  allowedMime: readonly string[],
  maxBytes: number,
): string {
  return validateBlobPolicyCore(store.dbPath, scopeKey, bytes.byteLength, mime, allowedMime, maxBytes);
}

export function getBlob(store: EngineStoreHandle, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
  return assertBlobLookupCore(store.dbPath, scopeKey, sha256, strictIsolation);
}
