import { type JcsObject, type SqlScalar, fromEntries, isJcsObject, parseJcs } from "@capcli/protocol";
import { decodeCellRow } from "./row-decode.core.js";
import { countRows, withEngineDb } from "./store-txn.core.js";
import type { CellRow, CellSqlRow, EngineStore } from "./store.types.js";

export function countAffectedCells(store: EngineStore, cellIds: readonly string[]): number {
  if (cellIds.length === 0) return 0;
  return withEngineDb(store, "ro", (db) =>
    countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")})`,
      cellIds,
    ),
  );
}
export function countLiveCellsByType(store: EngineStore, cellIds: readonly string[]): Readonly<Record<string, number>> {
  if (cellIds.length === 0) return {};
  return withEngineDb(store, "ro", (db) => {
    const rows = db.all<{ cell_type: string; cnt: number }>(
      `SELECT cell_type, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")}) GROUP BY cell_type`,
      cellIds,
    );
    return fromEntries(rows.map((r) => [r.cell_type, r.cnt]));
  });
}
export function readCellJsonState(store: EngineStore, cellType: string, scopeKey: string, partitionKey: string): JcsObject | null {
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
export function readActiveCells(store: EngineStore, scopeKey: string): readonly CellRow[] {
  return withEngineDb(store, "ro", (db) => {
    const rows =
      scopeKey !== "*"
        ? db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active' AND scope_key = ?", [scopeKey])
        : db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active'");
    return rows.map(decodeCellRow);
  });
}

export interface CellSnapshotFilter {
  readonly cellTypes?: readonly string[] | undefined;
  readonly scopeKeys?: readonly string[] | undefined;
}

export function readSnapshotCells(store: EngineStore, filter: CellSnapshotFilter): readonly CellRow[] {
  const clauses: string[] = [];
  const params: SqlScalar[] = [];
  if (filter.cellTypes !== undefined && filter.cellTypes.length > 0) {
    clauses.push(`cell_type IN (${filter.cellTypes.map(() => "?").join(", ")})`);
    params.push(...filter.cellTypes);
  }
  if (filter.scopeKeys !== undefined && filter.scopeKeys.length > 0) {
    clauses.push(`scope_key IN (${filter.scopeKeys.map(() => "?").join(", ")})`);
    params.push(...filter.scopeKeys);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  return withEngineDb(store, "ro", (db) =>
    db.all<CellSqlRow>(`SELECT * FROM cells${where} ORDER BY cell_type ASC, scope_key ASC, partition_key ASC`, params).map(decodeCellRow),
  );
}
