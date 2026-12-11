import type { WaitStatus } from "@capcli/protocol";
import { deriveTurnUuid } from "@capcli/sdk";
import type { AdmissionEmitInput, AdmissionEmitResult, DispatchCycleResult } from "./driver.types";
import { assertCorrWaitCore, assertTxnBudgetCore, validateDeclaredTransitionsCore } from "./errors.core";
import { admitSignalCore, evaluateAdmissionFenceCore, evaluatePreTurnFenceCore, runDispatchTickCore } from "./fence.core";
import { validateSchemaNodeCore } from "./json-schema.core";
import { canSatisfyTaintCore, debitTurnBudgetCore } from "./permit.core";
import type { EngineStoreHandle } from "./store.types";

export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
  validateSchemaNodeCore(input.schema, input.payload);
  canSatisfyTaintCore(input.taint, true);
  evaluateAdmissionFenceCore(input.precondition ?? null, 0, input.target, []);
  return admitSignalCore(store.dbPath, input, deriveTurnUuid(input.permitId, input.signalId, 0));
}

export async function runDispatchTick(store: EngineStoreHandle, bundleDir: string, nowMs: number): Promise<DispatchCycleResult> {
  debitTurnBudgetCore(nowMs, 1);
  evaluatePreTurnFenceCore(null, bundleDir);
  validateDeclaredTransitionsCore(null, null, []);
  return runDispatchTickCore(store.dbPath, bundleDir, nowMs);
}

export function reclaimExpiredLeases(store: EngineStoreHandle, nowMs: number): number {
  return assertTxnBudgetCore(nowMs, store.dbPath);
}

export async function waitCorrSettled(store: EngineStoreHandle, corrId: string, timeoutMs: number): Promise<WaitStatus> {
  return assertCorrWaitCore(store.dbPath, corrId, timeoutMs);
}
