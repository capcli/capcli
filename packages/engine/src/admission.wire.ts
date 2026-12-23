import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  CapcliDomainError,
  DIAGNOSTIC_CODE_SECRET_LEAK,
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
import { validateAdmissionChecks } from "./admission-checks.core.js";
import { buildAdmissionContextCore, buildDeniedJournalCore } from "./dispatch-admission.core.js";
import type { DbSession } from "./driver.types.js";
import { loadExecutionContext } from "./execution-context.wire.js";
import { redactSecrets, redactVaultLiteralsCore, secretLeakConfidenceOfReasonCore } from "./privacy-leak.core.js";
import { parseEngineRegistryCore } from "./registry.core.js";
import { inImmediateTxn } from "./sqlite-pool.adapter.js";
import { readAdmissionRowsInTxn } from "./sqlite-signals-claim.wire.js";
import { insertAdmittedSignalInTxn, insertDeniedJournal } from "./sqlite-signals-write.wire.js";
import { assertDiskMarginCore } from "./store.core.js";

interface AdmitInTxnInput {
  readonly db: DbSession;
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
  const { db, env, input, rawPayloadJson, cellType, partitionKey, preVaultSet, preVaultLiterals, leakScanText, now } = admit;
  const rawAdm = readAdmissionRowsInTxn({
    db,
    cell: cellType,
    pk: partitionKey,
    scope: input.scopeKey,
    permit: input.permitId,
    corrId: input.corrId,
  });
  const reg = rawAdm.registryJson !== null ? parseEngineRegistryCore(rawAdm.registryJson) : null;
  const adm = buildAdmissionContextCore(env, input.target, input.payload, reg, rawAdm);
  validateAdmissionChecks({ input, adm, reg, leakScanText, preVaultSet, preVaultLiterals });
  return insertAdmittedSignalInTxn(
    db,
    {
      signalId: input.signalId,
      permitId: input.permitId,
      rootId: adm.rootId,
      scopeKey: input.scopeKey,
      corrId: input.corrId ?? input.signalId,
      resolvedTarget: adm.resolvedTarget,
      auditPayloadJson: rawPayloadJson,
      idempotencyKey: input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0, sha256Hex),
      dedupGlobal: input.dedupGlobal ?? false,
      priority: input.priority ?? "WORK",
      schemaVer: cellType.length > 0 ? (reg?.cells[cellType]?.schemaVer ?? 1) : 1,
      preconditionJson: input.precondition !== undefined ? canonicalizeJcs(input.precondition) : null,
      taint: input.taint,
      auditMetaJson: input.auditMetaJson ?? null,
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
  if (config.topology_mode === "sharded" && input.scopeKey === "*") {
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "wildcard scope_key disabled in sharded mode", culprit: "caller" });
  }
  const parsed = parseSignalTarget(input.target);
  const cellType = parsed.kind === "cell" ? parsed.cellId : "";
  const partitionKey = parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "";
  const preVaultRefs = parsed.kind === "io" ? (exec.registry()?.resources[parsed.resourceId]?.vaultRefs ?? []) : [];
  return inImmediateTxn(store, (db) =>
    admitInTxn({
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
        input.scopeKey,
        input.signalId,
        input.corrId ?? "",
        input.dedupKey ?? "",
        input.auditMetaJson ?? "",
        input.precondition !== undefined ? canonicalizeJcs(input.precondition) : "",
      ].join("\n"),
      now,
    }),
  );
}

export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
  const now = input.nowMs ?? nowMs();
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
        scopeKey: redact(input.scopeKey),
        permitId: input.permitId,
        corrId: redact(input.corrId ?? input.signalId),
        signalId: redact(input.signalId),
        errorCode: err.diagnostic.code,
        inputJson: auditPayloadJson,
        auditMetaJson: input.auditMetaJson !== undefined ? redact(input.auditMetaJson) : null,
        nowMs: now,
        sha256: sha256Hex,
      });
      const revokePermitId =
        err.diagnostic.code === DIAGNOSTIC_CODE_SECRET_LEAK && secretLeakConfidenceOfReasonCore(err.diagnostic.remedy) === "high"
          ? input.permitId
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
