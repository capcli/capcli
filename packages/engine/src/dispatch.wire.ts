import { FROZEN_LIMITS, UnimplementedError, type WaitStatus } from "@capcli/protocol";
import { deriveTurnUuid } from "@capcli/sdk";
import type { AdmissionEmitInput, AdmissionEmitResult, DispatchCycleResult } from "./driver.types";
import { assertDiskMarginCore, assertTxnBudgetCore, validateDeclaredTransitionsCore } from "./errors.core";
import {
  admitSignalCore,
  cancelSignalCore,
  evaluateAdmissionFenceCore,
  evaluatePreTurnFenceCore,
  reclaimExpiredLeasesCore,
  replayDlqSignalCore,
} from "./fence.core";
import { validateSchemaNodeCore } from "./json-schema.core";
import { canSatisfyTaintCore, debitTurnBudgetCore } from "./permit.core";
import { redactSecretsCore } from "./privacy.core";
import type { EngineStoreHandle } from "./store.types";

export function admitSignal(_store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
  validateSchemaNodeCore(input.schema, input.payload);
  canSatisfyTaintCore(input.taint, input.requireClean ?? false);
  evaluateAdmissionFenceCore(input.precondition ?? null, 0, input.target, []);
  redactSecretsCore(input.payload, input.schema);
  return admitSignalCore(input, deriveTurnUuid(input.permitId, input.signalId, 0));
}

export function runDispatchTick(_store: EngineStoreHandle, _bundleDir: string, _nowMs: number): Promise<DispatchCycleResult> {
  assertDiskMarginCore(100, FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  assertTxnBudgetCore(0, FROZEN_LIMITS.TXN_CEILING_MS);
  debitTurnBudgetCore(1, 1);
  evaluatePreTurnFenceCore(null, "", 0);
  validateDeclaredTransitionsCore(null, null, []);
  return Promise.reject(new UnimplementedError("dispatch.runTick"));
}

export function reclaimExpiredLeases(_store: EngineStoreHandle, nowMs: number): number {
  return reclaimExpiredLeasesCore(nowMs);
}

export function waitCorrSettled(_store: EngineStoreHandle, _corrId: string, _timeoutMs: number): Promise<WaitStatus> {
  return Promise.reject(new UnimplementedError("dispatch.waitCorrSettled"));
}

export function replayDlqSignal(_store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult {
  return replayDlqSignalCore(signalId, dryRun);
}

export function cancelSignal(_store: EngineStoreHandle, cancelKey: string, scopeKey: string): number {
  return cancelSignalCore(cancelKey, scopeKey);
}
