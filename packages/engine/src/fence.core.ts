import { type SignalPrecondition, type ViewFenceSpec, createCapcliError } from "@capcli/protocol";

export function evaluateAdmissionFenceCore(
  precondition: SignalPrecondition | null,
  liveEpoch: number,
  targetKey: string,
  fenceCols: readonly string[],
): void {
  if (precondition?.expected_epoch !== undefined && precondition.expected_epoch !== liveEpoch) {
    throw createCapcliError(
      "E_STALE_FENCE",
      `epoch mismatch on ${targetKey} [${fenceCols.join(",")}]`,
      "caller",
      liveEpoch,
      precondition.expected_epoch,
    );
  }
}

export function evaluatePreTurnFenceCore(
  fence: ViewFenceSpec | null,
  actualSyncSha256: string,
  liveEpoch: number,
  expectedEpoch?: number,
): void {
  if (expectedEpoch !== undefined && expectedEpoch !== liveEpoch) {
    throw createCapcliError(
      "E_STALE_FENCE",
      `epoch drifted: expected ${expectedEpoch}, live ${liveEpoch}`,
      "caller",
      liveEpoch,
      expectedEpoch,
    );
  }
  if (fence !== null && fence.expected_result_sha256 !== actualSyncSha256) {
    throw createCapcliError("E_CAS_DRIFT", `view fence ${fence.view_id} drifted`, "caller");
  }
}
