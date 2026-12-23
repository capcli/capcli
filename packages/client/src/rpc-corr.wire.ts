import { CapcliDomainError, DiagCode, createCapcliError } from "@capcli/protocol";
import { newTraceId } from "@capcli/runtime";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { classifyErrorInstance } from "./error-classify.core.js";
import { mapTransportFailure } from "./error-frame.core.js";
import { isDryRunInput } from "./output-delivery.wire.js";
import { extractErrorInfo } from "./runtime.adapter.js";

export const READ_ONLY_COMMANDS: readonly string[] = ["status", "query", "inspect", "help"];

const corrOfInput = (input: TransportInvocationInput): string | undefined => {
  const fromArgs = input.args["corr"];
  if (typeof fromArgs === "string" && fromArgs.length > 0) return fromArgs;
  const fromHeader = input.headers?.["x-capcli-corr"];
  return typeof fromHeader === "string" && fromHeader.length > 0 ? fromHeader : undefined;
};

export function withClientCorrId(input: TransportInvocationInput): TransportInvocationInput {
  if (input.command !== "emit" || isDryRunInput(input)) return input;
  if (corrOfInput(input) !== undefined) return input;
  if (input.args["replay_dlq"] !== undefined) return input;
  const corr = `corr_${newTraceId().replaceAll("-", "")}`;
  return { ...input, args: { ...input.args, corr } };
}

export function reconcileTransportFailure(error: Error | null, input: TransportInvocationInput): Error | null {
  if (!(error instanceof CapcliDomainError) || error.diagnostic.code !== DiagCode.E_IO_AMBIGUOUS) return error;
  if (READ_ONLY_COMMANDS.includes(input.command)) {
    return createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `rpc connection lost during read-only ${input.command}; safe to retry`,
      culprit: "engine",
      retryable: true,
    });
  }
  const corr = corrOfInput(input);
  const dedup = typeof input.args["dedup_key"] === "string" && input.args["dedup_key"].length > 0 ? input.args["dedup_key"] : undefined;
  const check =
    corr !== undefined
      ? `reconcile corr_id ${corr} with capcli inspect ${corr} before any retry${dedup !== undefined ? `; retry only with the same --dedup-key ${dedup}` : ""}`
      : "reconcile daemon state with capcli status and capcli inspect ambiguous before any retry";
  const next = corr !== undefined ? `capcli inspect ${corr}` : "capcli inspect ambiguous";
  const remedy = `unknown outcome: ${input.command} may have committed before the daemon connection was lost; do not retry blindly; ${check}`;
  return createCapcliError({ code: DiagCode.E_IO_AMBIGUOUS, remedy, culprit: "engine", nextCommand: next });
}

export function mapSurfaceFailure(error: Error | null, traceId: string): TransportInvocationResult {
  if (error === null) return mapTransportFailure({ kind: "other", message: "unknown error" }, traceId);
  const info = extractErrorInfo(error);
  return mapTransportFailure(classifyErrorInstance(info.err, info.message, info.isViewSig, info.dyffrError), traceId);
}
