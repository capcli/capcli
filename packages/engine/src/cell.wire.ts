import {
  type CellMode,
  type CellRepairResult,
  DiagCode,
  type JcsObject,
  type RegistryJson,
  failCore,
  fromEntries,
  isJcsObject,
  parseCellRef,
  parseJcs,
  parseSignalTarget,
  resolvePartition,
  utf8Bytes,
} from "@capcli/protocol";
import { type SqliteSession, zstdCompressBytes } from "@capcli/runtime";
import type { EngineStore } from "./engine.types.js";
import { insertJournalInTxn, systemJournalInsert } from "./journal.wire.js";
import type { CellRow, CellSqlRow } from "./store-rows.types.js";
import { decodeCellRow, inFilterClauseCore, mergeClauseSetsCore } from "./store-schema.core.js";
import { cachedRegistry } from "./store.wire.js";
import { readAppliedBundle, readRuntimeMeta } from "./store.wire.js";
import { bumpMutationSeq, countRows, inImmediateTxn, withStoreDb } from "./store.wire.js";

export function countAffectedCells(store: EngineStore, cellIds: readonly string[]): number {
  if (cellIds.length === 0) return 0;
  return withStoreDb(store, "ro", (db) =>
    countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")})`,
      cellIds,
    ),
  );
}
export function countLiveCellsByType(store: EngineStore, cellIds: readonly string[]): Readonly<Record<string, number>> {
  if (cellIds.length === 0) return {};
  return withStoreDb(store, "ro", (db) => {
    const rows = db.all<{ cell_type: string; cnt: number }>(
      `SELECT cell_type, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")}) GROUP BY cell_type`,
      cellIds,
    );
    return fromEntries(rows.map((r) => [r.cell_type, r.cnt]));
  });
}
export function readCellJsonState(store: EngineStore, cell_type: string, scope_key: string, partition_key: string): JcsObject | null {
  const row = withStoreDb(store, "ro", (db) =>
    db.get<Pick<CellSqlRow, "json_state">>(
      "SELECT json_state FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
      [cell_type, scope_key, partition_key],
    ),
  );
  if (row === null) return null;
  const parsed = parseJcs(row.json_state);
  return isJcsObject(parsed) ? parsed : null;
}
export function readActiveCells(store: EngineStore, scope_key: string): readonly CellRow[] {
  return withStoreDb(store, "ro", (db) => {
    const rows =
      scope_key !== "*"
        ? db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active' AND scope_key = ?", [scope_key])
        : db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active'");
    return rows.map(decodeCellRow);
  });
}

interface CellSnapshotFilter {
  readonly cell_types?: readonly string[] | undefined;
  readonly scope_keys?: readonly string[] | undefined;
}

export function readSnapshotCells(store: EngineStore, filter: CellSnapshotFilter): readonly CellRow[] {
  const { clauses, params } = mergeClauseSetsCore(
    inFilterClauseCore("cell_type", filter.cell_types),
    inFilterClauseCore("scope_key", filter.scope_keys),
  );
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  return withStoreDb(store, "ro", (db) =>
    db.all<CellSqlRow>(`SELECT * FROM cells${where} ORDER BY cell_type ASC, scope_key ASC, partition_key ASC`, params).map(decodeCellRow),
  );
}

export const CELL_ROW_SQL =
  "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1";
const EPOCH_SQL = "SELECT state_epoch FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? LIMIT 1";
export const readLiveEpochInTxn = (db: SqliteSession, cell: string, scope: string, pk: string): number =>
  cell.length === 0 ? 0 : (db.get<{ state_epoch: number }>(EPOCH_SQL, [cell, scope, pk])?.state_epoch ?? 0);
export type TargetCellPart = { readonly cellId: string; readonly pk: string };
export const resolveSignalCellPart = (
  target: string,
  tc: string | null,
  reg: RegistryJson | null,
  payload?: string,
  stored?: string | null,
): TargetCellPart | null => {
  if (target.startsWith("io.")) return null;
  const parsed = parseSignalTarget(target);
  const cellId = tc ?? (parsed.kind === "cell" ? parsed.cell_id : null);
  const concurrency = cellId === null ? undefined : reg?.cells[cellId]?.concurrency;
  const needsPayload =
    payload !== undefined &&
    !stored &&
    concurrency?.mode === "partitioned" &&
    !(parsed.kind === "cell" && parsed.partition_key !== undefined);
  const resolved = resolvePartition(
    {
      parsed,
      target_cell: tc,
      stored,
      concurrency,
      payload: needsPayload ? parseJcs(payload) : undefined,
    },
    "claim",
  );
  return resolved.cell_id === null || resolved.partition_key === null ? null : { cellId: resolved.cell_id, pk: resolved.partition_key };
};

export function repairQuarantinedCell(
  store: EngineStore,
  scope_key: string,
  cellTarget: string,
  dropPoison: boolean,
  nowMs: number,
): CellRepairResult {
  const meta = readRuntimeMeta(store);
  const bundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const registry: RegistryJson | null = cachedRegistry(store, bundle?.registry_json ?? null, bundle?.bundle_sha256);
  const registryCellModeOf = (cellId: string): CellMode | undefined => registry?.cells[cellId]?.concurrency.mode;
  const parsed = parseCellRef(cellTarget);
  const partition_key = parsed.partition_key ?? (registryCellModeOf(parsed.cell_id) === "singleton" ? "_singleton" : undefined);
  if (partition_key === undefined) failCore(DiagCode.E_CONTRACT_VIOLATION, `repair target missing partition key ${cellTarget}`, "caller");
  return inImmediateTxn(store, (db) => {
    const cell = db.get<Pick<CellRow, "scope_key" | "schema_ver" | "state_epoch" | "taint" | "json_state">>(
      "SELECT scope_key, schema_ver, state_epoch, taint, json_state FROM cells WHERE cell_type = ? AND (? = '*' OR scope_key = ?) AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL LIMIT 1",
      [parsed.cell_id, scope_key, scope_key, partition_key],
    );
    if (cell === null) failCore(DiagCode.E_CONTRACT_VIOLATION, `quarantined cell not found ${parsed.cell_id}:${partition_key}`, "caller");
    const res = db.run(
      "UPDATE cells SET status = 'active', paused_until = NULL WHERE cell_type = ? AND (? = '*' OR scope_key = ?) AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL",
      [parsed.cell_id, scope_key, scope_key, partition_key],
    );
    if (res.changes !== 1)
      failCore(DiagCode.E_CAS_DRIFT, `quarantined cell changed during repair ${parsed.cell_id}:${partition_key}`, "caller");
    let dropped = 0;
    if (dropPoison) {
      const prefix = partition_key === "_singleton" ? `${parsed.cell_id}.` : `${parsed.cell_id}:${partition_key}.`;
      dropped = db.run(
        "UPDATE signals SET status = 'cancelled' WHERE (? = '*' OR scope_key = ?) AND status = 'dlq' AND target >= ? AND target < ?",
        [scope_key, scope_key, prefix, `${prefix}\u{10FFFF}`],
      ).changes;
    }
    const commitSeq = bumpMutationSeq(db, "state");
    insertJournalInTxn(
      db,
      systemJournalInsert({
        turn_id: `cell_repair_${commitSeq}`,
        target: `${parsed.cell_id}.repair`,
        cell_type: parsed.cell_id,
        partition_key: partition_key,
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
    return { cell_type: parsed.cell_id, scope_key: scope_key, partition_key: partition_key, status: "active", dropped_poison: dropPoison };
  });
}
