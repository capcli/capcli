import { type CellMode, type CellRepairResult, DiagCode, createCapcliError, parseCellRef } from "@capcli/protocol";
import type { EngineRegistry } from "./driver.types.js";
import { readAppliedBundle, readRuntimeMeta } from "./store-meta.repo.js";
import { inImmediateTxn } from "./store-txn.core.js";
import type { EngineStore } from "./store.types.js";
import { cachedEngineRegistry } from "./store.wire.js";

/** Cross-table repair orchestration: registry singleton lookup + cell update + optional DLQ poison drop. */
export function repairQuarantinedCell(store: EngineStore, scopeKey: string, cellTarget: string, dropPoison: boolean): CellRepairResult {
  const meta = readRuntimeMeta(store);
  const bundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const registry: EngineRegistry | null = cachedEngineRegistry(store, bundle?.registry_json ?? null, bundle?.bundle_sha256);
  const registryCellModeOf = (cellId: string): CellMode | undefined => registry?.cells[cellId]?.concurrency.mode;
  const parsed = parseCellRef(cellTarget);
  const partitionKey = parsed.partitionKey ?? (registryCellModeOf(parsed.cellId) === "singleton" ? "_singleton" : undefined);
  if (partitionKey === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `repair target missing partition key ${cellTarget}` });
  return inImmediateTxn(store, (db) => {
    const res = db.run(
      "UPDATE cells SET status = 'active', paused_until = NULL WHERE cell_type = ? AND (? = '*' OR scope_key = ?) AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL",
      [parsed.cellId, scopeKey, scopeKey, partitionKey],
    );
    if (res.changes === 0)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `quarantined cell not found ${parsed.cellId}:${partitionKey}`,
        culprit: "caller",
      });
    if (dropPoison) {
      const prefix = partitionKey === "_singleton" ? `${parsed.cellId}.` : `${parsed.cellId}:${partitionKey}.`;
      db.run("UPDATE signals SET status = 'cancelled' WHERE (? = '*' OR scope_key = ?) AND status = 'dlq' AND target >= ? AND target < ?", [
        scopeKey,
        scopeKey,
        prefix,
        `${prefix}\u{10FFFF}`,
      ]);
    }
    return { cell_type: parsed.cellId, scope_key: scopeKey, partition_key: partitionKey, status: "active", dropped_poison: dropPoison };
  });
}
