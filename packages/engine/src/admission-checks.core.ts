import { type AdmissionEmitInput, DiagCode, createCapcliError, validateSchemaNode } from "@capcli/protocol";
import { assertAdmissionQueueSpaceCore, assertAdmissionTurnCeilingCore } from "./dispatch-admission.core.js";
import type { AdmissionContext, EngineRegistry } from "./driver.types.js";
import { evaluateAdmissionFenceCore } from "./fence.core.js";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKey } from "./permit.core.js";
import { assertNoVaultLeak } from "./privacy-leak.core.js";

export function validateAdmissionChecks(args: {
  readonly input: AdmissionEmitInput;
  readonly adm: AdmissionContext;
  readonly reg: EngineRegistry | null;
  readonly leakScanText: string;
  readonly preVaultSet: ReadonlySet<string>;
  readonly preVaultLiterals: readonly string[];
}): void {
  const { input, adm, reg, leakScanText, preVaultSet, preVaultLiterals } = args;
  const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
  if (!canSatisfyTaintCore(input.taint, requireClean)) {
    throw createCapcliError({
      code: DiagCode.E_TAINT_REJECTED,
      remedy: `untrusted signal rejected by ${adm.resolvedTarget}`,
      culprit: "caller",
    });
  }
  narrowScopeKey(adm.permitScopeKey, input.scopeKey);
  if (!matchPermitRightCore(adm.permitRights, adm.requiredRight)) {
    throw createCapcliError({
      code: DiagCode.E_PERMISSION_DENIED,
      remedy: `missing right ${adm.requiredRight} for target ${adm.resolvedTarget}`,
      culprit: "caller",
    });
  }
  const schemaErrors = validateSchemaNode(input.schema, input.payload, (rid, op) => reg?.resources[rid]?.operations[op]?.res);
  if (schemaErrors.length > 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: schemaErrors[0] ?? "schema mismatch", culprit: "caller" });
  assertAdmissionQueueSpaceCore(adm.queueFull);
  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
  if (adm.vaultRefs.some((r) => !preVaultSet.has(r))) {
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: "active bundle vault refs changed during admission; retry",
      culprit: "engine",
    });
  }
  assertNoVaultLeak(leakScanText, preVaultLiterals);
}
