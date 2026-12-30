import type { RegistryJson } from "@capcli/protocol";
import { type CellMode, type CellRepairResult, DiagCode, createCapcliError, parseCellRef, utf8Bytes } from "@capcli/protocol";
import { zstdCompressBytes } from "@capcli/runtime";
import { insertJournalInTxn, systemJournalInsert } from "./journal.wire.js";
import { readAppliedBundle, readRuntimeMeta } from "./store-meta.wire.js";
import { assertMirrorSyncVerifiableSync } from "./store-policy.core.js";
import { bumpMutationSeq, inImmediateTxn } from "./store-txn.wire.js";
import type { EngineStore } from "./store.types.js";
import { cachedRegistry } from "./store.wire.js";

interface RepairCellRow {
  readonly scope_key: string;
  readonly schema_ver: number;
  readonly state_epoch: number;
  readonly taint: "clean" | "untrusted";
  readonly json_state: string;
}

export function repairQuarantinedCell(
  store: EngineStore,
  scopeKey: string,
  cellTarget: string,
  dropPoison: boolean,
  nowMs: number,
): CellRepairResult {
  assertMirrorSyncVerifiableSync(store);
  const meta = readRuntimeMeta(store);
  const bundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const registry: RegistryJson | null = cachedRegistry(store, bundle?.registry_json ?? null, bundle?.bundle_sha256);
  const registryCellModeOf = (cellId: string): CellMode | undefined => registry?.cells[cellId]?.concurrency.mode;
  const parsed = parseCellRef(cellTarget);
  const partitionKey = parsed.partitionKey ?? (registryCellModeOf(parsed.cellId) === "singleton" ? "_singleton" : undefined);
  if (partitionKey === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `repair target missing partition key ${cellTarget}` });
  return inImmediateTxn(store, (db) => {
    const cell = db.get<RepairCellRow>(
      "SELECT scope_key, schema_ver, state_epoch, taint, json_state FROM cells WHERE cell_type = ? AND (? = '*' OR scope_key = ?) AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL LIMIT 1",
      [parsed.cellId, scopeKey, scopeKey, partitionKey],
    );
    if (cell === null)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `quarantined cell not found ${parsed.cellId}:${partitionKey}`,
        culprit: "caller",
      });
    const res = db.run(
      "UPDATE cells SET status = 'active', paused_until = NULL WHERE cell_type = ? AND (? = '*' OR scope_key = ?) AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL",
      [parsed.cellId, scopeKey, scopeKey, partitionKey],
    );
    if (res.changes !== 1)
      throw createCapcliError({
        code: DiagCode.E_CAS_DRIFT,
        remedy: `quarantined cell changed during repair ${parsed.cellId}:${partitionKey}`,
        culprit: "caller",
      });
    let dropped = 0;
    if (dropPoison) {
      const prefix = partitionKey === "_singleton" ? `${parsed.cellId}.` : `${parsed.cellId}:${partitionKey}.`;
      dropped = db.run(
        "UPDATE signals SET status = 'cancelled' WHERE (? = '*' OR scope_key = ?) AND status = 'dlq' AND target >= ? AND target < ?",
        [scopeKey, scopeKey, prefix, `${prefix}\u{10FFFF}`],
      ).changes;
    }
    const commitSeq = bumpMutationSeq(db, "state");
    insertJournalInTxn(
      db,
      systemJournalInsert({
        turn_id: `cell_repair_${commitSeq}`,
        target: `${parsed.cellId}.repair`,
        cell_type: parsed.cellId,
        partition_key: partitionKey,
        scope_key: cell.scope_key,
        nowMs,
        state_diff_json: JSON.stringify({ status: "active", dropped_poison: dropPoison, dropped_dlq: dropped }),
        commit_seq: commitSeq,
        state_epoch: cell.state_epoch,
        schema_ver: cell.schema_ver,
        taint: cell.taint,
        post_state_zst: zstdCompressBytes(utf8Bytes(cell.json_state)),
      }),
    );
    return { cell_type: parsed.cellId, scope_key: scopeKey, partition_key: partitionKey, status: "active", dropped_poison: dropPoison };
  });
}
