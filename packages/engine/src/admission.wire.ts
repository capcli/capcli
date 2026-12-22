import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  CapcliDomainError,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  canonicalizeJcs,
  createCapcliError,
  deriveTurnUuidCore,
  parseSignalTarget,
  validateSchemaNode,
} from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter.js";
import {
  assertAdmissionQueueSpaceCore,
  assertAdmissionTurnCeilingCore,
  buildAdmissionContextCore,
  buildDeniedJournalCore,
} from "./dispatch-admission.core.js";
import type { AdmissionContext } from "./driver.types.js";
import type { EngineRegistry } from "./engine-registry.types.js";
import { evaluateAdmissionFenceCore } from "./fence.core.js";
import { readFreeDiskPctAdapter } from "./fs-safe.adapter.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core.js";
import { assertNoVaultLeakCore } from "./privacy-leak.core.js";
import { redactSecrets } from "./privacy.core.js";
import { parseEngineRegistryCore } from "./registry.core.js";
import { nowMsAdapter } from "./runtime.adapter.js";
import { inImmediateTxn } from "./sqlite-pool.adapter.js";
import type { DbSession } from "./sqlite-row.types.js";
import { readAdmissionRowsInTxn } from "./sqlite-signals-claim.wire.js";
import { insertAdmittedSignalInTxn, insertDeniedJournal } from "./sqlite-signals-write.wire.js";
import { assertDiskMarginCore, deriveStateDirFromDbPathCore } from "./store.core.js";
import { readActiveRegistry } from "./store.wire.js";
import { resolveVaultSecrets } from "./vault.wire.js";

function validateAdmissionChecks(
  input: AdmissionEmitInput,
  adm: AdmissionContext,
  reg: EngineRegistry | null,
  rawPayloadJson: string,
  preVaultSet: ReadonlySet<string>,
  preVaultLiterals: readonly string[],
): void {
  const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
  if (!canSatisfyTaintCore(input.taint, requireClean)) {
    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${adm.resolvedTarget}`, "caller");
  }
  narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
  if (!matchPermitRightCore(adm.permitRights, adm.requiredRight)) {
    throw createCapcliError("E_PERMISSION_DENIED", `missing right ${adm.requiredRight} for target ${adm.resolvedTarget}`, "caller");
  }
  const schemaErrors = validateSchemaNode(input.schema, input.payload, (rid, op) => reg?.resources[rid]?.operations[op]?.res);
  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
  assertAdmissionQueueSpaceCore(adm.queueFull);
  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
  if (adm.vaultRefs.length > 0) {
    if (adm.vaultRefs.some((r) => !preVaultSet.has(r))) {
      throw createCapcliError("E_CAS_DRIFT", "active bundle vault refs changed during admission; retry", "engine");
    }
    assertNoVaultLeakCore(rawPayloadJson, preVaultLiterals);
  }
}

function admitInTxn(
  db: DbSession,
  env: ReturnType<typeof readInstanceConfig>["env"],
  input: AdmissionEmitInput,
  rawPayloadJson: string,
  cellType: string,
  partitionKey: string,
  preVaultSet: ReadonlySet<string>,
  preVaultLiterals: readonly string[],
  now: number,
): AdmissionEmitResult {
  const rawAdm = readAdmissionRowsInTxn(db, cellType, partitionKey, input.scopeKey, input.permitId, input.corrId);
  const reg = rawAdm.registryJson !== null ? parseEngineRegistryCore(rawAdm.registryJson) : null;
  const adm = buildAdmissionContextCore(env, input.target, input.payload, reg, rawAdm);
  validateAdmissionChecks(input, adm, reg, rawPayloadJson, preVaultSet, preVaultLiterals);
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
      idempotencyKey: input.dedupKey ?? deriveTurnUuidCore(input.permitId, input.signalId, 0, sha256HexAdapter),
      priority: input.priority ?? "WORK",
      schemaVer: cellType.length > 0 ? (reg?.cells[cellType]?.schemaVer ?? 1) : 1,
      preconditionJson: input.precondition !== undefined ? canonicalizeJcs(input.precondition) : null,
      taint: input.taint,
      auditMetaJson: input.auditMetaJson ?? null,
    },
    now,
  );
}

function admitSignalInner(store: EngineStoreHandle, input: AdmissionEmitInput, auditPayloadJson: string, now: number): AdmissionEmitResult {
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const config = readInstanceConfig(store);
  if (config.topology_mode === "sharded" && input.scopeKey === "*") {
    throw createCapcliError("E_SCOPE_DENIED", "wildcard scope_key disabled in sharded mode", "caller");
  }
  const parsed = parseSignalTarget(input.target);
  const cellType = parsed.kind === "cell" ? parsed.cellId : "";
  const partitionKey = parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "";
  const preVaultRefs = parsed.kind === "io" ? (readActiveRegistry(store)?.resources[parsed.resourceId]?.vaultRefs ?? []) : [];
  const preVaultLiterals =
    preVaultRefs.length > 0
      ? Object.values(resolveVaultSecrets(preVaultRefs, deriveStateDirFromDbPathCore(store.dbPath), now, { backend: config.vault.backend }))
      : [];
  return inImmediateTxn(store, (db) =>
    admitInTxn(db, config.env, input, auditPayloadJson, cellType, partitionKey, new Set(preVaultRefs), preVaultLiterals, now),
  );
}

export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
  const now = input.nowMs ?? nowMsAdapter();
  const rawPayloadJson = canonicalizeJcs(input.payload);
  try {
    return admitSignalInner(store, input, rawPayloadJson, now);
  } catch (err) {
    if (err instanceof CapcliDomainError) {
      const auditPayloadJson = canonicalizeJcs(redactSecrets(input.payload, input.schema));
      const denied = buildDeniedJournalCore(
        input.target,
        input.scopeKey,
        input.permitId,
        input.corrId ?? input.signalId,
        input.signalId,
        err.diagnostic.code,
        auditPayloadJson,
        input.auditMetaJson ?? null,
        now,
        sha256HexAdapter,
      );
      insertDeniedJournal(store, denied);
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
