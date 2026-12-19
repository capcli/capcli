import { type BlobRefInput, type EngineStoreHandle, createCapcliError } from "@capcli/protocol";
import { FROZEN_LIMITS } from "@capcli/protocol";
import { sha256BytesAdapter } from "./crypto.adapter";
import type { ScopedBlobRecord } from "./driver.types";
import { bumpWriteSeq, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import type { BlobScopeSqlRow, BlobSqlRow } from "./sqlite-row.core";
import { reqSqlBlob } from "./sqlite-row.core";

export function putBlobAdapter(store: EngineStoreHandle, bytes: Uint8Array, mime: string, ref: BlobRefInput, nowMs: number): string {
  const sha = sha256BytesAdapter(bytes);
  inImmediateTxn(store, (db) => {
    db.run("INSERT OR IGNORE INTO blobs (sha256, bytes, mime, created_at) VALUES (?, ?, ?, ?)", [sha, bytes, mime, nowMs]);
    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, ?, ?)", [
      sha,
      ref.scopeKey,
      ref.refKind,
      ref.refId,
    ]);
    bumpWriteSeq(db);
  });
  return sha;
}

export function getBlobAdapter(store: EngineStoreHandle, sha256: string): ScopedBlobRecord | null {
  return withEngineDb(store, "ro", (db) => {
    const row = db.query<BlobSqlRow, [string]>("SELECT * FROM blobs WHERE sha256 = ?").get(sha256);
    if (row === null) return null;
    const scopes = db
      .query<BlobScopeSqlRow, [string]>("SELECT DISTINCT scope_key FROM blob_refs WHERE sha256 = ?")
      .all(sha256)
      .map((s) => s.scope_key);
    return {
      blob: { sha256: row.sha256, bytes: reqSqlBlob(row.bytes), mime: row.mime, created_at: row.created_at },
      scopes,
    };
  });
}

export function attachBlobRefAdapter(store: EngineStoreHandle, sha256: string, ref: BlobRefInput): void {
  inImmediateTxn(store, (db) => {
    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, ?, ?)", [
      sha256,
      ref.scopeKey,
      ref.refKind,
      ref.refId,
    ]);
    bumpWriteSeq(db);
  });
}

export function detachBlobRefsAdapter(store: EngineStoreHandle, scopeKey: string, refKind: string, refId: string): number {
  return inImmediateTxn(store, (db) => {
    const changes = db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = ? AND ref_id = ?", [scopeKey, refKind, refId]).changes;
    if (changes > 0) bumpWriteSeq(db);
    return changes;
  });
}

export function sweepLifecycleRowsAdapter(
  store: EngineStoreHandle,
  nowMs: number,
): { readonly tombstonesDeleted: number; readonly blobsDeleted: number } {
  return inImmediateTxn(store, (db) => {
    const tombstonesDeleted = db.run("DELETE FROM cells WHERE deleted_at IS NOT NULL AND deleted_at <= ?", [
      nowMs - FROZEN_LIMITS.TOMBSTONE_GRACE_MS,
    ]).changes;
    const blobsDeleted = db.run("DELETE FROM blobs WHERE created_at <= ? AND sha256 NOT IN (SELECT sha256 FROM blob_refs)", [
      nowMs - FROZEN_LIMITS.BLOB_GC_GRACE_MS,
    ]).changes;
    if (tombstonesDeleted + blobsDeleted > 0) bumpWriteSeq(db);
    return { tombstonesDeleted, blobsDeleted };
  });
}

export function assertBlobScopeAccessAdapter(blobScopes: readonly string[], requestedScope: string, strictIsolation: boolean): void {
  if (!strictIsolation || requestedScope === "*") return;
  if (!blobScopes.includes(requestedScope)) throw createCapcliError("E_SCOPE_DENIED", `blob denied for scope ${requestedScope}`, "caller");
}
