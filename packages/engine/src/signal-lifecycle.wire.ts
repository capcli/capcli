import {
  type AdmissionEmitResult,
  DiagCode,
  type IoReply,
  type JcsValue,
  type SchemaNode,
  type Taint,
  canonicalizeJcs,
  createCapcliError,
  deriveTurnUuid,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
  resolveTargetPartition,
  safeTargetCellParts,
} from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/runtime";
import type { EngineRegistry, RawAdmissionRows, RawTurnRows } from "./driver.types.js";
import { insertJournalInTxn } from "./journal.wire.js";
import { revokePermitRowInTxn } from "./permit-table.wire.js";
import { decodeCellRow, decodePermitRow, decodeSignalRow, reqSignalPriority } from "./row-decode.core.js";
import { redactSecrets } from "./schema-redact.core.js";
import { findDedupSignalInTxn, insertSignalRowInTxn, readReplySourceInTxn } from "./signal.wire.js";
import { activeRegistryJson, bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./store-txn.core.js";
import type {
  CellSqlRow,
  EngineStore,
  JournalInsert,
  PermitSqlRow,
  SignalInsert,
  SignalRow,
  SignalSqlRow,
  StoreSession,
} from "./store.types.js";
import { cachedEngineRegistry } from "./store.wire.js";

const BLOB_REF_RE = /"blob:\/\/([0-9a-f]{64})"/g;
const extractBlobShas = (jsonText: string): readonly string[] => {
  const shas: string[] = [];
  for (const m of jsonText.matchAll(BLOB_REF_RE)) if (m[1] !== undefined) shas.push(m[1]);
  return [...new Set(shas)];
};

const registryConcurrency = (store: EngineStore, db: StoreSession, cellId: string) => {
  const row = db.get<{ active_bundle_sha: string | null; registry_json: string | null }>(
    "SELECT m.active_bundle_sha AS active_bundle_sha, b.registry_json AS registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  if (row === null || row.registry_json === null) return undefined;
  const registry = cachedEngineRegistry(store, row.registry_json, row.active_bundle_sha);
  return registry?.cells[cellId]?.concurrency;
};
const deriveInsertPartition = (
  store: EngineStore,
  db: StoreSession,
  s: SignalInsert,
): { readonly targetCell: string | null; readonly partitionKey: string | null } => {
  let parsed: ReturnType<typeof parseSignalTarget> | null = null;
  try {
    parsed = parseSignalTarget(s.target);
  } catch {
    parsed = null;
  }
  const targetCell = s.target_cell ?? (parsed?.kind === "cell" ? parsed.cellId : null);
  try {
    const resolved = resolveTargetPartition({
      policy: "insert",
      parsed: parsed ?? undefined,
      targetCell: s.target_cell,
      stored: s.partition_key,
      concurrency: () => (targetCell === null ? undefined : registryConcurrency(store, db, targetCell)),
      payload: () => parseJcs(s.payload_ref),
    });
    return { targetCell: resolved.cellId, partitionKey: resolved.partitionKey };
  } catch {
    return { targetCell, partitionKey: null };
  }
};

export function insertSignalInTxn(store: EngineStore, db: StoreSession, s: SignalInsert): void {
  const derived = deriveInsertPartition(store, db, s);
  insertSignalRowInTxn(db, s, derived.targetCell, derived.partitionKey);
}

interface EnqueueReplyInput {
  readonly store: EngineStore;
  readonly db: StoreSession;
  readonly outboxId: string;
  readonly scopeKey: string;
  readonly replyTo: string;
  readonly signalId: string;
  readonly reply: IoReply;
  readonly dedupPrefix: string;
  readonly nowMs: number;
  readonly priorityOverride?: SignalInsert["priority"] | undefined;
}

export function enqueueReplyInTxn(input: EnqueueReplyInput): void {
  const { store, db, outboxId, scopeKey, replyTo, signalId, reply, dedupPrefix, nowMs, priorityOverride } = input;
  const src = readReplySourceInTxn(db, signalId);
  insertSignalInTxn(store, db, {
    id: `${dedupPrefix}_${outboxId}`,
    partition_key: null,
    target: replyTo,
    target_cell: null,
    payload_ref: canonicalizeJcs(reply),
    permit_id: src?.permit_id ?? "",
    root_id: src?.root_id ?? "",
    scope_key: scopeKey,
    corr_id: src?.corr_id ?? outboxId,
    causation_id: signalId,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: `${dedupPrefix}:${outboxId}`,
    priority: priorityOverride ?? (src !== null ? reqSignalPriority(src.priority) : "WORK"),
    schema_ver: src?.schema_ver ?? 1,
    precondition_json: null,
    taint: src?.taint === "clean" ? "clean" : "untrusted",
    status: "queued",
    audit_meta_json: null,
  });
}

export function resolveDedupSignalInTxn(
  db: StoreSession,
  input: {
    readonly scopeKey: string;
    readonly resolvedTarget: string;
    readonly auditPayloadJson: string;
    readonly idempotencyKey: string;
    readonly dedupGlobal?: boolean | undefined;
  },
): AdmissionEmitResult | null {
  const dup = findDedupSignalInTxn(db, {
    scopeKey: input.scopeKey,
    target: input.resolvedTarget,
    idempotencyKey: input.idempotencyKey,
    dedupGlobal: input.dedupGlobal === true,
  });
  if (dup === null) return null;
  if (input.dedupGlobal !== true && canonicalizeJcs(parseJcs(dup.payload_ref)) !== canonicalizeJcs(parseJcs(input.auditPayloadJson)))
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: `dedup key reused with a different payload for ${input.resolvedTarget}; original signal ${dup.id} stands, use a new --dedup-key for changed terms`,
      culprit: "caller",
    });
  return { signal_id: dup.id, corr_id: dup.corr_id, state_modified: false, deduplicated: true };
}

export function insertAdmittedSignalInTxn(
  store: EngineStore,
  db: StoreSession,
  input: {
    readonly signalId: string;
    readonly permitId: string;
    readonly rootId: string;
    readonly scopeKey: string;
    readonly corrId: string;
    readonly resolvedTarget: string;
    readonly auditPayloadJson: string;
    readonly idempotencyKey: string;
    readonly dedupGlobal?: boolean | undefined;
    readonly priority: SignalInsert["priority"];
    readonly schemaVer: number;
    readonly preconditionJson: string | null;
    readonly taint: Taint;
    readonly auditMetaJson: string | null;
  },
  nowMs: number,
): AdmissionEmitResult {
  const dup = resolveDedupSignalInTxn(db, input);
  if (dup !== null) return dup;
  insertSignalInTxn(store, db, {
    id: input.signalId,
    target: input.resolvedTarget,
    target_cell: null,
    partition_key: null,
    payload_ref: input.auditPayloadJson,
    permit_id: input.permitId,
    root_id: input.rootId,
    scope_key: input.scopeKey,
    corr_id: input.corrId,
    causation_id: null,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: input.idempotencyKey,
    priority: input.priority,
    schema_ver: input.schemaVer,
    precondition_json: input.preconditionJson,
    taint: input.taint,
    status: "queued",
    audit_meta_json: input.auditMetaJson,
  });
  for (const sha of extractBlobShas(input.auditPayloadJson)) {
    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, 'signal', ?)", [
      sha,
      input.scopeKey,
      input.signalId,
    ]);
  }
  bumpWriteSeq(db);
  return { signal_id: input.signalId, corr_id: input.corrId, state_modified: true, deduplicated: false };
}

export function insertDeniedJournal(store: EngineStore, row: JournalInsert, revokePermitId: string | null, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    insertJournalInTxn(db, row);
    if (revokePermitId !== null) revokePermitRowInTxn(db, revokePermitId, nowMs);
    bumpWriteSeq(db);
  });
}

const reclaimSchemaOf = (registry: EngineRegistry | null, sig: ReturnType<typeof decodeSignalRow>): SchemaNode | null => {
  const parsed = parseSignalTarget(sig.target);
  if (parsed.kind === "cell") return registry?.cells[parsed.cellId]?.messages[parsed.msgName]?.schema ?? null;
  if (parsed.kind === "topic" && sig.target_cell !== null) return registry?.cells[sig.target_cell]?.subscribes[sig.target]?.schema ?? null;
  return null;
};

const reclaimSignalsInTxn = (
  db: StoreSession,
  nowMs: number,
  leaseReclaimCode: string,
  registry: EngineRegistry | null,
  deadEpoch = false,
): number => {
  let reclaimed = 0;
  const sql = deadEpoch
    ? "SELECT * FROM signals WHERE status = 'leased'"
    : "SELECT * FROM signals WHERE status = 'leased' AND leased_until IS NOT NULL AND leased_until <= ?";
  for (const raw of db.all<SignalSqlRow>(sql, deadEpoch ? [] : [nowMs])) {
    const sig = decodeSignalRow(raw);
    if (db.run("UPDATE signals SET status = 'queued', leased_until = NULL WHERE id = ? AND status = 'leased'", [sig.id]).changes !== 1)
      continue;
    reclaimed += 1;
    const { cellType, partitionKey } = safeTargetCellParts(sig.target, sig.target_cell);
    const schema = reclaimSchemaOf(registry, sig);
    const inputJson = schema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), schema)) : sig.payload_ref;
    insertJournalInTxn(db, {
      turn_id: deriveTurnUuid(sig.permit_id, sig.id, sig.attempts, hmacSha256Hex),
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

const reclaimStuckIoInTxn = (db: StoreSession, nowMs: number, registry: EngineRegistry | null): number => {
  let reclaimed = 0;
  for (const row of db.all<{ id: string; resource_id: string; op: string }>(
    "SELECT id, resource_id, op FROM io_outbox WHERE status = 'in_flight' AND leased_until IS NOT NULL AND leased_until <= ?",
    [nowMs],
  )) {
    const delivery = registry?.resources[row.resource_id]?.operations[row.op]?.delivery;
    reclaimed +=
      delivery === "at_most_once"
        ? db.run("UPDATE io_outbox SET status = 'ambiguous', error_code = 'E_IO_AMBIGUOUS', leased_until = NULL WHERE id = ?", [row.id])
            .changes
        : db.run("UPDATE io_outbox SET status = 'pending', leased_until = NULL WHERE id = ?", [row.id]).changes;
  }
  return reclaimed;
};

export function reclaimDeadEpochLeases(store: EngineStore, prevHeartbeatTs: number, atMs: number): number {
  if (prevHeartbeatTs <= 0 || atMs - prevHeartbeatTs < 3_000) return 0;
  return inImmediateTxn(store, (db) => {
    const registry = cachedEngineRegistry(store, activeRegistryJson(db));
    const reclaimed = reclaimSignalsInTxn(db, atMs, DiagCode.E_LEASE_RECLAIMED, registry, true);
    if (reclaimed > 0) bumpWriteSeq(db);
    return reclaimed;
  });
}

export function reclaimExpiredLeases(store: EngineStore, atMs: number): number {
  return inImmediateTxn(store, (db) => {
    const registry = cachedEngineRegistry(store, activeRegistryJson(db));
    const reclaimed = reclaimSignalsInTxn(db, atMs, DiagCode.E_LEASE_RECLAIMED, registry) + reclaimStuckIoInTxn(db, atMs, registry);
    if (reclaimed > 0) bumpWriteSeq(db);
    return reclaimed;
  });
}

const CELL_SQL = "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1";
const EPOCH_SQL = "SELECT state_epoch FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? LIMIT 1";
const epochOf = (db: StoreSession, cell: string, scope: string, pk: string): number =>
  cell.length === 0 ? 0 : (db.get<{ state_epoch: number }>(EPOCH_SQL, [cell, scope, pk])?.state_epoch ?? 0);
type TargetCellPart = { readonly cellId: string; readonly pk: string };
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
  const resolved = resolveTargetPartition({
    policy: "claim",
    parsed,
    targetCell: tc,
    stored,
    concurrency: cellId === null ? undefined : reg?.cells[cellId]?.concurrency,
    payload: payload === undefined ? undefined : () => parseJcs(payload),
  });
  return resolved.cellId === null || resolved.partitionKey === null ? null : { cellId: resolved.cellId, pk: resolved.partitionKey };
};
export function readAdmissionRowsInTxn(input: {
  readonly db: StoreSession;
  readonly cell: string;
  readonly pk: string;
  readonly scope: string;
  readonly permit: string;
  readonly corrId?: string | undefined;
}): RawAdmissionRows {
  const { db, cell, pk, scope, permit, corrId } = input;
  const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permit]);
  return {
    permit: pRow === null ? null : decodePermitRow(pRow),
    liveEpoch: epochOf(db, cell, scope, pk),
    corrTurnCount: corrId !== undefined ? countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [corrId]) : 0,
    queueFull: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')") >= 10_000,
    registryJson: activeRegistryJson(db),
  };
}
export function readTurnRows(store: EngineStore, signal: SignalRow): RawTurnRows {
  return withEngineDb(store, "ro", (db) => {
    const registryRaw = activeRegistryJson(db);
    const reg = cachedEngineRegistry(store, registryRaw);
    const part = partOf(signal.target, signal.target_cell, reg, signal.payload_ref, signal.partition_key);
    const cRow = part !== null ? db.get<CellSqlRow>(CELL_SQL, [part.cellId, signal.scope_key, part.pk]) : null;
    const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [signal.permit_id]);
    const rootRow =
      signal.root_id !== signal.permit_id ? db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [signal.root_id]) : null;
    const corrTurnCount = db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [signal.corr_id])?.cnt ?? 0;
    return {
      cell: cRow === null ? null : decodeCellRow(cRow),
      liveEpoch: part !== null ? epochOf(db, part.cellId, signal.scope_key, part.pk) : 0,
      permit: pRow === null ? null : decodePermitRow(pRow),
      rootPermit: rootRow === null ? null : decodePermitRow(rootRow),
      corrTurnCount,
      registryJson: registryRaw,
    };
  });
}
type KeyRow = Pick<SignalSqlRow, "id" | "scope_key" | "target" | "target_cell" | "payload_ref" | "partition_key">;
type PlannedClaim = { readonly sig: SignalRow; readonly key: string; readonly part: TargetCellPart | null };
type PoisonSignal = { readonly id: string; readonly auditMetaJson: string };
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
const isCellStatusBlocked = (db: StoreSession, sig: SignalRow, part: TargetCellPart | null): boolean => {
  if (part === null) return false;
  const row = db.get<{ status: string }>(CELL_SQL, [part.cellId, sig.scope_key, part.pk]);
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
  readonly registry: EngineRegistry | null;
  readonly busyById: ReadonlyMap<string, string>;
  readonly ambiguousById: ReadonlyMap<string, string>;
  readonly candidates: readonly PlannedClaim[];
  readonly poison: readonly PoisonSignal[];
};
const KEY_ROW_SQL = "SELECT id, scope_key, target, target_cell, payload_ref, partition_key FROM signals";
const AMBIG_SQL =
  "SELECT s.id, s.scope_key, s.target, s.target_cell, s.payload_ref, s.partition_key FROM io_outbox i JOIN signals s ON s.id = i.signal_id WHERE i.status = 'ambiguous'";
const keyMapOf = (db: StoreSession, sql: string, reg: EngineRegistry | null): Map<string, string> =>
  new Map(db.all<KeyRow>(sql).map((r) => [r.id, safeBusyKeyOf(r, reg)]));
const deltaKeysOf = (db: StoreSession, sql: string, known: ReadonlyMap<string, string>, reg: EngineRegistry | null): Set<string> =>
  new Set(db.all<KeyRow>(sql).map((r) => known.get(r.id) ?? safeBusyKeyOf(r, reg)));
function claimPhase1(store: EngineStore, limit: number, nowMs: number): ClaimPhase1 {
  return withEngineDb(store, "ro", (db) => {
    const locked = db.get<{ cutover_locked: number }>("SELECT cutover_locked FROM runtime_meta WHERE id = 1");
    if (locked !== null && locked.cutover_locked !== 0)
      return { locked: true, registry: null, busyById: new Map(), ambiguousById: new Map(), candidates: [], poison: [] };
    const regRow = db.get<{ active_bundle_sha: string | null; registry_json: string | null }>(
      "SELECT m.active_bundle_sha, b.registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
    );
    const registry = cachedEngineRegistry(store, regRow?.registry_json ?? null, regRow?.active_bundle_sha);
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
        const part = partOf(row.target, row.target_cell, registry, row.payload_ref, row.partition_key);
        candidates.push({ sig, key: busyKeyOf(row, registry), part });
      } catch (err) {
        poison.push({ id: row.id, auditMetaJson: poisonAuditJson(row, err instanceof Error ? err : null) });
      }
    }
    return { locked: false, registry, busyById, ambiguousById, candidates, poison };
  });
}
function claimPhase2(store: EngineStore, phase1: ClaimPhase1, leaseUntil: number, limit: number, nowMs: number): readonly SignalRow[] {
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
export function claimNextSignals(store: EngineStore, leaseUntil: number, limit: number, nowMs: number): readonly SignalRow[] {
  const phase1 = claimPhase1(store, limit, nowMs);
  if (phase1.locked || (phase1.candidates.length === 0 && phase1.poison.length === 0)) return [];
  return claimPhase2(store, phase1, leaseUntil, limit, nowMs);
}
export function preDebitPermitBudget(store: EngineStore, permitId: string, rootId: string, units: number, debitLeaf = true): void {
  inImmediateTxn(store, (db) => {
    if (
      debitLeaf &&
      db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, permitId, units]).changes === 0
    ) {
      throw createCapcliError({ code: DiagCode.E_BUDGET_EXHAUSTED, remedy: `permit ${permitId} budget exhausted`, culprit: "caller" });
    }
    if (
      rootId !== permitId &&
      db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, rootId, units]).changes === 0
    ) {
      throw createCapcliError({ code: DiagCode.E_BUDGET_EXHAUSTED, remedy: `root permit ${rootId} budget exhausted`, culprit: "caller" });
    }
    bumpWriteSeq(db);
  });
}

export function readAdmissionRowsStore(store: EngineStore, cell: string, pk: string, scope: string, permit: string): RawAdmissionRows {
  return withEngineDb(store, "ro", (db) => readAdmissionRowsInTxn({ db, cell, pk, scope, permit }));
}
