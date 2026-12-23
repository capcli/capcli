import { DiagCode, type SignalPrecondition, createCapcliError } from "@capcli/protocol";
import type { PreTurnDenial, PreTurnPolicyInput } from "./driver.types.js";

const denial = (code: PreTurnDenial["code"], remedy: string, measured?: number, ceiling?: number): PreTurnDenial => ({
  code,
  error: createCapcliError({ code, remedy, culprit: "caller", measured, ceiling }),
});

export const fenceDenialsCore = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => [
  input.expectedEpoch !== undefined && input.expectedEpoch !== input.liveEpoch
    ? denial(
        DiagCode.E_STALE_FENCE,
        `epoch drifted: expected ${input.expectedEpoch}, live ${input.liveEpoch}`,
        input.liveEpoch,
        input.expectedEpoch,
      )
    : null,
  input.fenceMatch === false ? denial(DiagCode.E_CAS_DRIFT, `view fence ${input.fenceViewId ?? ""} drifted`) : null,
];

export function evaluateAdmissionFenceCore(
  precondition: SignalPrecondition | null,
  liveEpoch: number,
  targetKey: string,
  fenceCols: readonly string[],
): void {
  if (precondition?.expected_epoch !== undefined && precondition.expected_epoch !== liveEpoch) {
    throw createCapcliError({
      code: DiagCode.E_STALE_FENCE,
      remedy: `epoch mismatch on ${targetKey} [${fenceCols.join(",")}]`,
      culprit: "caller",
      measured: liveEpoch,
      ceiling: precondition.expected_epoch,
    });
  }
}
