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
  parseSignalTarget,
} from "@capcli/protocol";
import { type SqliteSession, hmacSha256Hex, readFreeDiskPct } from "@capcli/runtime";
import {
  assertAdmissionFenceCore,
  buildAdmissionContextCore,
  buildDeniedJournalCore,
  validateAdmissionChecks,
} from "./dispatch-admit.core.js";
import type { EngineHandleOptions } from "./driver.types.js";
import { assertVaultScanClean, loadExecutionContext, redactVaultText } from "./execution-context.wire.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "./mirror.wire.js";
import { redactSecrets, secretLeakConfidenceOfReasonCore } from "./schema-redact.core.js";
import { insertAdmittedSignalInTxn, insertDeniedJournal, readAdmissionRowsInTxn, resolveDedupSignalInTxn } from "./signal-admit.wire.js";
import { assertMirrorSyncVerifiableSync } from "./store-policy.core.js";
import { assertDiskMarginCore } from "./store-policy.core.js";
import { inImmediateTxn } from "./store-txn.wire.js";
import type { EngineStore } from "./store.types.js";

import { cachedRegistry } from "./store.wire.js";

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
  const adm = buildAdmissionContextCore(env, input.target, input.payload, reg, rawAdm);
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

function admitSignalInner(
  store: EngineStore,
  input: AdmissionEmitInput,
  auditPayloadJson: string,
  now: number,
  options: EngineHandleOptions,
): AdmissionEmitResult {
  assertDiskMarginCore(readFreeDiskPct(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const exec = loadExecutionContext(store, options);
  const config = exec.config();
  if (config.topology_mode === "sharded" && input.scope_key === "*") {
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "wildcard scope_key disabled in sharded mode", culprit: "caller" });
  }
  const parsed = parseSignalTarget(input.target);
  const cellType = parsed.kind === "cell" ? parsed.cellId : "";
  const partitionKey = parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "";
  const preVaultRefs = parsed.kind === "io" ? (exec.registry()?.resources[parsed.resourceId]?.vault_refs ?? []) : [];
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

interface RedactedDenialFields {
  readonly target: string;
  readonly scopeKey: string;
  readonly corrId: string;
  readonly signalId: string;
  readonly inputJson: string;
  readonly auditMetaJson: string | null;
}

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
  options: EngineHandleOptions = {},
): Promise<AdmissionEmitResult> {
  const lease = await assertMirrorFreshForWrite(store, options.mirror, now);
  const rawPayloadJson = canonicalizeJcs(input.payload);
  const exec = loadExecutionContext(store, options);
  try {
    await assertVaultScanClean(exec, leakScanTextOf(input, rawPayloadJson));
    const admitted = admitSignalInner(store, input, rawPayloadJson, now, options);
    if (admitted.state_modified) await shipMirrorForWrite(store, options.mirror, now, lease);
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
        await shipMirrorForWrite(store, options.mirror, now, lease);
        throw denied;
      }
    }
    throw err;
  }
}

export function admitSignalWithoutVaultScanSync(
  store: EngineStore,
  input: AdmissionEmitInput,
  now: number,
  options: EngineHandleOptions = {},
): AdmissionEmitResult {
  assertMirrorSyncVerifiableSync(store);
  const rawPayloadJson = canonicalizeJcs(input.payload);
  try {
    return admitSignalInner(store, input, rawPayloadJson, now, options);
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
