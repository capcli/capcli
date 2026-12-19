import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  CapcliDomainError,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsValue,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { canonicalizeJcs, deriveTurnUuid } from "@capcli/sdk";
import {
  assertAdmissionQueueSpaceCore,
  assertAdmissionTurnCeilingCore,
  buildAdmissionContextCore,
  buildDeniedJournalCore,
  deriveRequiredRightCore,
} from "./dispatch.core";
import { evaluateAdmissionFenceCore } from "./fence.core";
import { nowMsAdapter, readFreeDiskPctAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
import { validateSchemaNodeCore } from "./json-schema.core";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
import { assertNoVaultLeakCore, redactSecretsCore } from "./privacy.core";
import { insertAdmittedSignalAdapter, insertDeniedJournalAdapter, readAdmissionRowsAdapter } from "./sqlite-ops.adapter";
import { assertDiskMarginCore, deriveStateDirFromDbPathCore } from "./store.core";
import { readActiveRegistry, readInstanceConfig } from "./store.wire";

function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, auditPayload: JcsValue): AdmissionEmitResult {
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const config = readInstanceConfig(store);
  if (config.topology_mode === "sharded" && input.scopeKey === "*") {
    throw createCapcliError("E_SCOPE_DENIED", "wildcard scope_key disabled in sharded mode", "caller");
  }
  const parsed = parseSignalTarget(input.target);
  const rawAdm = readAdmissionRowsAdapter(
    store,
    parsed.kind === "cell" ? parsed.cellId : "",
    parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "",
    input.scopeKey,
    input.permitId,
    input.corrId,
  );
  const adm = buildAdmissionContextCore(config.env, input.target, input.payload, readActiveRegistry(store), rawAdm);
  const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
  if (!canSatisfyTaintCore(input.taint, requireClean)) {
    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${adm.resolvedTarget}`, "caller");
  }
  narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) {
    throw createCapcliError("E_PERMISSION_DENIED", `missing right for target ${adm.resolvedTarget}`, "caller");
  }
  const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
  assertAdmissionQueueSpaceCore(adm.queueFull);
  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
  if (adm.vaultRefs.length > 0) {
    const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
    assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs, stateDir)));
  }
  const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
  return insertAdmittedSignalAdapter(store, input, adm.resolvedTarget, auditPayload, idempotencyKey);
}

export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
  const auditPayload = redactSecretsCore(input.payload, input.schema);
  try {
    return admitSignalInner(store, input, auditPayload);
  } catch (err) {
    if (err instanceof CapcliDomainError) {
      const denied = buildDeniedJournalCore(
        input.target,
        input.scopeKey,
        input.permitId,
        input.corrId ?? input.signalId,
        input.signalId,
        err.diagnostic.code,
        canonicalizeJcs(auditPayload),
        input.auditMetaJson ?? null,
        nowMsAdapter(),
      );
      insertDeniedJournalAdapter(store, denied);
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
