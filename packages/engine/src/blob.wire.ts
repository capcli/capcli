import {
  type BlobRefInput,
  type BlobRow,
  DiagCode,
  type SqlScalar,
  createCapcliError,
  reqSqlBlob,
  sha256BytesHexPure,
} from "@capcli/protocol";
import type { SqliteSession } from "@capcli/runtime";
import type { ScopedBlobRecord } from "./driver.types.js";
import { assertMirrorSyncVerifiableSync } from "./store-policy.core.js";
import type { BlobScopeSqlRow, EngineStore } from "./store.types.js";

const insertBlobRefInTxn = (db: SqliteSession, sha256: string, ref: BlobRefInput): void => {
  db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, ?, ?)", [
    sha256,
    ref.scope_key,
    ref.ref_kind,
    ref.ref_id,
  ]);
};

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
  if (!Number.isInteger(bytes.byteLength) || bytes.byteLength < 0 || bytes.byteLength > maxBytes) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `blob ${bytes.byteLength} bytes exceeds ${maxBytes}`,
      culprit: "caller",
      measured: bytes.byteLength,
      ceiling: maxBytes,
    });
  }
  const norm = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!allowedMime.some((m) => m.toLowerCase() === norm))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `disallowed blob mime ${mime}`, culprit: "caller" });
  assertMirrorSyncVerifiableSync(store);
  const sha = sha256BytesHexPure(bytes);
  store.txn.inImmediate((db) => {
    db.run("INSERT OR IGNORE INTO blobs (sha256, bytes, mime, created_at) VALUES (?, ?, ?, ?)", [sha, bytes, mime, nowMs]);
    insertBlobRefInTxn(db, sha, ref);
    store.txn.bumpSeq(db, "meta");
  });
  return sha;
}

export function getBlob(store: EngineStore, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
  const found = store.txn.withDb("ro", (db): ScopedBlobRecord | null => {
    const row = db.get<Omit<BlobRow, "bytes"> & { readonly bytes: SqlScalar }>("SELECT * FROM blobs WHERE sha256 = ?", [sha256]);
    if (row === null) return null;
    const scopes = db.all<BlobScopeSqlRow>("SELECT DISTINCT scope_key FROM blob_refs WHERE sha256 = ?", [sha256]).map((s) => s.scope_key);
    return { blob: { sha256: row.sha256, bytes: reqSqlBlob(row.bytes), mime: row.mime, created_at: row.created_at }, scopes };
  });
  if (found === null) return null;
  if (strictIsolation && scopeKey !== "*" && !found.scopes.includes(scopeKey))
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `blob denied for scope ${scopeKey}`, culprit: "caller" });
  return found.blob;
}

export function attachBlobRefRow(store: EngineStore, sha256: string, ref: BlobRefInput): void {
  assertMirrorSyncVerifiableSync(store);
  store.txn.inImmediate((db) => {
    insertBlobRefInTxn(db, sha256, ref);
    store.txn.bumpSeq(db, "meta");
  });
}

export function detachBlobRefsRow(store: EngineStore, scopeKey: string, refKind: string, refId: string): number {
  assertMirrorSyncVerifiableSync(store);
  return store.txn.bumpedCount(
    (db) => db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = ? AND ref_id = ?", [scopeKey, refKind, refId]).changes,
  );
}

export const detachSignalBlobs = (db: SqliteSession, scopeKey: string, signalId: string): void => {
  db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'signal' AND ref_id = ?", [scopeKey, signalId]);
};

export const attachSignalBlobRefsInTxn = (db: SqliteSession, shas: readonly string[], scopeKey: string, signalId: string): void => {
  for (const sha of shas) insertBlobRefInTxn(db, sha, { scope_key: scopeKey, ref_kind: "signal", ref_id: signalId });
};
