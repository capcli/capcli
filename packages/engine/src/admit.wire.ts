import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  CapcliDomainError,
  DiagCode,
  FROZEN_LIMITS,
  type RuntimeEnv,
  SecretLeakError,
  canonicalizeJcs,
  deriveTurnUuid,
  failCore,
  leakConfidenceOfErrorCore,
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
import { attachSignalBlobRefsInTxn } from "./blob.wire.js";
import { readLiveEpochInTxn } from "./cell.wire.js";
import type { AdmissionRows, AdmittedSignalInput, DedupSignalInput, EngineExecDeps, EngineStore } from "./engine.types.js";
import { insertJournalInTxn } from "./journal.wire.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "./mirror.wire.js";
import { revokePermitAndCancelQueuedInTxn } from "./permit.wire.js";
import { redactSecrets } from "./registry.core.js";
import { findDedupSignalInTxn, insertSignalInTxn } from "./signal-queue.wire.js";
import type { JournalInsert, PermitSqlRow } from "./store-rows.types.js";
import { assertDiskMarginCore, decodePermitRow } from "./store-schema.core.js";
import {
  activeRegistryJson,
  bumpMutationSeq,
  cachedRegistry,
  countRows,
  inImmediateTxn,
  inMetaBumpedTxn,
  withStoreDb,
} from "./store.wire.js";
import { assertVaultScanClean, loadExecutionContext, redactVaultText } from "./worker.wire.js";

interface AdmitInTxnInput {
  readonly store: EngineStore;
  readonly db: SqliteSession;
  readonly env: RuntimeEnv;
  readonly input: AdmissionEmitInput;
  readonly rawPayloadJson: string;
  readonly cell_type: string;
  readonly partition_key: string;
  readonly pre_vault_set: ReadonlySet<string>;
  readonly now: number;
  readonly caller_module?: string | undefined;
}

function admitInTxn(admit: AdmitInTxnInput): AdmissionEmitResult {
  const { store, db, env, input, rawPayloadJson, cell_type, partition_key, pre_vault_set, now } = admit;
  const rawAdm = readAdmissionRowsInTxn({
    db,
    cell: cell_type,
    pk: partition_key,
    scope: input.scope_key,
    permit: input.permit_id,
    corr_id: input.corr_id,
  });
  const reg = cachedRegistry(store, rawAdm.registry_json);
  const adm = buildAdmissionContextCore(env, input.target, input.payload, reg, rawAdm, admit.caller_module);
  validateAdmissionChecks({ input, adm, reg, pre_vault_set });
  const idempotency_key = input.dedup_key ?? deriveTurnUuid(input.permit_id, input.signal_id, 0, hmacSha256Hex);
  const dup = resolveDedupSignalInTxn(db, {
    scope_key: input.scope_key,
    resolved_target: adm.resolved_target,
    audit_payload_json: rawPayloadJson,
    idempotency_key,
    dedup_global: input.dedup_global ?? false,
  });
  if (dup !== null) return dup;
  assertAdmissionFenceCore(input, adm);
  return insertAdmittedSignalInTxn(
    store,
    db,
    {
      signal_id: input.signal_id,
      permit_id: input.permit_id,
      root_id: adm.root_id,
      scope_key: input.scope_key,
      corr_id: input.corr_id ?? input.signal_id,
      resolved_target: adm.resolved_target,
      audit_payload_json: rawPayloadJson,
      idempotency_key,
      dedup_global: input.dedup_global ?? false,
      priority: input.priority ?? "WORK",
      schema_ver: cell_type.length > 0 ? (reg?.cells[cell_type]?.schema_ver ?? 1) : 1,
      precondition_json: input.precondition !== undefined ? canonicalizeJcs(input.precondition) : null,
      taint: input.taint,
      audit_meta_json: input.audit_meta_json ?? null,
    },
    now,
  );
}

function planAdmission(
  store: EngineStore,
  input: AdmissionEmitInput,
  audit_payload_json: string,
  now: number,
  deps: EngineExecDeps,
  caller_module?: string,
): AdmissionEmitResult {
  assertDiskMarginCore(readFreeDiskPct(store.db_path), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const exec = loadExecutionContext(store, deps);
  const config = exec.config();
  if (config.topology_mode === "sharded" && input.scope_key === "*") {
    failCore(DiagCode.E_SCOPE_DENIED, "wildcard scope_key disabled in sharded mode", "caller");
  }
  const parsed = parseSignalTarget(input.target);
  const cell_type = parsed.kind === "cell" ? parsed.cell_id : "";
  const partition_key = parsed.kind === "cell" ? (parsed.partition_key ?? "") : "";
  const preVaultRefs = parsed.kind === "io" ? (exec.registry()?.resources[parsed.resource_id]?.vault_refs ?? []) : [];
  return inImmediateTxn(store, (db) =>
    admitInTxn({
      store,
      db,
      env: config.env,
      input,
      rawPayloadJson: audit_payload_json,
      cell_type,
      partition_key,
      pre_vault_set: new Set(preVaultRefs),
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

const denialFields = (
  input: AdmissionEmitInput,
  redact: (text: string) => string,
): Pick<DeniedJournalInput, "target" | "scope_key" | "corr_id" | "signal_id" | "input_json" | "audit_meta_json"> => ({
  target: redact(input.target),
  scope_key: redact(input.scope_key),
  corr_id: redact(input.corr_id ?? input.signal_id),
  signal_id: redact(input.signal_id),
  input_json: redact(canonicalizeJcs(redactSecrets(input.payload, input.schema))),
  audit_meta_json: input.audit_meta_json !== undefined ? redact(input.audit_meta_json) : null,
});

const deniedError = (
  store: EngineStore,
  input: AdmissionEmitInput,
  now: number,
  err: CapcliDomainError,
  fields: Pick<DeniedJournalInput, "target" | "scope_key" | "corr_id" | "signal_id" | "input_json" | "audit_meta_json">,
): CapcliDomainError => {
  const denied = buildDeniedJournalCore({
    ...fields,
    permit_id: input.permit_id,
    error_code: err.diagnostic.code,
    now_ms: now,
    hmac: hmacSha256Hex,
  });
  const revoke_permit_id = leakConfidenceOfErrorCore(err) === "high" ? input.permit_id : null;
  insertDeniedJournal(store, denied, revoke_permit_id, now);
  const next_command = err.diagnostic.next_command ?? `inspect ${denied.turn_id}`;
  if (err instanceof SecretLeakError)
    return new SecretLeakError(err.leak_confidence, err.leak_kind, err.diagnostic.culprit, err.diagnostic.remedy, next_command);
  return new CapcliDomainError(err.name, err.exit_code, { ...err.diagnostic, next_command }, err.message);
};

type DenialOutcome = { readonly kind: "denied"; readonly error: CapcliDomainError } | { readonly kind: "fault"; readonly error: unknown };

const denialOutcomeOf = (
  store: EngineStore,
  input: AdmissionEmitInput,
  now: number,
  err: unknown,
  fields: Pick<DeniedJournalInput, "target" | "scope_key" | "corr_id" | "signal_id" | "input_json" | "audit_meta_json">,
): DenialOutcome =>
  err instanceof CapcliDomainError ? { kind: "denied", error: deniedError(store, input, now, err, fields) } : { kind: "fault", error: err };

export async function admitSignal(
  store: EngineStore,
  input: AdmissionEmitInput,
  now: number,
  deps: EngineExecDeps,
  caller_module?: string,
): Promise<AdmissionEmitResult> {
  if (deps.vault_scan === null) {
    const rawPayloadJson = canonicalizeJcs(input.payload);
    try {
      return planAdmission(store, input, rawPayloadJson, now, deps, caller_module);
    } catch (err) {
      throw denialOutcomeOf(
        store,
        input,
        now,
        err,
        denialFields(input, (text) => text),
      ).error;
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
      const [target, scope_key, corr_id, signal_id, input_json, audit_meta_json] = await Promise.all([
        redact(raw.target),
        redact(raw.scope_key),
        redact(raw.corr_id),
        redact(raw.signal_id),
        redact(raw.input_json),
        raw.audit_meta_json !== null ? redact(raw.audit_meta_json) : Promise.resolve(null),
      ]);
      let outcome: DenialOutcome;
      try {
        outcome = denialOutcomeOf(store, input, now, err, { target, scope_key, corr_id, signal_id, input_json, audit_meta_json });
      } catch (journalErr) {
        await shipMirrorForWrite(store, deps.mirror ?? undefined, now, lease);
        throw journalErr;
      }
      await shipMirrorForWrite(store, deps.mirror ?? undefined, now, lease);
      throw outcome.error;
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
    scope_key: input.scope_key,
    target: input.resolved_target,
    idempotency_key: input.idempotency_key,
    dedup_global: input.dedup_global === true,
  });
  if (dup === null) return null;
  if (input.dedup_global !== true && canonicalizeJcs(parseJcs(dup.payload_ref)) !== canonicalizeJcs(parseJcs(input.audit_payload_json)))
    failCore(
      DiagCode.E_CAS_DRIFT,
      `dedup key reused with a different payload for ${input.resolved_target}; original signal ${dup.id} stands, use a new --dedup-key for changed terms`,
      "caller",
    );
  return { signal_id: dup.id, corr_id: dup.corr_id, state_modified: false, deduplicated: true };
}

function insertAdmittedSignalInTxn(store: EngineStore, db: SqliteSession, input: AdmittedSignalInput, nowMs: number): AdmissionEmitResult {
  const dup = resolveDedupSignalInTxn(db, input);
  if (dup !== null) return dup;
  insertSignalInTxn(store, db, {
    id: input.signal_id,
    target: input.resolved_target,
    target_cell: null,
    partition_key: null,
    payload_ref: input.audit_payload_json,
    permit_id: input.permit_id,
    root_id: input.root_id,
    scope_key: input.scope_key,
    corr_id: input.corr_id,
    causation_id: null,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: input.idempotency_key,
    priority: input.priority,
    schema_ver: input.schema_ver,
    precondition_json: input.precondition_json,
    taint: input.taint,
    status: "queued",
    audit_meta_json: input.audit_meta_json,
  });
  attachSignalBlobRefsInTxn(db, extractBlobShas(input.audit_payload_json), input.scope_key, input.signal_id);
  bumpMutationSeq(db, "meta");
  return { signal_id: input.signal_id, corr_id: input.corr_id, state_modified: true, deduplicated: false };
}

export function insertDeniedJournal(store: EngineStore, row: JournalInsert, revoke_permit_id: string | null, nowMs: number): void {
  inMetaBumpedTxn(store, (db) => {
    insertJournalInTxn(db, row);
    revokePermitAndCancelQueuedInTxn(db, revoke_permit_id, nowMs);
  });
}

function readAdmissionRowsInTxn(input: {
  readonly db: SqliteSession;
  readonly cell: string;
  readonly pk: string;
  readonly scope: string;
  readonly permit: string;
  readonly corr_id?: string | undefined;
}): AdmissionRows {
  const { db, cell, pk, scope, permit, corr_id } = input;
  const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permit]);
  return {
    permit: pRow === null ? null : decodePermitRow(pRow),
    live_epoch: readLiveEpochInTxn(db, cell, scope, pk),
    corr_turn_count: corr_id !== undefined ? countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [corr_id]) : 0,
    queue_full: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')") >= 10_000,
    registry_json: activeRegistryJson(db),
  };
}

export function readAdmissionRowsStore(store: EngineStore, cell: string, pk: string, scope: string, permit: string): AdmissionRows {
  return withStoreDb(store, "ro", (db) => readAdmissionRowsInTxn({ db, cell, pk, scope, permit }));
}
