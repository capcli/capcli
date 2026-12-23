import {
  type CellStateUpgrade,
  DiagCode,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type FullCutoverCommitInput,
  createCapcliError,
  objectEntries,
} from "@capcli/protocol";
import { safeTargetCellParts } from "@capcli/protocol";
import { nowMs, stderrLog } from "@capcli/runtime";
import type { PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types.js";
import type { DbSession } from "./driver.types.js";
import { bumpWriteSeq, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter.js";
import { decodeCellRow } from "./sqlite-row.core.js";
import { readRuntimeMeta } from "./sqlite-runtime-meta.wire.js";
import { reconcileCellIndexes } from "./sqlite-schema.wire.js";
import type { CellSqlRow, SignalIdTargetSqlRow, StaleSignalSqlRow } from "./store.types.js";

export function readPendingUpcastCells(store: EngineStoreHandle): readonly PendingCellUpcastRow[] {
  return withEngineDb(store, "ro", (db) =>
    db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL").map((row) => {
      const d = decodeCellRow(row);
      return {
        cellType: d.cell_type,
        scopeKey: d.scope_key,
        partitionKey: d.partition_key,
        stateEpoch: d.state_epoch,
        schema_ver: d.schema_ver,
        jsonState: d.json_state,
      };
    }),
  );
}
export function readPendingUpcastSignals(store: EngineStoreHandle): readonly PendingSignalUpcastRow[] {
  return withEngineDb(store, "ro", (db) =>
    db
      .all<SignalIdTargetSqlRow>("SELECT id, target, schema_ver, payload_ref FROM signals WHERE status IN ('queued','leased')")
      .map((r) => ({
        signalId: r.id,
        target: r.target,
        schema_ver: r.schema_ver,
        payloadRef: r.payload_ref,
      })),
  );
}
function upcastCellsInTxn(db: DbSession, upgrades: readonly CellStateUpgrade[]): void {
  for (const u of upgrades) {
    const res = db.run(
      "UPDATE cells SET schema_ver = ?, json_state = ?, state_epoch = state_epoch + 1 WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND state_epoch = ? AND deleted_at IS NULL",
      [u.toSchemaVer, u.nextJsonState, u.cellType, u.scopeKey, u.partitionKey, u.expectedEpoch],
    );
    if (res.changes !== 1)
      throw createCapcliError({
        code: DiagCode.E_CAS_DRIFT,
        remedy: `cell upcast epoch drift ${u.cellType}:${u.partitionKey}`,
        culprit: "caller",
      });
  }
}
function upcastSignalsInTxn(
  db: DbSession,
  upgrades: readonly { readonly signalId: string; readonly toSchemaVer: number; readonly nextPayloadRef: string }[],
): void {
  for (const s of upgrades) {
    const res = db.run(
      "UPDATE signals SET schema_ver = ?, payload_ref = ? WHERE id = ? AND schema_ver < ? AND status IN ('queued','leased')",
      [s.toSchemaVer, s.nextPayloadRef, s.signalId, s.toSchemaVer],
    );
    if (res.changes !== 1)
      throw createCapcliError({ code: DiagCode.E_CAS_DRIFT, remedy: `signal upcast drift ${s.signalId}`, culprit: "caller" });
  }
}
function expireStaleQueuedSignalsInTxn(db: DbSession, targetSchemaVers?: Readonly<Record<string, number>>): number {
  const queued = db.all<StaleSignalSqlRow>("SELECT id, target, schema_ver FROM signals WHERE status = 'queued'");
  const cellVer = new Map<string, number>(
    targetSchemaVers !== undefined
      ? objectEntries(targetSchemaVers)
      : db
          .all<{ cell_type: string; schema_ver: number }>(
            "SELECT cell_type, MAX(schema_ver) AS schema_ver FROM cells WHERE deleted_at IS NULL GROUP BY cell_type",
          )
          .map((r): readonly [string, number] => [r.cell_type, r.schema_ver]),
  );
  let expired = 0;
  for (const sig of queued) {
    const { cellType: cellId } = safeTargetCellParts(sig.target);
    const liveVer = cellId.length > 0 ? cellVer.get(cellId) : undefined;
    if (liveVer !== undefined && sig.schema_ver < liveVer) {
      expired += db.run("UPDATE signals SET status = 'expired' WHERE id = ? AND status = 'queued'", [sig.id]).changes;
    }
  }
  return expired;
}
export function commitCutoverFullAtomic(store: EngineStoreHandle, input: FullCutoverCommitInput): void {
  const activeSha = readRuntimeMeta(store).active_bundle_sha;
  if (activeSha !== input.expectedBaseSha) {
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: `cutover base ${activeSha ?? "none"} != ${input.expectedBaseSha ?? "none"}`,
      culprit: "caller",
    });
  }
  for (const cellId of Object.keys(input.cellIndexes).sort()) {
    const specs = input.cellIndexes[cellId];
    if (specs !== undefined) reconcileCellIndexes(store, cellId, specs, input.maxIndexes);
  }
  const start = nowMs();
  try {
    inImmediateTxn(store, (db) => {
      const base =
        db.get<{ active_bundle_sha: string | null }>("SELECT active_bundle_sha FROM runtime_meta WHERE id = 1")?.active_bundle_sha ?? null;
      if (base !== input.expectedBaseSha)
        throw createCapcliError({
          code: DiagCode.E_CAS_DRIFT,
          remedy: `cutover base ${base ?? "none"} != ${input.expectedBaseSha ?? "none"}`,
          culprit: "caller",
        });
      db.run(
        "INSERT OR IGNORE INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, ?, ?, ?)",
        [input.bundle.bundle_sha256, input.bundle.registry_json, input.bundle.contracts_dts, input.bundle.artifacts_zst, input.nowMs],
      );
      upcastCellsInTxn(db, input.cellUpgrades);
      upcastSignalsInTxn(db, input.signalUpgrades);
      expireStaleQueuedSignalsInTxn(db, input.cellSchemaVers);
      if (input.approvePendingId !== undefined) {
        const res = db.run("UPDATE pending_applies SET status = 'approved' WHERE id = ? AND status = 'pending'", [input.approvePendingId]);
        if (res.changes !== 1)
          throw createCapcliError({
            code: DiagCode.E_CONTRACT_VIOLATION,
            remedy: `pending apply not pending ${input.approvePendingId}`,
            culprit: "caller",
          });
      }
      db.run("UPDATE runtime_meta SET active_bundle_sha = ?, write_seq = write_seq + 1 WHERE id = 1", [input.bundle.bundle_sha256]);
    });
  } finally {
    const elapsed = nowMs() - start;
    if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
      stderrLog("txn_budget_exceeded", { op: "cutover", elapsed_ms: elapsed, ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS });
    }
  }
}
export function expireStaleSignals(store: EngineStoreHandle): number {
  return inImmediateTxn(store, (db) => {
    const expired = expireStaleQueuedSignalsInTxn(db);
    if (expired > 0) bumpWriteSeq(db);
    return expired;
  });
}
