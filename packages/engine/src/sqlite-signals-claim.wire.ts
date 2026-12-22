import {
  type CellConcurrency,
  type EngineStoreHandle,
  type JcsValue,
  canonicalizeJcs,
  createCapcliError,
  extractPartitionKeyFromPayload,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import type { RawTurnRows } from "./driver.types.js";
import type { EngineRegistry } from "./engine-registry.types.js";
import { parseEngineRegistryCore } from "./registry.core.js";
import { activeRegistryJson, bumpWriteSeq, countRows, inImmediateTxn, withEngineDbAdapter } from "./sqlite-pool.adapter.js";
import { cachedEngineRegistryAdapter } from "./sqlite-pool.adapter.js";
import { decodeCellRow, decodePermitRow, decodeSignalRow } from "./sqlite-row.core.js";
import type { CellSqlRow, DbSession, PermitSqlRow, SignalSqlRow } from "./sqlite-row.types.js";
import type { PermitRow, SignalRow } from "./store.types.js";
export interface AdmissionRowsInTxn {
  readonly permit: PermitRow | null;
  readonly liveEpoch: number;
  readonly corrTurnCount: number;
  readonly queueFull: boolean;
  readonly registryJson: string | null;
}
const CELL_SQL = "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1";
type TargetCellPart = { readonly cellId: string; readonly pk: string };
const pkFromPayload = (conc: Extract<CellConcurrency, { readonly mode: "partitioned" }>, payload: string): string | undefined => {
  const parsedPayload = parseJcs(payload);
  return isJcsObject(parsedPayload) ? extractPartitionKeyFromPayload(conc, parsedPayload) : undefined;
};
const fixedModePart = (cellId: string, reg: EngineRegistry | null): TargetCellPart | null => {
  const conc = reg?.cells[cellId]?.concurrency;
  return conc?.mode === "singleton" || conc?.mode === "stateless" ? { cellId, pk: `_${conc.mode}` } : null;
};
const partOf = (
  target: string,
  tc: string | null,
  reg: EngineRegistry | null,
  payload?: string,
  stored?: string | null,
): TargetCellPart | null => {
  if (target.startsWith("io.")) return null;
  const parsed = parseSignalTarget(target);
  const cellId = tc ?? (parsed.kind === "cell" ? parsed.cellId : null);
  if (cellId === null) return null;
  if (stored) return { cellId, pk: stored };
  const fixed = fixedModePart(cellId, reg);
  if (fixed !== null) return fixed;
  if (parsed.kind === "cell" && parsed.partitionKey !== undefined) return { cellId, pk: parsed.partitionKey };
  const conc = reg?.cells[cellId]?.concurrency;
  if (conc?.mode !== "partitioned" || payload === undefined) return null;
  const pk = pkFromPayload(conc, payload);
  return pk !== undefined ? { cellId, pk } : null;
};
export function readAdmissionRowsInTxn(
  db: DbSession,
  cell: string,
  pk: string,
  scope: string,
  permit: string,
  corrId?: string,
): AdmissionRowsInTxn {
  const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permit]);
  const cRow = cell.length > 0 ? db.get<CellSqlRow>(CELL_SQL, [cell, scope, pk]) : null;
  return {
    permit: pRow === null ? null : decodePermitRow(pRow),
    liveEpoch: cRow === null ? 0 : decodeCellRow(cRow).state_epoch,
    corrTurnCount: corrId !== undefined ? countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [corrId]) : 0,
    queueFull: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')") >= 10_000,
    registryJson: activeRegistryJson(db),
  };
}
export function readTurnRows(store: EngineStoreHandle, signal: SignalRow): RawTurnRows {
  return withEngineDbAdapter(store, "ro", (db) => {
    const registryRaw = activeRegistryJson(db);
    const reg = registryRaw !== null ? parseEngineRegistryCore(registryRaw) : null;
    const part = partOf(signal.target, signal.target_cell, reg, signal.payload_ref, signal.partition_key);
    const cRow = part !== null ? db.get<CellSqlRow>(CELL_SQL, [part.cellId, signal.scope_key, part.pk]) : null;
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
type ClaimSignalRow = SignalSqlRow & { readonly partition_key: string | null };
type KeyRow = Pick<ClaimSignalRow, "id" | "scope_key" | "target" | "target_cell" | "payload_ref" | "partition_key">;
type PlannedClaim = { readonly sig: SignalRow; readonly key: string; readonly part: TargetCellPart | null };
type PoisonSignal = { readonly id: string; readonly auditMetaJson: string };
const parseRegistryCached = (bundleSha: string | null, registryJson: string): EngineRegistry =>
  bundleSha === null
    ? parseEngineRegistryCore(registryJson)
    : cachedEngineRegistryAdapter(bundleSha, () => parseEngineRegistryCore(registryJson));
const busyKeyOf = (row: KeyRow, reg: EngineRegistry | null): string => {
  const part = partOf(row.target, row.target_cell, reg, row.payload_ref, row.partition_key);
  return part !== null ? `${row.scope_key}\0${part.cellId}\0${part.pk}` : `${row.scope_key}\0${row.target_cell ?? ""}\0${row.target}`;
};
const safeBusyKeyOf = (row: KeyRow, reg: EngineRegistry | null): string => {
  try {
    return busyKeyOf(row, reg);
  } catch {
    return `${row.scope_key}\0${row.target_cell ?? ""}\0${row.target}`;
  }
};
const isCellStatusBlocked = (db: DbSession, sig: SignalRow, part: TargetCellPart | null): boolean => {
  if (part === null) return false;
  const row = db.get<{ status: string }>(CELL_SQL, [part.cellId, sig.scope_key, part.pk]);
  return row !== null && (row.status === "quarantined" || row.status === "paused" || row.status === "retired");
};
const assertPayloadParsable = (payloadRef: string): void => {
  const trimmed = payloadRef.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) parseJcs(payloadRef);
};
const poisonAuditJson = (row: ClaimSignalRow, err: Error | null): string => {
  let base: Record<string, JcsValue> = {};
  try {
    const parsed = row.audit_meta_json !== null ? parseJcs(row.audit_meta_json) : null;
    if (isJcsObject(parsed)) base = { ...parsed };
  } catch {
    base = {};
  }
  return canonicalizeJcs({
    ...base,
    poison_payload: true,
    poison_reason: (err?.message ?? "unknown poison payload").slice(0, 200),
  });
};
type ClaimPhase1 = {
  readonly locked: boolean;
  readonly registry: EngineRegistry | null;
  readonly busyById: ReadonlyMap<string, string>;
  readonly ambiguousById: ReadonlyMap<string, string>;
  readonly candidates: readonly PlannedClaim[];
  readonly poison: readonly PoisonSignal[];
};
const KEY_ROW_SQL = "SELECT id, scope_key, target, target_cell, payload_ref, partition_key FROM signals";
const AMBIG_SQL =
  "SELECT s.id, s.scope_key, s.target, s.target_cell, s.payload_ref, s.partition_key FROM io_outbox i JOIN signals s ON s.id = i.signal_id WHERE i.status = 'ambiguous'";
const keyMapOf = (db: DbSession, sql: string, reg: EngineRegistry | null): Map<string, string> =>
  new Map(db.all<KeyRow>(sql).map((r) => [r.id, safeBusyKeyOf(r, reg)]));
const deltaKeysOf = (db: DbSession, sql: string, known: ReadonlyMap<string, string>, reg: EngineRegistry | null): Set<string> =>
  new Set(db.all<KeyRow>(sql).map((r) => known.get(r.id) ?? safeBusyKeyOf(r, reg)));
function claimPhase1(store: EngineStoreHandle, limit: number, nowMs: number): ClaimPhase1 {
  return withEngineDbAdapter(store, "ro", (db) => {
    const locked = db.get<{ cutover_locked: number }>("SELECT cutover_locked FROM runtime_meta WHERE id = 1");
    if (locked !== null && locked.cutover_locked !== 0)
      return { locked: true, registry: null, busyById: new Map(), ambiguousById: new Map(), candidates: [], poison: [] };
    const regRow = db.get<{ active_bundle_sha: string | null; registry_json: string | null }>(
      "SELECT m.active_bundle_sha, b.registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
    );
    const registry = regRow?.registry_json ? parseRegistryCached(regRow.active_bundle_sha, regRow.registry_json) : null;
    const busyById = keyMapOf(db, `${KEY_ROW_SQL} WHERE status = 'leased'`, registry);
    const ambiguousById = keyMapOf(db, AMBIG_SQL, registry);
    const rows = db.all<ClaimSignalRow>(
      "SELECT * FROM signals WHERE status = 'queued' AND deliver_at <= ? ORDER BY CASE priority WHEN 'CONTROL' THEN 0 WHEN 'OPS' THEN 1 ELSE 2 END ASC, deliver_at ASC, id ASC LIMIT ?",
      [nowMs, Math.max(limit * 4, 16)],
    );
    const candidates: PlannedClaim[] = [];
    const poison: PoisonSignal[] = [];
    for (const row of rows) {
      try {
        assertPayloadParsable(row.payload_ref);
        const sig: SignalRow = { ...decodeSignalRow(row), partition_key: row.partition_key };
        const part = partOf(row.target, row.target_cell, registry, row.payload_ref, row.partition_key);
        candidates.push({ sig, key: busyKeyOf(row, registry), part });
      } catch (err) {
        poison.push({ id: row.id, auditMetaJson: poisonAuditJson(row, err instanceof Error ? err : null) });
      }
    }
    return { locked: false, registry, busyById, ambiguousById, candidates, poison };
  });
}
function claimPhase2(
  store: EngineStoreHandle,
  phase1: ClaimPhase1,
  leaseUntil: number,
  limit: number,
  nowMs: number,
): readonly SignalRow[] {
  return inImmediateTxn(store, (db) => {
    const locked = db.get<{ cutover_locked: number }>("SELECT cutover_locked FROM runtime_meta WHERE id = 1");
    if (locked !== null && locked.cutover_locked !== 0) return [];
    for (const poison of phase1.poison) {
      db.run("UPDATE signals SET status = 'dlq', attempts = attempts + 1, audit_meta_json = ? WHERE id = ? AND status = 'queued'", [
        poison.auditMetaJson,
        poison.id,
      ]);
    }
    const busy = deltaKeysOf(db, `${KEY_ROW_SQL} WHERE status = 'leased'`, phase1.busyById, phase1.registry);
    const ambiguous = deltaKeysOf(db, AMBIG_SQL, phase1.ambiguousById, phase1.registry);
    const claimed: SignalRow[] = [];
    for (const plan of phase1.candidates) {
      if (claimed.length >= limit) break;
      if (busy.has(plan.key) || ambiguous.has(plan.key) || isCellStatusBlocked(db, plan.sig, plan.part)) continue;
      const partitionKey = plan.part?.pk ?? plan.sig.partition_key ?? null;
      const updated = db.run(
        "UPDATE signals SET status = 'leased', leased_until = ?, attempts = attempts + 1, partition_key = ? WHERE id = ? AND status = 'queued' AND deliver_at <= ?",
        [leaseUntil, partitionKey, plan.sig.id, nowMs],
      ).changes;
      if (updated === 1) {
        busy.add(plan.key);
        claimed.push({
          ...plan.sig,
          status: "leased",
          leased_until: leaseUntil,
          attempts: plan.sig.attempts + 1,
          partition_key: partitionKey,
        });
      }
    }
    return claimed;
  });
}
export function claimNextSignals(store: EngineStoreHandle, leaseUntil: number, limit: number, nowMs: number): readonly SignalRow[] {
  const phase1 = claimPhase1(store, limit, nowMs);
  if (phase1.locked || (phase1.candidates.length === 0 && phase1.poison.length === 0)) return [];
  return claimPhase2(store, phase1, leaseUntil, limit, nowMs);
}
export function preDebitPermitBudget(store: EngineStoreHandle, permitId: string, rootId: string, units: number, debitLeaf = true): void {
  inImmediateTxn(store, (db) => {
    if (
      debitLeaf &&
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
