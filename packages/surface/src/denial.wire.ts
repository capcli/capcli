import { recordDenialAndCheckThrash } from "@capcli/governance";
import {
  DiagCode,
  type DiagnosticCode,
  type TransportInvocationResult,
  classifyErrorInstance,
  createCapcliError,
  mapTransportFailure,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import type { CapcliTransportDeps } from "./transport.types.js";

export const DENIAL_CODES: readonly DiagnosticCode[] = [DiagCode.E_PERMISSION_DENIED, DiagCode.E_SCOPE_DENIED, DiagCode.E_TAINT_REJECTED];

export function recordDenialForFailure(
  deps: CapcliTransportDeps,
  permitId: string,
  code: DiagnosticCode,
  input: TransportInvocationInput,
  traceId: string,
): TransportInvocationResult | undefined {
  if (!DENIAL_CODES.includes(code) || deps.readonlyStore === true) return undefined;
  const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
  const thrash = recordDenialAndCheckThrash(deps.store, permitId, target, code, nowMs());
  if (!thrash.blocked) return undefined;
  const cooldown = createCapcliError({
    code: DiagCode.E_THRASH_COOLDOWN,
    remedy: `permit ${permitId} paused after repeated denials`,
    culprit: "caller",
  });
  return mapTransportFailure(classifyErrorInstance(cooldown, cooldown.message), traceId);
}
