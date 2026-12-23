import { recordDenialAndCheckThrash } from "@capcli/governance";
import { DiagCode, type DiagnosticCode, createCapcliError } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import type { CapcliTransportDeps } from "./dyffr.types.js";
import { extractErrorInfo } from "./runtime.adapter.js";
import { classifyErrorInstance, mapTransportFailure } from "./transport-error.core.js";

export const DENIAL_CODES: readonly DiagnosticCode[] = [DiagCode.E_PERMISSION_DENIED, DiagCode.E_SCOPE_DENIED, DiagCode.E_TAINT_REJECTED];

export function recordDenialForFailure(
  deps: CapcliTransportDeps,
  permitId: string,
  code: DiagnosticCode,
  input: TransportInvocationInput,
  traceId: string,
): TransportInvocationResult | undefined {
  if (!DENIAL_CODES.includes(code)) return undefined;
  const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
  const thrash = recordDenialAndCheckThrash(deps.store, permitId, target, code, nowMs());
  if (!thrash.blocked) return undefined;
  const cooldown = createCapcliError({
    code: DiagCode.E_THRASH_COOLDOWN,
    remedy: `permit ${permitId} paused after repeated denials`,
    culprit: "caller",
  });
  const info = extractErrorInfo(cooldown);
  return mapTransportFailure(classifyErrorInstance(info.err, info.message, info.isViewSig), traceId);
}
