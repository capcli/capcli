import { type BlobRefInput, type BlobRow, type SqlScalar, reqSqlBlob } from "@capcli/protocol";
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

export function putBlobRow(store: EngineStore, sha: string, bytes: Uint8Array, mime: string, ref: BlobRefInput, nowMs: number): string {
  assertMirrorSyncVerifiableSync(store);
  store.txn.inImmediate((db) => {
    db.run("INSERT OR IGNORE INTO blobs (sha256, bytes, mime, created_at) VALUES (?, ?, ?, ?)", [sha, bytes, mime, nowMs]);
    insertBlobRefInTxn(db, sha, ref);
    store.txn.bumpSeq(db, "meta");
  });
  return sha;
}

export function getBlobRow(store: EngineStore, sha256: string): ScopedBlobRecord | null {
  return store.txn.withDb("ro", (db) => {
    const row = db.get<Omit<BlobRow, "bytes"> & { readonly bytes: SqlScalar }>("SELECT * FROM blobs WHERE sha256 = ?", [sha256]);
    if (row === null) return null;
    const scopes = db.all<BlobScopeSqlRow>("SELECT DISTINCT scope_key FROM blob_refs WHERE sha256 = ?", [sha256]).map((s) => s.scope_key);
    return { blob: { sha256: row.sha256, bytes: reqSqlBlob(row.bytes), mime: row.mime, created_at: row.created_at }, scopes };
  });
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
  return store.txn.inImmediate((db) => {
    const changes = db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = ? AND ref_id = ?", [scopeKey, refKind, refId]).changes;
    if (changes > 0) store.txn.bumpSeq(db, "meta");
    return changes;
  });
}
