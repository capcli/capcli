import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  CapcliDomainError,
  DiagCode,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type RuntimeEnv,
  canonicalizeJcs,
  createCapcliError,
  deriveTurnUuid,
  parseSignalTarget,
} from "@capcli/protocol";
import { nowMs, readFreeDiskPct, sha256Hex } from "@capcli/runtime";
import type { SqliteSession } from "@capcli/runtime";
import { buildAdmissionContextCore, buildDeniedJournalCore, validateAdmissionChecks } from "./dispatch-admit.core.js";
import { loadExecutionContext } from "./execution-context.wire.js";
import { redactSecrets, redactVaultLiteralsCore, secretLeakConfidenceOfReasonCore } from "./secret-leak.core.js";
import { cachedEngineRegistry, inImmediateTxn } from "./sqlite-pool.adapter.js";
import { readAdmissionRowsInTxn } from "./sqlite-signals-claim.wire.js";
import { insertAdmittedSignalInTxn, insertDeniedJournal } from "./sqlite-signals.wire.js";
import { assertDiskMarginCore } from "./store-policy.core.js";

interface AdmitInTxnInput {
  readonly store: EngineStoreHandle;
  readonly db: SqliteSession;
  readonly env: RuntimeEnv;
  readonly input: AdmissionEmitInput;
  readonly rawPayloadJson: string;
  readonly cellType: string;
  readonly partitionKey: string;
  readonly preVaultSet: ReadonlySet<string>;
  readonly preVaultLiterals: readonly string[];
  readonly leakScanText: string;
  readonly now: number;
}

function admitInTxn(admit: AdmitInTxnInput): AdmissionEmitResult {
  const { store, db, env, input, rawPayloadJson, cellType, partitionKey, preVaultSet, preVaultLiterals, leakScanText, now } = admit;
  const rawAdm = readAdmissionRowsInTxn({
    db,
    cell: cellType,
    pk: partitionKey,
    scope: input.scope_key,
    permit: input.permit_id,
    corrId: input.corr_id,
  });
  const reg = cachedEngineRegistry(store, rawAdm.registryJson);
  const adm = buildAdmissionContextCore(env, input.target, input.payload, reg, rawAdm);
  validateAdmissionChecks({ input, adm, reg, leakScanText, preVaultSet, preVaultLiterals });
  return insertAdmittedSignalInTxn(
    store,
    db,
    {
      signalId: input.signal_id,
      permit_id: input.permit_id,
      rootId: adm.rootId,
      scopeKey: input.scope_key,
      corrId: input.corr_id ?? input.signal_id,
      resolvedTarget: adm.resolvedTarget,
      auditPayloadJson: rawPayloadJson,
      idempotencyKey: input.dedup_key ?? deriveTurnUuid(input.permit_id, input.signal_id, 0, sha256Hex),
      dedupGlobal: input.dedup_global ?? false,
      priority: input.priority ?? "WORK",
      schema_ver: cellType.length > 0 ? (reg?.cells[cellType]?.schema_ver ?? 1) : 1,
      preconditionJson: input.precondition !== undefined ? canonicalizeJcs(input.precondition) : null,
      taint: input.taint,
      auditMetaJson: input.audit_meta_json ?? null,
    },
    now,
  );
}

function admitSignalInner(
  store: EngineStoreHandle,
  input: AdmissionEmitInput,
  auditPayloadJson: string,
  now: number,
  vaultLiterals: readonly string[],
): AdmissionEmitResult {
  assertDiskMarginCore(readFreeDiskPct(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const exec = loadExecutionContext(store);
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
      preVaultLiterals: vaultLiterals,
      leakScanText: [
        auditPayloadJson,
        input.target,
        input.scope_key,
        input.signal_id,
        input.corr_id ?? "",
        input.dedup_key ?? "",
        input.audit_meta_json ?? "",
        input.precondition !== undefined ? canonicalizeJcs(input.precondition) : "",
      ].join("\n"),
      now,
    }),
  );
}

export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
  const now = input.now_ms ?? nowMs();
  const rawPayloadJson = canonicalizeJcs(input.payload);
  let vaultLiterals: readonly string[] = [];
  let literalsError: CapcliDomainError | null = null;
  try {
    vaultLiterals = loadExecutionContext(store).allVaultLiterals();
  } catch (err) {
    if (!(err instanceof CapcliDomainError)) throw err;
    literalsError = err;
  }
  const redact = (text: string): string => (literalsError !== null ? "[REDACTED]" : redactVaultLiteralsCore(text, vaultLiterals).text);
  try {
    if (literalsError !== null) throw literalsError;
    return admitSignalInner(store, input, rawPayloadJson, now, vaultLiterals);
  } catch (err) {
    if (err instanceof CapcliDomainError) {
      const auditPayloadJson = redact(canonicalizeJcs(redactSecrets(input.payload, input.schema)));
      const denied = buildDeniedJournalCore({
        target: redact(input.target),
        scopeKey: redact(input.scope_key),
        permit_id: input.permit_id,
        corrId: redact(input.corr_id ?? input.signal_id),
        signalId: redact(input.signal_id),
        errorCode: err.diagnostic.code,
        inputJson: auditPayloadJson,
        auditMetaJson: input.audit_meta_json !== undefined ? redact(input.audit_meta_json) : null,
        nowMs: now,
        sha256: sha256Hex,
      });
      const revokePermitId =
        err.diagnostic.code === DiagCode.E_SECRET_LEAK && secretLeakConfidenceOfReasonCore(err.diagnostic.remedy) === "high"
          ? input.permit_id
          : null;
      insertDeniedJournal(store, denied, revokePermitId, now);
      throw new CapcliDomainError(
        err.name,
        err.exitCode,
        { ...err.diagnostic, next_command: err.diagnostic.next_command ?? `inspect ${denied.turn_id}` },
        err.message,
      );
    }
    throw err;
  }
}
