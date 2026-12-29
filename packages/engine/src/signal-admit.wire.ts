import type { AdmissionEmitResult } from "@capcli/protocol";
import { DiagCode, canonicalizeJcs, createCapcliError, parseJcs } from "@capcli/protocol";
import type { SqliteSession } from "@capcli/runtime";
import type { AdmittedSignalInput, DedupSignalInput, RawAdmissionRows } from "./driver.types.js";
import { insertJournalInTxn } from "./journal.wire.js";
import { revokePermitRowInTxn } from "./permit-table.wire.js";
import { decodePermitRow } from "./row-decode.core.js";
import { findDedupSignalInTxn, insertSignalInTxn, readLiveEpochInTxn } from "./signal-store.wire.js";
import { activeRegistryJson, bumpMutationSeq, countRows, inImmediateTxn, withEngineDb } from "./store-txn.wire.js";
import type { EngineStore, JournalInsert, PermitSqlRow } from "./store.types.js";

const BLOB_REF_RE = /"blob:\/\/([0-9a-f]{64})"/g;
const extractBlobShas = (jsonText: string): readonly string[] => {
  const shas: string[] = [];
  for (const m of jsonText.matchAll(BLOB_REF_RE)) if (m[1] !== undefined) shas.push(m[1]);
  return [...new Set(shas)];
};

export function resolveDedupSignalInTxn(db: SqliteSession, input: DedupSignalInput): AdmissionEmitResult | null {
  const dup = findDedupSignalInTxn(db, {
    scopeKey: input.scopeKey,
    target: input.resolvedTarget,
    idempotencyKey: input.idempotencyKey,
    dedupGlobal: input.dedupGlobal === true,
  });
  if (dup === null) return null;
  if (input.dedupGlobal !== true && canonicalizeJcs(parseJcs(dup.payload_ref)) !== canonicalizeJcs(parseJcs(input.auditPayloadJson)))
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: `dedup key reused with a different payload for ${input.resolvedTarget}; original signal ${dup.id} stands, use a new --dedup-key for changed terms`,
      culprit: "caller",
    });
  return { signal_id: dup.id, corr_id: dup.corr_id, state_modified: false, deduplicated: true };
}

export function insertAdmittedSignalInTxn(
  store: EngineStore,
  db: SqliteSession,
  input: AdmittedSignalInput,
  nowMs: number,
): AdmissionEmitResult {
  const dup = resolveDedupSignalInTxn(db, input);
  if (dup !== null) return dup;
  insertSignalInTxn(store, db, {
    id: input.signalId,
    target: input.resolvedTarget,
    target_cell: null,
    partition_key: null,
    payload_ref: input.auditPayloadJson,
    permit_id: input.permitId,
    root_id: input.rootId,
    scope_key: input.scopeKey,
    corr_id: input.corrId,
    causation_id: null,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: input.idempotencyKey,
    priority: input.priority,
    schema_ver: input.schemaVer,
    precondition_json: input.preconditionJson,
    taint: input.taint,
    status: "queued",
    audit_meta_json: input.auditMetaJson,
  });
  for (const sha of extractBlobShas(input.auditPayloadJson)) {
    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, 'signal', ?)", [
      sha,
      input.scopeKey,
      input.signalId,
    ]);
  }
  bumpMutationSeq(db, "meta");
  return { signal_id: input.signalId, corr_id: input.corrId, state_modified: true, deduplicated: false };
}

export function insertDeniedJournal(store: EngineStore, row: JournalInsert, revokePermitId: string | null, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    insertJournalInTxn(db, row);
    if (revokePermitId !== null) revokePermitRowInTxn(db, revokePermitId, nowMs);
    bumpMutationSeq(db, "meta");
  });
}

export function readAdmissionRowsInTxn(input: {
  readonly db: SqliteSession;
  readonly cell: string;
  readonly pk: string;
  readonly scope: string;
  readonly permit: string;
  readonly corrId?: string | undefined;
}): RawAdmissionRows {
  const { db, cell, pk, scope, permit, corrId } = input;
  const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permit]);
  return {
    permit: pRow === null ? null : decodePermitRow(pRow),
    liveEpoch: readLiveEpochInTxn(db, cell, scope, pk),
    corrTurnCount: corrId !== undefined ? countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [corrId]) : 0,
    queueFull: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')") >= 10_000,
    registryJson: activeRegistryJson(db),
  };
}

export function readAdmissionRowsStore(store: EngineStore, cell: string, pk: string, scope: string, permit: string): RawAdmissionRows {
  return withEngineDb(store, "ro", (db) => readAdmissionRowsInTxn({ db, cell, pk, scope, permit }));
}
