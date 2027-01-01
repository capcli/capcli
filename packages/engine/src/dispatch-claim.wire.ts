import type { RegistryJson } from "@capcli/protocol";
import {
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type ResolvedViewSpec,
  type SchemaNode,
  type SystemLimits,
  type TurnViewData,
  type ViewFenceSpec,
  canonicalizeJcs,
  computeViewResultHashCore,
  createCapcliError,
  deriveTurnUuid,
  fromEntries,
  hmacSha256HexPure,
  isJcsObject,
  objectEntries,
  parseJcs,
  parseSignalTarget,
  safeTargetCellParts,
  utf8Bytes,
} from "@capcli/protocol";
import { type SqliteSession, readFreeDiskPct, readOptionalTextFile, sha256Hex } from "@capcli/runtime";
import {
  buildFenceViewDefCore,
  computeLeaseExpiryCore,
  computeWorkerBatchSizeCore,
  requireResolvedSqlCore,
} from "./dispatch-shared.core.js";
import type { ClaimedPrefetchRequest, EngineExecDeps, RawTurnRows } from "./driver.types.js";
import { insertJournalInTxn } from "./journal.wire.js";
import { reclaimStuckIoInTxn } from "./outbox.wire.js";
import { debitPermitBudgetInTxn } from "./permit-table.wire.js";
import { cachedRegistry } from "./registry.core.js";
import { decodeCellRow, decodePermitRow, decodeSignalRow } from "./row-decode.core.js";
import { redactSecrets } from "./schema-redact.core.js";
import {
  CELL_ROW_SQL,
  type TargetCellPart,
  dlqPoisonSignalInTxn,
  leaseSignalInTxn,
  readLiveEpochInTxn,
  reclaimLeasedSignalInTxn,
  resolveSignalCellPart,
} from "./signal-store.wire.js";
import { assertDiskMarginCore } from "./store-policy.core.js";
import { withStoreDb } from "./store-txn.wire.js";
import type { CellSqlRow, EngineStore, PermitSqlRow, SignalRow, SignalSqlRow } from "./store.types.js";
import { readInstanceConfig } from "./store.wire.js";

const sqlViewQueryOf = (deps: EngineExecDeps): NonNullable<EngineExecDeps["sqlViewQuery"]> => {
  if (deps.sqlViewQuery === null)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "sql-view-server handle not wired: kernel never runs view SQL itself; inject EngineExecDeps.sqlViewQuery",
      culprit: "engine",
      retryable: true,
    });
  return deps.sqlViewQuery;
};

export function claimDispatchBatch(store: EngineStore, tickNow: number, limits: SystemLimits, maxBatch?: number): readonly SignalRow[] {
  reclaimExpiredLeases(store, tickNow);
  assertDiskMarginCore(readFreeDiskPct(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const batchSize = maxBatch ?? computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
  return claimNextSignals(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize, tickNow);
}

export async function executeTurnPrefetches(
  deps: EngineExecDeps,
  scopeKey: string,
  prefetchDefs: readonly ClaimedPrefetchRequest[],
  maxPrefetchBytes: number,
): Promise<Readonly<Record<string, TurnViewData>>> {
  const out: Record<string, TurnViewData> = {};
  let totalBytes = 0;
  for (const req of prefetchDefs) {
    const res = await sqlViewQueryOf(deps)({ def: req.def, scope_key: scopeKey, params: req.params });
    const entry: TurnViewData = { items: res.items, result_sha256: res.result_sha256, view_id: req.def.id, params: req.params };
    totalBytes += utf8Bytes(canonicalizeJcs(entry)).byteLength;
    if (totalBytes > maxPrefetchBytes) {
      throw createCapcliError({
        code: DiagCode.E_PREFETCH_OVERFLOW,
        remedy: `prefetch exceeded ${maxPrefetchBytes} bytes`,
        culprit: "cell",
        measured: totalBytes,
        ceiling: maxPrefetchBytes,
      });
    }
    out[req.slot] = entry;
  }
  return out;
}

export const redactPrefetchedViews = (prefetched: Readonly<Record<string, TurnViewData>>, registry: RegistryJson | null): string => {
  const secretColsByView = new Map<string, readonly string[]>(objectEntries(registry?.views ?? {}).map(([id, v]) => [id, v.secret_cols]));
  const redacted: Record<string, TurnViewData> = {};
  for (const [slot, view] of objectEntries(prefetched)) {
    const secretCols = new Set(secretColsByView.get(view.view_id) ?? []);
    redacted[slot] = {
      ...view,
      items: view.items.map((row) => fromEntries(objectEntries(row).filter(([k]) => !secretCols.has(k)))),
    };
  }
  return canonicalizeJcs(redacted);
};

export async function resolveFenceViewSha(
  deps: EngineExecDeps,
  bundleDir: string,
  viewFence: ViewFenceSpec,
  scopeKey: string,
  registry: RegistryJson | null,
): Promise<string> {
  const viewId = viewFence.view_id;
  const sql = requireResolvedSqlCore(
    readOptionalTextFile(`${bundleDir}/views/${viewId}.sql`) ?? null,
    `no sql resolvable for fence view ${viewId}`,
  );
  const def = buildFenceViewDefCore(viewId, sql, registry);
  const win = viewFence.window;
  const envelope = await sqlViewQueryOf(deps)({
    def,
    scope_key: scopeKey,
    params: viewFence.params,
    ...(win?.after_key !== undefined ? { after_key: win.after_key } : {}),
    ...(win?.cut_key !== undefined ? { cut_key: win.cut_key } : {}),
  });
  if (win?.fields === undefined || win.fields.length === 0) return envelope.result_sha256;
  const wanted = new Set(win.fields);
  const projected: readonly JcsObject[] = envelope.items.map((row) => {
    const out: Record<string, JcsValue> = {};
    for (const [k, v] of objectEntries(row)) if (wanted.has(k)) out[k] = v;
    return out;
  });
  return computeViewResultHashCore(projected, envelope.pagination, def.volatile_cols, sha256Hex);
}

export const resolveViewDefFromBundle =
  (bundleDir: string, registry: RegistryJson | null): ((viewId: string) => ResolvedViewSpec | null) =>
  (viewId: string) => {
    const sql = readOptionalTextFile(`${bundleDir}/views/${viewId}.sql`);
    return sql === null || sql.length === 0 || registry?.views[viewId] === undefined ? null : buildFenceViewDefCore(viewId, sql, registry);
  };

const reclaimSchemaOf = (registry: RegistryJson | null, sig: ReturnType<typeof decodeSignalRow>): SchemaNode | null => {
  const parsed = parseSignalTarget(sig.target);
  if (parsed.kind === "cell") return registry?.cells[parsed.cellId]?.messages[parsed.msgName]?.schema ?? null;
  if (parsed.kind === "topic" && sig.target_cell !== null) return registry?.cells[sig.target_cell]?.subscribes[sig.target]?.schema ?? null;
  return null;
};

const reclaimSignalsInTxn = (
  db: SqliteSession,
  nowMs: number,
  leaseReclaimCode: string,
  registry: RegistryJson | null,
  deadEpoch = false,
): number => {
  let reclaimed = 0;
  const sql = deadEpoch
    ? "SELECT * FROM signals WHERE status = 'leased'"
    : "SELECT * FROM signals WHERE status = 'leased' AND leased_until IS NOT NULL AND leased_until <= ?";
  for (const raw of db.all<SignalSqlRow>(sql, deadEpoch ? [] : [nowMs])) {
    const sig = decodeSignalRow(raw);
    if (!reclaimLeasedSignalInTxn(db, sig.id)) continue;
    reclaimed += 1;
    const { cell_type: cellType, partition_key: partitionKey } = safeTargetCellParts(sig.target, sig.target_cell);
    const schema = reclaimSchemaOf(registry, sig);
    const inputJson = schema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), schema)) : sig.payload_ref;
    insertJournalInTxn(db, {
      turn_id: deriveTurnUuid(sig.permit_id, sig.id, sig.attempts, hmacSha256HexPure),
      signal_id: sig.id,
      corr_id: sig.corr_id,
      target: sig.target,
      cell_type: cellType,
      partition_key: partitionKey,
      scope_key: sig.scope_key,
      permit_id: sig.permit_id,
      audit_meta_json: sig.audit_meta_json,
      input_json: inputJson,
      pre_state_json: null,
      prefetched_json: null,
      ctx_ts: nowMs,
      outcome: "cell_fault",
      duration_ms: 0,
      attempts: sig.attempts,
      budget_spent: 1,
      error_code: leaseReclaimCode,
      state_diff_json: null,
      effects_json: "[]",
      logs_json: canonicalizeJcs([`lease expired and reclaimed for ${sig.target}`]),
      ingest_ts: nowMs,
    });
  }
  return reclaimed;
};

export function reclaimDeadEpochLeases(store: EngineStore, prevHeartbeatTs: number, atMs: number): number {
  if (prevHeartbeatTs <= 0 || atMs - prevHeartbeatTs < 3_000) return 0;
  return store.txn.bumpedCount((db) => {
    const registry = cachedRegistry(store, store.txn.activeRegistryJson(db));
    return reclaimSignalsInTxn(db, atMs, DiagCode.E_LEASE_RECLAIMED, registry, true);
  });
}

export function reclaimExpiredLeases(store: EngineStore, atMs: number): number {
  return store.txn.bumpedCount((db) => {
    const registry = cachedRegistry(store, store.txn.activeRegistryJson(db));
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
    const callerCellId = parent.target_cell ?? (parsed.kind === "cell" ? parsed.cellId : undefined);
    return callerCellId === undefined ? undefined : reg?.cells[callerCellId]?.module;
  } catch {
    return undefined;
  }
};

export function readTurnRows(store: EngineStore, signal: SignalRow): RawTurnRows {
  return withStoreDb(store, "ro", (db) => {
    const registryRaw = store.txn.activeRegistryJson(db);
    const reg = cachedRegistry(store, registryRaw);
    const part = resolveSignalCellPart(signal.target, signal.target_cell, reg, signal.payload_ref, signal.partition_key);
    const cRow = part !== null ? db.get<CellSqlRow>(CELL_ROW_SQL, [part.cellId, signal.scope_key, part.pk]) : null;
    const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [signal.permit_id]);
    const rootRow =
      signal.root_id !== signal.permit_id ? db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [signal.root_id]) : null;
    const corrTurnCount = db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [signal.corr_id])?.cnt ?? 0;
    return {
      cell: cRow === null ? null : decodeCellRow(cRow),
      liveEpoch: part !== null ? readLiveEpochInTxn(db, part.cellId, signal.scope_key, part.pk) : 0,
      permit: pRow === null ? null : decodePermitRow(pRow),
      rootPermit: rootRow === null ? null : decodePermitRow(rootRow),
      corrTurnCount,
      registryJson: registryRaw,
      callerModule: callerModuleOf(db, signal, reg),
    };
  });
}
type KeyRow = Pick<SignalSqlRow, "id" | "scope_key" | "target" | "target_cell" | "payload_ref" | "partition_key">;
type PlannedClaim = { readonly sig: SignalRow; readonly key: string; readonly part: TargetCellPart | null };
type PoisonSignal = { readonly id: string; readonly auditMetaJson: string };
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
const assertPayloadParsable = (payloadRef: string): void => {
  const trimmed = payloadRef.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) parseJcs(payloadRef);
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
      return { locked: true, registry: null, busyById: new Map(), ambiguousById: new Map(), candidates: [], poison: [] };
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
        assertPayloadParsable(row.payload_ref);
        const sig: SignalRow = { ...decodeSignalRow(row) };
        const part = resolveSignalCellPart(row.target, row.target_cell, registry, row.payload_ref, row.partition_key);
        candidates.push({ sig, key: busyKeyOf(row, registry), part });
      } catch (err) {
        poison.push({ id: row.id, auditMetaJson: poisonAuditJson(row, err instanceof Error ? err : null) });
      }
    }
    return { locked: false, registry, busyById, ambiguousById, candidates, poison };
  });
}
const dlqPoisonSignals = (db: SqliteSession, poison: ClaimPhase1["poison"]): number =>
  poison.reduce((sum, entry) => sum + dlqPoisonSignalInTxn(db, entry.id, entry.auditMetaJson), 0);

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
    if (busy.has(plan.key) || ambiguous.has(plan.key) || isCellStatusBlocked(db, plan.sig, plan.part)) continue;
    const partitionKey = plan.part?.pk ?? plan.sig.partition_key ?? null;
    if (leaseSignalInTxn(db, plan.sig.id, leaseUntil, partitionKey, nowMs)) {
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
};

function claimPhase2(store: EngineStore, phase1: ClaimPhase1, leaseUntil: number, limit: number, nowMs: number): readonly SignalRow[] {
  return store.txn.inImmediate((db) => {
    const locked = db.get<{ cutover_locked: number }>("SELECT cutover_locked FROM runtime_meta WHERE id = 1");
    if (locked !== null && locked.cutover_locked !== 0) return [];
    const poisoned = dlqPoisonSignals(db, phase1.poison);
    const busy = deltaKeysOf(db, `${KEY_ROW_SQL} WHERE status = 'leased'`, phase1.busyById, phase1.registry);
    const ambiguous = deltaKeysOf(db, AMBIG_SQL, phase1.ambiguousById, phase1.registry);
    const claimed = claimCandidates({ db, phase1, leaseUntil, limit, nowMs, busy, ambiguous });
    if (claimed.length > 0 || poisoned > 0) store.txn.bumpSeq(db, "meta");
    return claimed;
  });
}
export function claimNextSignals(store: EngineStore, leaseUntil: number, limit: number, nowMs: number): readonly SignalRow[] {
  const phase1 = claimPhase1(store, limit, nowMs);
  if (phase1.locked || (phase1.candidates.length === 0 && phase1.poison.length === 0)) return [];
  return claimPhase2(store, phase1, leaseUntil, limit, nowMs);
}
export function preDebitPermitBudget(store: EngineStore, permitId: string, rootId: string, units: number, debitLeaf = true): void {
  store.txn.inImmediate((db) => {
    if (debitLeaf && !debitPermitBudgetInTxn(db, permitId, units)) {
      throw createCapcliError({ code: DiagCode.E_BUDGET_EXHAUSTED, remedy: `permit ${permitId} budget exhausted`, culprit: "caller" });
    }
    if (rootId !== permitId && !debitPermitBudgetInTxn(db, rootId, units)) {
      throw createCapcliError({ code: DiagCode.E_BUDGET_EXHAUSTED, remedy: `root permit ${rootId} budget exhausted`, culprit: "caller" });
    }
    store.txn.bumpSeq(db, "meta");
  });
}
