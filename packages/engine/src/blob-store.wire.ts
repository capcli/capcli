import type { BlobRefInput, BlobRow } from "@capcli/protocol";
import { sha256Bytes } from "@capcli/runtime";
import { assertBlobScopeAccessCore, assertBlobUploadPolicyCore } from "./blob-policy.core.js";
import { getBlobRow, putBlobRow } from "./blob.wire.js";
import type { EngineStore } from "./store.types.js";

export function putBlob(input: {
  readonly store: EngineStore;
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly allowedMime: readonly string[];
  readonly maxBytes: number;
  readonly ref: BlobRefInput;
  readonly nowMs: number;
}): string {
  const { store, bytes, mime, allowedMime, maxBytes, ref, nowMs } = input;
  assertBlobUploadPolicyCore(bytes.byteLength, mime, allowedMime, maxBytes);
  return putBlobRow(store, sha256Bytes(bytes), bytes, mime, ref, nowMs);
}
export function getBlob(store: EngineStore, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
  const found = getBlobRow(store, sha256);
  if (found === null) return null;
  assertBlobScopeAccessCore(found.scopes, scopeKey, strictIsolation);
  return found.blob;
}
