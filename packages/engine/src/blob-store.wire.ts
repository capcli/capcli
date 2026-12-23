import type { BlobRefInput, BlobRow, EngineStoreHandle } from "@capcli/protocol";
import { nowMs as readNowMs } from "@capcli/runtime";
import { assertBlobScopeAccessCore, assertBlobUploadPolicyCore } from "./privacy-leak.core.js";
import { getBlobRow, putBlobRow } from "./sqlite-blobs.wire.js";

export function putBlob(input: {
  readonly store: EngineStoreHandle;
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly allowedMime: readonly string[];
  readonly maxBytes: number;
  readonly ref: BlobRefInput;
  readonly nowMs?: number | undefined;
}): string {
  const { store, bytes, mime, allowedMime, maxBytes, ref, nowMs = readNowMs() } = input;
  assertBlobUploadPolicyCore(bytes.byteLength, mime, allowedMime, maxBytes);
  return putBlobRow(store, bytes, mime, ref, nowMs);
}
export function getBlob(store: EngineStoreHandle, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
  const found = getBlobRow(store, sha256);
  if (found === null) return null;
  assertBlobScopeAccessCore(found.scopes, scopeKey, strictIsolation);
  return found.blob;
}
