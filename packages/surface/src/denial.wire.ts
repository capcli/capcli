import { recordDenialAndCheckThrash } from "@capcli/governance";
import { type DiagnosticCode, createCapcliError } from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import type { CapcliTransportDeps } from "./dyffr.types.js";
import { classifyErrorInstanceCore, mapTransportFailureCore } from "./error-map.core.js";
import { extractErrorInfoAdapter, nowMsCliAdapter } from "./runtime.adapter.js";

export const DENIAL_CODES: readonly DiagnosticCode[] = ["E_PERMISSION_DENIED", "E_SCOPE_DENIED", "E_TAINT_REJECTED"];

export function recordDenialForFailure(
  deps: CapcliTransportDeps,
  permitId: string,
  code: DiagnosticCode,
  input: TransportInvocationInput,
  traceId: string,
): TransportInvocationResult | undefined {
  if (!DENIAL_CODES.includes(code)) return undefined;
  const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
  const thrash = recordDenialAndCheckThrash(deps.store, permitId, target, code, nowMsCliAdapter());
  if (!thrash.blocked) return undefined;
  const cooldown = createCapcliError("E_THRASH_COOLDOWN", `permit ${permitId} paused after repeated denials`, "caller");
  const info = extractErrorInfoAdapter(cooldown);
  return mapTransportFailureCore(classifyErrorInstanceCore(info.err, info.message, info.isViewSig), traceId);
}
