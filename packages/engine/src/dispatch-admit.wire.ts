import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  CapcliDomainError,
  DiagCode,
  FROZEN_LIMITS,
  type RuntimeEnv,
  canonicalizeJcs,
  createCapcliError,
  deriveTurnUuid,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { type SqliteSession, hmacSha256Hex, readFreeDiskPct } from "@capcli/runtime";
import { attachSignalBlobRefsInTxn } from "./blob.wire.js";
import {
  type DeniedJournalInput,
  assertAdmissionFenceCore,
  buildAdmissionContextCore,
  buildDeniedJournalCore,
  validateAdmissionChecks,
} from "./dispatch-admit.core.js";
import type { AdmittedSignalInput, DedupSignalInput, EngineExecDeps, RawAdmissionRows } from "./driver.types.js";
import { assertVaultScanClean, loadExecutionContext, redactVaultText } from "./execution-context.wire.js";
import { insertJournalInTxn } from "./journal.wire.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "./mirror.wire.js";
import { revokePermitRowInTxn } from "./permit-table.wire.js";
import { decodePermitRow } from "./row-decode.core.js";
import { redactSecrets, secretLeakConfidenceOfReasonCore } from "./schema-redact.core.js";
import { cancelQueuedSignalsForPermitInTxn, findDedupSignalInTxn, insertSignalInTxn, readLiveEpochInTxn } from "./signal-store.wire.js";
import { assertDiskMarginCore } from "./store-policy.core.js";
import { withStoreDb } from "./store-txn.wire.js";
import type { EngineStore, JournalInsert, PermitSqlRow } from "./store.types.js";

import { cachedRegistry } from "./registry.core.js";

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
  readonly callerModule?: string | undefined;
}

function admitInTxn(admit: AdmitInTxnInput): AdmissionEmitResult {
  const { store, db, env, input, rawPayloadJson, cellType, partitionKey, preVaultSet, now } = admit;
  const rawAdm = readAdmissionRowsInTxn(store, {
    db,
    cell: cellType,
    pk: partitionKey,
    scope: input.scope_key,
    permit: input.permit_id,
    corrId: input.corr_id,
  });
  const reg = cachedRegistry(store, rawAdm.registryJson);
  const adm = buildAdmissionContextCore(env, input.target, input.payload, reg, rawAdm, { callerModule: admit.callerModule });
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

export interface AdmitSignalInternalOptions {
  readonly callerModule?: string | undefined;
}

function planAdmission(
  store: EngineStore,
  input: AdmissionEmitInput,
  auditPayloadJson: string,
  now: number,
  deps: EngineExecDeps,
  internal?: AdmitSignalInternalOptions,
): AdmissionEmitResult {
  assertDiskMarginCore(readFreeDiskPct(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const exec = loadExecutionContext(store, deps);
  const config = exec.config();
  if (config.topology_mode === "sharded" && input.scope_key === "*") {
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "wildcard scope_key disabled in sharded mode", culprit: "caller" });
  }
  const parsed = parseSignalTarget(input.target);
  const cellType = parsed.kind === "cell" ? parsed.cellId : "";
  const partitionKey = parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "";
  const preVaultRefs = parsed.kind === "io" ? (exec.registry()?.resources[parsed.resourceId]?.vault_refs ?? []) : [];
  return store.txn.inImmediate((db) =>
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
      callerModule: internal?.callerModule,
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
    err.exitCode,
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
  internal?: AdmitSignalInternalOptions,
): Promise<AdmissionEmitResult> {
  if (deps.vaultScan === null) {
    const rawPayloadJson = canonicalizeJcs(input.payload);
    try {
      return planAdmission(store, input, rawPayloadJson, now, deps, internal);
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
    const admitted = planAdmission(store, input, rawPayloadJson, now, deps, internal);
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
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: `dedup key reused with a different payload for ${input.resolvedTarget}; original signal ${dup.id} stands, use a new --dedup-key for changed terms`,
      culprit: "caller",
    });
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
  store.txn.bumpSeq(db, "meta");
  return { signal_id: input.signalId, corr_id: input.corrId, state_modified: true, deduplicated: false };
}

export function insertDeniedJournal(store: EngineStore, row: JournalInsert, revokePermitId: string | null, nowMs: number): void {
  store.txn.inImmediate((db) => {
    insertJournalInTxn(db, row);
    if (revokePermitId !== null && revokePermitRowInTxn(db, revokePermitId, nowMs)) cancelQueuedSignalsForPermitInTxn(db, revokePermitId);
    store.txn.bumpSeq(db, "meta");
  });
}

function readAdmissionRowsInTxn(
  store: EngineStore,
  input: {
    readonly db: SqliteSession;
    readonly cell: string;
    readonly pk: string;
    readonly scope: string;
    readonly permit: string;
    readonly corrId?: string | undefined;
  },
): RawAdmissionRows {
  const { db, cell, pk, scope, permit, corrId } = input;
  const pRow = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permit]);
  return {
    permit: pRow === null ? null : decodePermitRow(pRow),
    liveEpoch: readLiveEpochInTxn(db, cell, scope, pk),
    corrTurnCount: corrId !== undefined ? store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", [corrId]) : 0,
    queueFull: store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')") >= 10_000,
    registryJson: store.txn.activeRegistryJson(db),
  };
}

export function readAdmissionRowsStore(store: EngineStore, cell: string, pk: string, scope: string, permit: string): RawAdmissionRows {
  return withStoreDb(store, "ro", (db) => readAdmissionRowsInTxn(store, { db, cell, pk, scope, permit }));
}
