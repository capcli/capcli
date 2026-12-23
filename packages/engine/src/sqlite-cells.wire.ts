import {
  type CellRepairResult,
  DiagCode,
  type EngineStoreHandle,
  type JcsObject,
  createCapcliError,
  fromEntries,
  isJcsObject,
  parseCellRef,
  parseJcs,
} from "@capcli/protocol";
import type { EngineRegistry } from "./driver.types.js";
import { parseEngineRegistryCore } from "./registry.core.js";
import { countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter.js";
import { decodeCellRow } from "./sqlite-row.core.js";
import { readAppliedBundle, readRuntimeMeta } from "./sqlite-runtime-meta.wire.js";
import type { CellSqlRow } from "./store.types.js";
import type { CellRow } from "./store.types.js";

export function countAffectedCells(store: EngineStoreHandle, cellIds: readonly string[]): number {
  if (cellIds.length === 0) return 0;
  return withEngineDb(store, "ro", (db) =>
    countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")})`,
      cellIds,
    ),
  );
}
export function countLiveCellsByType(store: EngineStoreHandle, cellIds: readonly string[]): Readonly<Record<string, number>> {
  if (cellIds.length === 0) return {};
  return withEngineDb(store, "ro", (db) => {
    const rows = db.all<{ cell_type: string; cnt: number }>(
      `SELECT cell_type, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")}) GROUP BY cell_type`,
      cellIds,
    );
    return fromEntries(rows.map((r) => [r.cell_type, r.cnt]));
  });
}
export function repairQuarantinedCell(
  store: EngineStoreHandle,
  scopeKey: string,
  cellTarget: string,
  dropPoison: boolean,
): CellRepairResult {
  const meta = readRuntimeMeta(store);
  const bundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const registry: EngineRegistry | null = bundle !== null ? parseEngineRegistryCore(bundle.registry_json) : null;
  const registryCellModeOf = (cellId: string): "stateless" | "singleton" | "partitioned" | undefined =>
    registry?.cells[cellId]?.concurrency.mode;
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
export function readCellJsonState(store: EngineStoreHandle, cellType: string, scopeKey: string, partitionKey: string): JcsObject | null {
  const row = withEngineDb(store, "ro", (db) =>
    db.get<Pick<CellSqlRow, "json_state">>(
      "SELECT json_state FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
      [cellType, scopeKey, partitionKey],
    ),
  );
  if (row === null) return null;
  const parsed = parseJcs(row.json_state);
  return isJcsObject(parsed) ? parsed : null;
}
export function readActiveCells(store: EngineStoreHandle, scopeKey: string): readonly CellRow[] {
  return withEngineDb(store, "ro", (db) => {
    const rows =
      scopeKey !== "*"
        ? db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active' AND scope_key = ?", [scopeKey])
        : db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active'");
    return rows.map(decodeCellRow);
  });
}
