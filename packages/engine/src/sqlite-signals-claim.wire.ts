import { type EngineStoreHandle, createCapcliError, parseSignalTarget } from "@capcli/protocol";
import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
import type { RawTurnRows } from "./driver.types";
import type { EngineRegistry } from "./engine-registry.types";
import { parseEngineRegistryCore } from "./registry.core";
import { activeRegistryJson, bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import { decodeCellRow, decodePermitRow, decodeSignalRow } from "./sqlite-row.core";
import type { CellSqlRow, DbSession, PermitSqlRow, SignalSqlRow } from "./sqlite-row.types";
import type { PermitRow, SignalRow } from "./store.types";

const QUEUE_MAX_ITEMS = 10_000;

export interface AdmissionRowsInTxn {
  readonly permit: PermitRow | null;
  readonly liveEpoch: number;
  readonly corrTurnCount: number;
  readonly queueFull: boolean;
  readonly registryJson: string | null;
}

const targetCellPart = (
  target: string,
  targetCell: string | null,
  registry: EngineRegistry | null,
): { readonly cellId: string; readonly partitionKey: string } | null => {
  if (target.startsWith("io.")) return null;
  if (targetCell !== null) {
    return registry?.cells[targetCell]?.concurrency.mode === "singleton" ? { cellId: targetCell, partitionKey: "_singleton" } : null;
  }
  const parsed = parseSignalTarget(target);
  if (parsed.kind !== "cell") return null;
  const pk = parsed.partitionKey ?? (registry?.cells[parsed.cellId]?.concurrency.mode === "singleton" ? "_singleton" : "");
  return pk.length > 0 ? { cellId: parsed.cellId, partitionKey: pk } : null;
};

export function readAdmissionRowsInTxn(
  db: DbSession,
  cellType: string,
  partitionKey: string,
  scopeKey: string,
  permitId: string,
  corrId?: string,
): AdmissionRowsInTxn {
  const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permitId]);
  const cRow =
    cellType.length > 0
      ? db.get<CellSqlRow>(
          "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
          [cellType, scopeKey, partitionKey],
        )
      : null;
  return {
    permit: pRow === null ? null : decodePermitRow(pRow),
    liveEpoch: cRow === null ? 0 : decodeCellRow(cRow).state_epoch,
    corrTurnCount: corrId !== undefined ? countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [corrId]) : 0,
    queueFull: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')") >= QUEUE_MAX_ITEMS,
    registryJson: activeRegistryJson(db),
  };
}

export function readTurnRows(store: EngineStoreHandle, signal: SignalRow): RawTurnRows {
  return withEngineDb(store, "ro", (db) => {
    const registryRaw = activeRegistryJson(db);
    const registry = registryRaw !== null ? parseEngineRegistryCore(registryRaw) : null;
    const part = targetCellPart(signal.target, signal.target_cell, registry);
    const cRow =
      part !== null
        ? db.get<CellSqlRow>(
            "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
            [part.cellId, signal.scope_key, part.partitionKey],
          )
        : null;
    const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [signal.permit_id]);
    const rootRow =
      signal.root_id !== signal.permit_id ? db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [signal.root_id]) : null;
    const corrTurnCount = db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [signal.corr_id])?.cnt ?? 0;
    return {
      cell: cRow === null ? null : decodeCellRow(cRow),
      permit: pRow === null ? null : decodePermitRow(pRow),
      rootPermit: rootRow === null ? null : decodePermitRow(rootRow),
      corrTurnCount,
      registryJson: registryRaw,
    };
  });
}

const busyKeyOf = (scopeKey: string, target: string, targetCell: string | null, registry: EngineRegistry | null): string => {
  const part = targetCellPart(target, targetCell, registry);
  return part !== null ? `${scopeKey}\0${part.cellId}\0${part.partitionKey}` : `${scopeKey}\0${targetCell ?? ""}\0${target}`;
};

const isCellStatusBlocked = (db: DbSession, sig: SignalRow, registry: EngineRegistry | null): boolean => {
  const part = targetCellPart(sig.target, sig.target_cell, registry);
  const row =
    part !== null
      ? db.get<{ status: string }>(
          "SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
          [part.cellId, sig.scope_key, part.partitionKey],
        )
      : (() => {
          const { cellType } = safeParseTargetCellPartsCore(sig.target);
          return cellType.length === 0
            ? null
            : db.get<{ status: string }>(
                "SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND deleted_at IS NULL ORDER BY state_epoch DESC LIMIT 1",
                [cellType, sig.scope_key],
              );
        })();
  return row !== null && (row.status === "quarantined" || row.status === "paused" || row.status === "retired");
};

export function claimNextSignals(store: EngineStoreHandle, leaseUntil: number, limit: number, nowMs: number): readonly SignalRow[] {
  return inImmediateTxn(store, (db) => {
    const locked = db.get<{ cutover_locked: number }>("SELECT cutover_locked FROM runtime_meta WHERE id = 1");
    if (locked !== null && locked.cutover_locked !== 0) return [];
    const regRaw = activeRegistryJson(db);
    const registry = regRaw !== null ? parseEngineRegistryCore(regRaw) : null;
    const busy = new Set<string>(
      db
        .all<SignalSqlRow>("SELECT * FROM signals WHERE status = 'leased'")
        .map((r) => busyKeyOf(r.scope_key, r.target, r.target_cell, registry)),
    );
    const ambiguousCells = new Set<string>(
      db
        .all<{ scope_key: string; target: string; target_cell: string | null }>(
          "SELECT i.scope_key, s.target, s.target_cell FROM io_outbox i JOIN signals s ON s.id = i.signal_id WHERE i.status = 'ambiguous'",
        )
        .map((r) => busyKeyOf(r.scope_key, r.target, r.target_cell, registry)),
    );
    const candidates = db
      .all<SignalSqlRow>(
        "SELECT * FROM signals WHERE status = 'queued' AND deliver_at <= ? ORDER BY CASE priority WHEN 'CONTROL' THEN 0 WHEN 'OPS' THEN 1 ELSE 2 END ASC, deliver_at ASC, id ASC LIMIT ?",
        [nowMs, Math.max(limit * 4, 16)],
      )
      .map(decodeSignalRow);
    const claimed: SignalRow[] = [];
    for (const sig of candidates) {
      if (claimed.length >= limit) break;
      const key = busyKeyOf(sig.scope_key, sig.target, sig.target_cell, registry);
      if (busy.has(key) || ambiguousCells.has(key) || isCellStatusBlocked(db, sig, registry)) continue;
      if (
        db.run("UPDATE signals SET status = 'leased', leased_until = ?, attempts = attempts + 1 WHERE id = ? AND status = 'queued'", [
          leaseUntil,
          sig.id,
        ]).changes === 1
      ) {
        busy.add(key);
        claimed.push({ ...sig, status: "leased", leased_until: leaseUntil, attempts: sig.attempts + 1 });
      }
    }
    return claimed;
  });
}

export function preDebitPermitBudget(store: EngineStoreHandle, permitId: string, rootId: string, units: number): void {
  inImmediateTxn(store, (db) => {
    if (
      db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, permitId, units]).changes === 0
    ) {
      throw createCapcliError("E_BUDGET_EXHAUSTED", `permit ${permitId} budget exhausted`, "caller");
    }
    if (
      rootId !== permitId &&
      db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, rootId, units]).changes === 0
    ) {
      throw createCapcliError("E_BUDGET_EXHAUSTED", `root permit ${rootId} budget exhausted`, "caller");
    }
    bumpWriteSeq(db);
  });
}
