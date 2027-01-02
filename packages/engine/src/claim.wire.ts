import {
  DiagCode,
  FROZEN_LIMITS,
  type JcsValue,
  type RegistryJson,
  type SystemLimits,
  canonicalizeJcs,
  failCore,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
  resolveModuleFieldsCore,
} from "@capcli/protocol";
import { type SqliteSession, readFreeDiskPct, sha256Hex } from "@capcli/runtime";
import { CELL_ROW_SQL, type TargetCellPart, readLiveEpochInTxn, resolveSignalCellPart } from "./cell.wire.js";
import { computeLeaseExpiryCore, computeWorkerBatchSizeCore } from "./dispatch.core.js";
import type { EngineStore, TurnRows } from "./engine.types.js";
import { reclaimStuckIoInTxn } from "./outbox.wire.js";
import { debitPermitBudgetInTxn } from "./permit.wire.js";
import { dlqPoisonSignalInTxn, leaseSignalInTxn, reclaimSignalsInTxn } from "./signal-queue.wire.js";
import type { CellSqlRow, PermitSqlRow, SignalRow, SignalSqlRow } from "./store-rows.types.js";
import { assertDiskMarginCore, decodeCellRow, decodePermitRow, decodeSignalRow } from "./store-schema.core.js";
import { cachedRegistry } from "./store.wire.js";
import {
  activeRegistryJson,
  bumpMutationSeq,
  bumpedCount,
  cacheParsablePayloadSha,
  inImmediateTxn,
  parsablePayloadSha,
  readInstanceConfig,
  withStoreDb,
} from "./store.wire.js";

export function reclaimExpiredLeases(store: EngineStore, atMs: number): number {
  return bumpedCount(store, (db) => {
    const registry = cachedRegistry(store, activeRegistryJson(db));
    return reclaimSignalsInTxn(db, atMs, DiagCode.E_LEASE_RECLAIMED, registry) + reclaimStuckIoInTxn(db, atMs, registry);
  });
}

const callerModuleOf = (db: SqliteSession, signal: SignalRow, reg: RegistryJson | null): string | undefined => {
  if (signal.causation_id === null) return undefined;
  const parent = db.get<{ target: string; target_cell: string | null }>("SELECT target, target_cell FROM signals WHERE id = ? LIMIT 1", [
    signal.causation_id,
  ]);
  if (parent === null) return undefined;
  try {
    const parsed = parseSignalTarget(parent.target);
    const callerCellId = parent.target_cell ?? (parsed.kind === "cell" ? parsed.cell_id : undefined);
    return callerCellId === undefined ? undefined : resolveModuleFieldsCore(reg, "cells", callerCellId).module;
  } catch {
    return undefined;
  }
};

export function readTurnRows(store: EngineStore, signal: SignalRow): TurnRows {
  return withStoreDb(store, "ro", (db) => {
    const registryRaw = activeRegistryJson(db);
    const reg = cachedRegistry(store, registryRaw);
    const part = resolveSignalCellPart(signal.target, signal.target_cell, reg, signal.payload_ref, signal.partition_key);
    const cRow = part !== null ? db.get<CellSqlRow>(CELL_ROW_SQL, [part.cellId, signal.scope_key, part.pk]) : null;
    const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [signal.permit_id]);
    const rootRow =
      signal.root_id !== signal.permit_id ? db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [signal.root_id]) : null;
    const corr_turn_count = db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [signal.corr_id])?.cnt ?? 0;
    return {
      cell: cRow === null ? null : decodeCellRow(cRow),
      live_epoch: part !== null ? readLiveEpochInTxn(db, part.cellId, signal.scope_key, part.pk) : 0,
      permit: pRow === null ? null : decodePermitRow(pRow),
      root_permit: rootRow === null ? null : decodePermitRow(rootRow),
      corr_turn_count,
      registry_json: registryRaw,
      caller_module: callerModuleOf(db, signal, reg),
    };
  });
}
type KeyRow = Pick<SignalSqlRow, "id" | "scope_key" | "target" | "target_cell" | "payload_ref" | "partition_key">;
type PlannedClaim = { readonly sig: SignalRow; readonly key: string; readonly part: TargetCellPart | null };
type PoisonSignal = { readonly id: string; readonly audit_meta_json: string };
const busyKeyOf = (row: KeyRow, reg: RegistryJson | null): string => {
  const part = resolveSignalCellPart(row.target, row.target_cell, reg, row.payload_ref, row.partition_key);
  return part !== null ? `${row.scope_key}\0${part.cellId}\0${part.pk}` : `${row.scope_key}\0${row.target_cell ?? ""}\0${row.target}`;
};
const safeBusyKeyOf = (row: KeyRow, reg: RegistryJson | null): string => {
  try {
    return busyKeyOf(row, reg);
  } catch {
    return `${row.scope_key}\0${row.target_cell ?? ""}\0${row.target}`;
  }
};
const isCellStatusBlocked = (db: SqliteSession, sig: SignalRow, part: TargetCellPart | null): boolean => {
  if (part === null) return false;
  const row = db.get<{ status: string }>(CELL_ROW_SQL, [part.cellId, sig.scope_key, part.pk]);
  return row !== null && (row.status === "quarantined" || row.status === "paused" || row.status === "retired");
};
const assertPayloadParsable = (store: EngineStore, signal_id: string, payload_ref: string): void => {
  const trimmed = payload_ref.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return;
  const sha = sha256Hex(payload_ref);
  if (parsablePayloadSha(store, signal_id) === sha) return;
  parseJcs(payload_ref);
  cacheParsablePayloadSha(store, signal_id, sha);
};
const poisonAuditJson = (row: SignalSqlRow, err: Error | null): string => {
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
  readonly bundle_sha: string | null;
  readonly registry: RegistryJson | null;
  readonly busyById: ReadonlyMap<string, string>;
  readonly ambiguousById: ReadonlyMap<string, string>;
  readonly candidates: readonly PlannedClaim[];
  readonly poison: readonly PoisonSignal[];
};
const KEY_ROW_SQL = "SELECT id, scope_key, target, target_cell, payload_ref, partition_key FROM signals";
const AMBIG_SQL =
  "SELECT s.id, s.scope_key, s.target, s.target_cell, s.payload_ref, s.partition_key FROM io_outbox i JOIN signals s ON s.id = i.signal_id WHERE i.status = 'ambiguous'";
const keyMapOf = (db: SqliteSession, sql: string, reg: RegistryJson | null): Map<string, string> =>
  new Map(db.all<KeyRow>(sql).map((r) => [r.id, safeBusyKeyOf(r, reg)]));
const deltaKeysOf = (db: SqliteSession, sql: string, known: ReadonlyMap<string, string>, reg: RegistryJson | null): Set<string> =>
  new Set(db.all<KeyRow>(sql).map((r) => known.get(r.id) ?? safeBusyKeyOf(r, reg)));
function claimPhase1(store: EngineStore, limit: number, nowMs: number): ClaimPhase1 {
  return withStoreDb(store, "ro", (db) => {
    const locked = db.get<{ cutover_locked: number }>("SELECT cutover_locked FROM runtime_meta WHERE id = 1");
    if (locked !== null && locked.cutover_locked !== 0)
      return { locked: true, bundle_sha: null, registry: null, busyById: new Map(), ambiguousById: new Map(), candidates: [], poison: [] };
    const regRow = db.get<{ active_bundle_sha: string | null; registry_json: string | null }>(
      "SELECT m.active_bundle_sha, b.registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
    );
    const registry = cachedRegistry(store, regRow?.registry_json ?? null, regRow?.active_bundle_sha);
    const busyById = keyMapOf(db, `${KEY_ROW_SQL} WHERE status = 'leased'`, registry);
    const ambiguousById = keyMapOf(db, AMBIG_SQL, registry);
    const rows = db.all<SignalSqlRow>(
      "SELECT * FROM signals WHERE status = 'queued' AND deliver_at <= ? ORDER BY CASE priority WHEN 'CONTROL' THEN 0 WHEN 'OPS' THEN 1 ELSE 2 END ASC, deliver_at ASC, id ASC LIMIT ?",
      [nowMs, Math.max(limit * 4, 16)],
    );
    const candidates: PlannedClaim[] = [];
    const poison: PoisonSignal[] = [];
    for (const row of rows) {
      try {
        assertPayloadParsable(store, row.id, row.payload_ref);
        const sig: SignalRow = { ...decodeSignalRow(row) };
        const part = resolveSignalCellPart(row.target, row.target_cell, registry, row.payload_ref, row.partition_key);
        candidates.push({ sig, key: busyKeyOf(row, registry), part });
      } catch (err) {
        poison.push({ id: row.id, audit_meta_json: poisonAuditJson(row, err instanceof Error ? err : null) });
      }
    }
    return { locked: false, bundle_sha: regRow?.active_bundle_sha ?? null, registry, busyById, ambiguousById, candidates, poison };
  });
}
const dlqPoisonSignals = (db: SqliteSession, poison: ClaimPhase1["poison"]): number =>
  poison.reduce((sum, entry) => sum + dlqPoisonSignalInTxn(db, entry.id, entry.audit_meta_json), 0);

interface ClaimLoopInput {
  readonly db: SqliteSession;
  readonly phase1: ClaimPhase1;
  readonly leaseUntil: number;
  readonly limit: number;
  readonly nowMs: number;
  readonly busy: Set<string>;
  readonly ambiguous: ReadonlySet<string>;
}

const claimCandidates = (input: ClaimLoopInput): SignalRow[] => {
  const { db, phase1, leaseUntil, limit, nowMs, busy, ambiguous } = input;
  const claimed: SignalRow[] = [];
  for (const plan of phase1.candidates) {
    if (claimed.length >= limit) break;
    const freshRow = db.get<SignalSqlRow>("SELECT * FROM signals WHERE id = ? LIMIT 1", [plan.sig.id]);
    if (freshRow === null || freshRow.status !== "queued" || freshRow.deliver_at > nowMs) continue;
    const sig = decodeSignalRow(freshRow);
    const part = resolveSignalCellPart(sig.target, sig.target_cell, phase1.registry, sig.payload_ref, sig.partition_key);
    const key = busyKeyOf(freshRow, phase1.registry);
    if (busy.has(key) || ambiguous.has(key) || isCellStatusBlocked(db, sig, part)) continue;
    const partition_key = part?.pk ?? sig.partition_key ?? null;
    if (leaseSignalInTxn(db, sig.id, leaseUntil, partition_key, nowMs)) {
      busy.add(key);
      claimed.push({
        ...sig,
        status: "leased",
        leased_until: leaseUntil,
        attempts: sig.attempts + 1,
        partition_key: partition_key,
      });
    }
  }
  return claimed;
};

function claimPhase2(store: EngineStore, phase1: ClaimPhase1, leaseUntil: number, limit: number, nowMs: number): readonly SignalRow[] {
  return inImmediateTxn(store, (db) => {
    const meta = db.get<{ cutover_locked: number; active_bundle_sha: string | null }>(
      "SELECT cutover_locked, active_bundle_sha FROM runtime_meta WHERE id = 1",
    );
    if (meta !== null && meta.cutover_locked !== 0) return [];
    if ((meta?.active_bundle_sha ?? null) !== phase1.bundle_sha) return [];
    const poisoned = dlqPoisonSignals(db, phase1.poison);
    const busy = deltaKeysOf(db, `${KEY_ROW_SQL} WHERE status = 'leased'`, phase1.busyById, phase1.registry);
    const ambiguous = deltaKeysOf(db, AMBIG_SQL, phase1.ambiguousById, phase1.registry);
    const claimed = claimCandidates({ db, phase1, leaseUntil, limit, nowMs, busy, ambiguous });
    if (claimed.length > 0 || poisoned > 0) bumpMutationSeq(db, "meta");
    return claimed;
  });
}
export function claimNextSignals(store: EngineStore, leaseUntil: number, limit: number, nowMs: number): readonly SignalRow[] {
  const phase1 = claimPhase1(store, limit, nowMs);
  if (phase1.locked || (phase1.candidates.length === 0 && phase1.poison.length === 0)) return [];
  return claimPhase2(store, phase1, leaseUntil, limit, nowMs);
}
export function preDebitPermitBudget(store: EngineStore, permit_id: string, root_id: string, units: number, debitLeaf = true): void {
  inImmediateTxn(store, (db) => {
    if (debitLeaf && !debitPermitBudgetInTxn(db, permit_id, units)) {
      failCore(DiagCode.E_BUDGET_EXHAUSTED, `permit ${permit_id} budget exhausted`, "caller");
    }
    if (root_id !== permit_id && !debitPermitBudgetInTxn(db, root_id, units)) {
      failCore(DiagCode.E_BUDGET_EXHAUSTED, `root permit ${root_id} budget exhausted`, "caller");
    }
    bumpMutationSeq(db, "meta");
  });
}

export function claimDispatchBatch(store: EngineStore, tickNow: number, limits: SystemLimits, maxBatch?: number): readonly SignalRow[] {
  reclaimExpiredLeases(store, tickNow);
  assertDiskMarginCore(readFreeDiskPct(store.db_path), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const batchSize = maxBatch ?? computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
  return claimNextSignals(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize, tickNow);
}
