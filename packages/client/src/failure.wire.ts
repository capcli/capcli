import type { TransportInvocationResult } from "@dyffr/contracts";
import { classifyErrorInstance, mapTransportFailure } from "./error-map.core.js";
import { extractErrorInfo } from "./runtime.adapter.js";

export function mapSurfaceFailure(error: Error | null, traceId: string): TransportInvocationResult {
  if (error === null) return mapTransportFailure({ kind: "other", message: "unknown error" }, traceId);
  const info = extractErrorInfo(error);
  return mapTransportFailure(classifyErrorInstance(info.err, info.message, info.isViewSig, info.dyffrError), traceId);
}
