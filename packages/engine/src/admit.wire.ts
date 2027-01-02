import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  CapcliDomainError,
  DiagCode,
  FROZEN_LIMITS,
  type JcsValue,
  type RegistryJson,
  type RuntimeEnv,
  type SystemLimits,
  canonicalizeJcs,
  deriveTurnUuid,
  failCore,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { type SqliteSession, hmacSha256Hex, readFreeDiskPct } from "@capcli/runtime";
import {
  type DeniedJournalInput,
  assertAdmissionFenceCore,
  buildAdmissionContextCore,
  buildDeniedJournalCore,
  validateAdmissionChecks,
} from "./admit.core.js";
import {
  CELL_ROW_SQL,
  type TargetCellPart,
  attachSignalBlobRefsInTxn,
  cancelQueuedSignalsForPermitInTxn,
  dlqPoisonSignalInTxn,
  findDedupSignalInTxn,
  insertSignalInTxn,
  leaseSignalInTxn,
  readLiveEpochInTxn,
  reclaimSignalsInTxn,
  resolveSignalCellPart,
} from "./cell.wire.js";
import { computeLeaseExpiryCore, computeWorkerBatchSizeCore } from "./dispatch.core.js";
import type {
  AdmissionRows,
  AdmittedSignalInput,
  CellSqlRow,
  DedupSignalInput,
  EngineExecDeps,
  EngineStore,
  JournalInsert,
  PermitSqlRow,
  SignalRow,
  SignalSqlRow,
  TurnRows,
} from "./engine.types.js";
import { insertJournalInTxn } from "./journal.wire.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "./mirror.wire.js";
import { reclaimStuckIoInTxn } from "./outbox.wire.js";
import { debitPermitBudgetInTxn, revokePermitRowInTxn } from "./permit.wire.js";
import { moduleFieldsOfCore, redactSecrets, secretLeakConfidenceOfReasonCore } from "./registry.core.js";
import { assertDiskMarginCore, decodeCellRow, decodePermitRow, decodeSignalRow } from "./store-schema.core.js";
import { cachedRegistry } from "./store.wire.js";
import {
  activeRegistryJson,
  bumpMutationSeq,
  bumpedCount,
  countRows,
  inImmediateTxn,
  readInstanceConfig,
  withStoreDb,
} from "./store.wire.js";
import { assertVaultScanClean, loadExecutionContext, redactVaultText } from "./worker.wire.js";

interface AdmitInTxnInput {
  readonly store: EngineStore;
  readonly db: SqliteSession;
  readonly env: RuntimeEnv;
  readonly input: AdmissionEmitInput;
  readonly rawPayloadJson: string;
  readonly cellType: string;
  readonly partitionKey: string;
  readonly preVaultSet: ReadonlySet<string>;
  readonly now: number;
  readonly caller_module?: string | undefined;
}

function admitInTxn(admit: AdmitInTxnInput): AdmissionEmitResult {
  const { store, db, env, input, rawPayloadJson, cellType, partitionKey, preVaultSet, now } = admit;
  const rawAdm = readAdmissionRowsInTxn({
    db,
    cell: cellType,
    pk: partitionKey,
    scope: input.scope_key,
    permit: input.permit_id,
    corrId: input.corr_id,
  });
  const reg = cachedRegistry(store, rawAdm.registryJson);
  const adm = buildAdmissionContextCore(env, input.target, input.payload, reg, rawAdm, admit.caller_module);
  validateAdmissionChecks({ input, adm, reg, preVaultSet });
  const idempotencyKey = input.dedup_key ?? deriveTurnUuid(input.permit_id, input.signal_id, 0, hmacSha256Hex);
  const dup = resolveDedupSignalInTxn(db, {
    scopeKey: input.scope_key,
    resolvedTarget: adm.resolvedTarget,
    auditPayloadJson: rawPayloadJson,
    idempotencyKey,
    dedupGlobal: input.dedup_global ?? false,
  });
  if (dup !== null) return dup;
  assertAdmissionFenceCore(input, adm);
  return insertAdmittedSignalInTxn(
    store,
    db,
    {
      signalId: input.signal_id,
      permitId: input.permit_id,
      rootId: adm.rootId,
      scopeKey: input.scope_key,
      corrId: input.corr_id ?? input.signal_id,
      resolvedTarget: adm.resolvedTarget,
      auditPayloadJson: rawPayloadJson,
      idempotencyKey,
      dedupGlobal: input.dedup_global ?? false,
      priority: input.priority ?? "WORK",
      schemaVer: cellType.length > 0 ? (reg?.cells[cellType]?.schema_ver ?? 1) : 1,
      preconditionJson: input.precondition !== undefined ? canonicalizeJcs(input.precondition) : null,
      taint: input.taint,
      auditMetaJson: input.audit_meta_json ?? null,
    },
    now,
  );
}

function planAdmission(
  store: EngineStore,
  input: AdmissionEmitInput,
  auditPayloadJson: string,
  now: number,
  deps: EngineExecDeps,
  caller_module?: string,
): AdmissionEmitResult {
  assertDiskMarginCore(readFreeDiskPct(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const exec = loadExecutionContext(store, deps);
  const config = exec.config();
  if (config.topology_mode === "sharded" && input.scope_key === "*") {
    failCore(DiagCode.E_SCOPE_DENIED, "wildcard scope_key disabled in sharded mode", "caller");
  }
  const parsed = parseSignalTarget(input.target);
  const cellType = parsed.kind === "cell" ? parsed.cell_id : "";
  const partitionKey = parsed.kind === "cell" ? (parsed.partition_key ?? "") : "";
  const preVaultRefs = parsed.kind === "io" ? (exec.registry()?.resources[parsed.resource_id]?.vault_refs ?? []) : [];
  return inImmediateTxn(store, (db) =>
    admitInTxn({
      store,
      db,
      env: config.env,
      input,
      rawPayloadJson: auditPayloadJson,
      cellType,
      partitionKey,
      preVaultSet: new Set(preVaultRefs),
      now,
      caller_module,
    }),
  );
}

const leakScanTextOf = (input: AdmissionEmitInput, rawPayloadJson: string): string =>
  [
    rawPayloadJson,
    input.target,
    input.scope_key,
    input.signal_id,
    input.corr_id ?? "",
    input.dedup_key ?? "",
    input.audit_meta_json ?? "",
    input.precondition !== undefined ? canonicalizeJcs(input.precondition) : "",
  ].join("\n");

type RedactedDenialFields = Pick<DeniedJournalInput, "target" | "scopeKey" | "corrId" | "signalId" | "inputJson" | "auditMetaJson">;

const denialFields = (input: AdmissionEmitInput, redact: (text: string) => string): RedactedDenialFields => ({
  target: redact(input.target),
  scopeKey: redact(input.scope_key),
  corrId: redact(input.corr_id ?? input.signal_id),
  signalId: redact(input.signal_id),
  inputJson: redact(canonicalizeJcs(redactSecrets(input.payload, input.schema))),
  auditMetaJson: input.audit_meta_json !== undefined ? redact(input.audit_meta_json) : null,
});

const deniedError = (
  store: EngineStore,
  input: AdmissionEmitInput,
  now: number,
  err: CapcliDomainError,
  fields: RedactedDenialFields,
): CapcliDomainError => {
  const denied = buildDeniedJournalCore({
    ...fields,
    permitId: input.permit_id,
    errorCode: err.diagnostic.code,
    nowMs: now,
    hmac: hmacSha256Hex,
  });
  const revokePermitId =
    err.diagnostic.code === DiagCode.E_SECRET_LEAK && secretLeakConfidenceOfReasonCore(err.diagnostic.remedy) === "high"
      ? input.permit_id
      : null;
  insertDeniedJournal(store, denied, revokePermitId, now);
  return new CapcliDomainError(
    err.name,
    err.exit_code,
    { ...err.diagnostic, next_command: err.diagnostic.next_command ?? `inspect ${denied.turn_id}` },
    err.message,
  );
};

const throwDeniedOrRethrow = (
  store: EngineStore,
  input: AdmissionEmitInput,
  now: number,
  err: unknown,
  fields: RedactedDenialFields,
): never => {
  if (err instanceof CapcliDomainError) throw deniedError(store, input, now, err, fields);
  throw err;
};

export async function admitSignal(
  store: EngineStore,
  input: AdmissionEmitInput,
  now: number,
  deps: EngineExecDeps,
  caller_module?: string,
): Promise<AdmissionEmitResult> {
  if (deps.vaultScan === null) {
    const rawPayloadJson = canonicalizeJcs(input.payload);
    try {
      return planAdmission(store, input, rawPayloadJson, now, deps, caller_module);
    } catch (err) {
      return throwDeniedOrRethrow(
        store,
        input,
        now,
        err,
        denialFields(input, (text) => text),
      );
    }
  }
  const lease = await assertMirrorFreshForWrite(store, deps.mirror ?? undefined, now);
  const rawPayloadJson = canonicalizeJcs(input.payload);
  const exec = loadExecutionContext(store, deps);
  try {
    await assertVaultScanClean(exec, leakScanTextOf(input, rawPayloadJson));
    const admitted = planAdmission(store, input, rawPayloadJson, now, deps, caller_module);
    if (admitted.state_modified) await shipMirrorForWrite(store, deps.mirror ?? undefined, now, lease);
    return admitted;
  } catch (err) {
    if (err instanceof CapcliDomainError) {
      const redact = async (text: string): Promise<string> => {
        try {
          return await redactVaultText(exec, text);
        } catch {
          return "[REDACTED]";
        }
      };
      const raw = denialFields(input, (text) => text);
      const [target, scopeKey, corrId, signalId, inputJson, auditMetaJson] = await Promise.all([
        redact(raw.target),
        redact(raw.scopeKey),
        redact(raw.corrId),
        redact(raw.signalId),
        redact(raw.inputJson),
        raw.auditMetaJson !== null ? redact(raw.auditMetaJson) : Promise.resolve(null),
      ]);
      try {
        throwDeniedOrRethrow(store, input, now, err, { target, scopeKey, corrId, signalId, inputJson, auditMetaJson });
      } catch (denied) {
        await shipMirrorForWrite(store, deps.mirror ?? undefined, now, lease);
        throw denied;
      }
    }
    throw err;
  }
}

const BLOB_REF_RE = /"blob:\/\/([0-9a-f]{64})"/g;
const extractBlobShas = (jsonText: string): readonly string[] => {
  const shas: string[] = [];
  for (const m of jsonText.matchAll(BLOB_REF_RE)) if (m[1] !== undefined) shas.push(m[1]);
  return [...new Set(shas)];
};

function resolveDedupSignalInTxn(db: SqliteSession, input: DedupSignalInput): AdmissionEmitResult | null {
  const dup = findDedupSignalInTxn(db, {
    scopeKey: input.scopeKey,
    target: input.resolvedTarget,
    idempotencyKey: input.idempotencyKey,
    dedupGlobal: input.dedupGlobal === true,
  });
  if (dup === null) return null;
  if (input.dedupGlobal !== true && canonicalizeJcs(parseJcs(dup.payload_ref)) !== canonicalizeJcs(parseJcs(input.auditPayloadJson)))
    failCore(
      DiagCode.E_CAS_DRIFT,
      `dedup key reused with a different payload for ${input.resolvedTarget}; original signal ${dup.id} stands, use a new --dedup-key for changed terms`,
      "caller",
    );
  return { signal_id: dup.id, corr_id: dup.corr_id, state_modified: false, deduplicated: true };
}

function insertAdmittedSignalInTxn(store: EngineStore, db: SqliteSession, input: AdmittedSignalInput, nowMs: number): AdmissionEmitResult {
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
  attachSignalBlobRefsInTxn(db, extractBlobShas(input.auditPayloadJson), input.scopeKey, input.signalId);
  bumpMutationSeq(db, "meta");
  return { signal_id: input.signalId, corr_id: input.corrId, state_modified: true, deduplicated: false };
}

export function insertDeniedJournal(store: EngineStore, row: JournalInsert, revokePermitId: string | null, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    insertJournalInTxn(db, row);
    if (revokePermitId !== null && revokePermitRowInTxn(db, revokePermitId, nowMs)) cancelQueuedSignalsForPermitInTxn(db, revokePermitId);
    bumpMutationSeq(db, "meta");
  });
}

function readAdmissionRowsInTxn(input: {
  readonly db: SqliteSession;
  readonly cell: string;
  readonly pk: string;
  readonly scope: string;
  readonly permit: string;
  readonly corrId?: string | undefined;
}): AdmissionRows {
  const { db, cell, pk, scope, permit, corrId } = input;
  const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permit]);
  return {
    permit: pRow === null ? null : decodePermitRow(pRow),
    liveEpoch: readLiveEpochInTxn(db, cell, scope, pk),
    corrTurnCount: corrId !== undefined ? countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [corrId]) : 0,
    queueFull: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')") >= 10_000,
    registryJson: activeRegistryJson(db),
  };
}

export function readAdmissionRowsStore(store: EngineStore, cell: string, pk: string, scope: string, permit: string): AdmissionRows {
  return withStoreDb(store, "ro", (db) => readAdmissionRowsInTxn({ db, cell, pk, scope, permit }));
}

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
    return callerCellId === undefined ? undefined : moduleFieldsOfCore(reg, "cells", callerCellId).module;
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
    const corrTurnCount = db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [signal.corr_id])?.cnt ?? 0;
    return {
      cell: cRow === null ? null : decodeCellRow(cRow),
      liveEpoch: part !== null ? readLiveEpochInTxn(db, part.cellId, signal.scope_key, part.pk) : 0,
      permit: pRow === null ? null : decodePermitRow(pRow),
      rootPermit: rootRow === null ? null : decodePermitRow(rootRow),
      corrTurnCount,
      registryJson: registryRaw,
      caller_module: callerModuleOf(db, signal, reg),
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
  return inImmediateTxn(store, (db) => {
    const locked = db.get<{ cutover_locked: number }>("SELECT cutover_locked FROM runtime_meta WHERE id = 1");
    if (locked !== null && locked.cutover_locked !== 0) return [];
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
export function preDebitPermitBudget(store: EngineStore, permitId: string, rootId: string, units: number, debitLeaf = true): void {
  inImmediateTxn(store, (db) => {
    if (debitLeaf && !debitPermitBudgetInTxn(db, permitId, units)) {
      failCore(DiagCode.E_BUDGET_EXHAUSTED, `permit ${permitId} budget exhausted`, "caller");
    }
    if (rootId !== permitId && !debitPermitBudgetInTxn(db, rootId, units)) {
      failCore(DiagCode.E_BUDGET_EXHAUSTED, `root permit ${rootId} budget exhausted`, "caller");
    }
    bumpMutationSeq(db, "meta");
  });
}

export function claimDispatchBatch(store: EngineStore, tickNow: number, limits: SystemLimits, maxBatch?: number): readonly SignalRow[] {
  reclaimExpiredLeases(store, tickNow);
  assertDiskMarginCore(readFreeDiskPct(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const batchSize = maxBatch ?? computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
  return claimNextSignals(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize, tickNow);
}
