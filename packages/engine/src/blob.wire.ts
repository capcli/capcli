import { type BlobRefInput, type BlobRow, DiagCode, failCore } from "@capcli/protocol";
import { type SqlScalar, type SqliteSession, reqSqlBlob, sha256Bytes } from "@capcli/runtime";
import type { EngineStore, ScopedBlobRecord } from "./engine.types.js";
import type { BlobScopeSqlRow } from "./store-rows.types.js";
import { bumpedCount, inMetaBumpedTxn, withStoreDb } from "./store.wire.js";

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
    failCore(DiagCode.E_EGRESS_OVERFLOW, `blob ${bytes.byteLength} bytes exceeds ${maxBytes}`, "caller", {
      measured: bytes.byteLength,
      ceiling: maxBytes,
    });
  }
  const norm = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!allowedMime.some((m) => m.toLowerCase() === norm)) failCore(DiagCode.E_CONTRACT_VIOLATION, `disallowed blob mime ${mime}`, "caller");
  const sha = sha256Bytes(bytes);
  inMetaBumpedTxn(store, (db) => {
    db.run("INSERT OR IGNORE INTO blobs (sha256, bytes, mime, created_at) VALUES (?, ?, ?, ?)", [sha, bytes, mime, nowMs]);
    insertBlobRefInTxn(db, sha, ref);
  });
  return sha;
}

export function getBlob(store: EngineStore, scope_key: string, sha256: string, strictIsolation: boolean): BlobRow | null {
  const found = withStoreDb(store, "ro", (db): ScopedBlobRecord | null => {
    const row = db.get<Omit<BlobRow, "bytes"> & { readonly bytes: SqlScalar }>("SELECT * FROM blobs WHERE sha256 = ?", [sha256]);
    if (row === null) return null;
    const scopes = db.all<BlobScopeSqlRow>("SELECT DISTINCT scope_key FROM blob_refs WHERE sha256 = ?", [sha256]).map((s) => s.scope_key);
    return { blob: { sha256: row.sha256, bytes: reqSqlBlob(row.bytes), mime: row.mime, created_at: row.created_at }, scopes };
  });
  if (found === null) return null;
  if (strictIsolation && scope_key !== "*" && !found.scopes.includes(scope_key))
    failCore(DiagCode.E_SCOPE_DENIED, `blob denied for scope ${scope_key}`, "caller");
  return found.blob;
}

export function attachBlobRefRow(store: EngineStore, sha256: string, ref: BlobRefInput): void {
  inMetaBumpedTxn(store, (db) => insertBlobRefInTxn(db, sha256, ref));
}

export function detachBlobRefsRow(store: EngineStore, scope_key: string, refKind: string, refId: string): number {
  return bumpedCount(
    store,
    (db) => db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = ? AND ref_id = ?", [scope_key, refKind, refId]).changes,
  );
}

export const detachSignalBlobs = (db: SqliteSession, scope_key: string, signal_id: string): void => {
  db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'signal' AND ref_id = ?", [scope_key, signal_id]);
};

export const attachSignalBlobRefsInTxn = (db: SqliteSession, shas: readonly string[], scope_key: string, signal_id: string): void => {
  for (const sha of shas) insertBlobRefInTxn(db, sha, { scope_key: scope_key, ref_kind: "signal", ref_id: signal_id });
};
