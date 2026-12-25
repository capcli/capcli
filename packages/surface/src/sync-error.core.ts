import {
  CapcliDomainError,
  type CaughtFailure,
  DiagCode,
  type DiagnosticCode,
  classifyErrorInstance,
  createCapcliError,
} from "@capcli/protocol";
import { DyffrDomainError, ViewSigError } from "@dyffr/contracts";

/**
 * Sync-edge error ownership: @dyffr error shapes are mapped into capcli
 * diagnostics here and nowhere else. Protocol carries no dyffr surface.
 */
export interface DyffrErrorShape {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: {
    readonly retryAfterMs?: number | undefined;
    readonly hint?: string | undefined;
    readonly expected?: string | undefined;
    readonly actual?: string | undefined;
    readonly opId?: string | undefined;
  };
}

export function mapViewSigCode(code: string): DiagnosticCode {
  switch (code) {
    case "CAS_CONFLICT":
      return DiagCode.E_STALE_FENCE;
    case "HIDDEN_TARGET":
      return DiagCode.E_HIDDEN_TARGET;
    case "FIELD_MASKED":
      return DiagCode.E_FIELD_MASKED;
    case "SCOPE_MISMATCH":
      return DiagCode.E_SCOPE_DENIED;
    default:
      return DiagCode.E_CONTRACT_VIOLATION;
  }
}

function mapSyncErrorCode(code: string, isViewSig: boolean): DiagnosticCode {
  if (isViewSig) return mapViewSigCode(code);
  switch (code) {
    case "INVALID_FLAG":
    case "UNKNOWN_FLAG":
    case "UNKNOWN_COMMAND":
    case "CAPABILITY_DISABLED":
      return DiagCode.E_CONTRACT_VIOLATION;
    case "IO_ERROR":
      return DiagCode.E_IO_UPSTREAM;
    default:
      return DiagCode.E_CONTRACT_VIOLATION;
  }
}

const isUnknownRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function dyffrDetailsOf(d: Readonly<Record<string, unknown>>): DyffrErrorShape["details"] {
  return {
    ...(typeof d["retryAfterMs"] === "number" ? { retryAfterMs: d["retryAfterMs"] } : {}),
    ...(typeof d["hint"] === "string" ? { hint: d["hint"] } : {}),
    ...(typeof d["expected"] === "string" ? { expected: d["expected"] } : {}),
    ...(typeof d["actual"] === "string" ? { actual: d["actual"] } : {}),
    ...(typeof d["opId"] === "string" ? { opId: d["opId"] } : {}),
  };
}

/** Structural dyffr error detection for errors crossing package copies. */
export function dyffrErrorShapeOf(error: unknown): DyffrErrorShape | null {
  if (error instanceof DyffrDomainError) {
    return { code: error.code, retryable: error.retryable, details: error.details };
  }
  if (!isUnknownRecord(error)) return null;
  const code = error["code"];
  const retryable = error["retryable"];
  const details = error["details"];
  if (typeof code !== "string" || typeof retryable !== "boolean" || !isUnknownRecord(details)) return null;
  return { code, retryable, details: dyffrDetailsOf(details) };
}

export function isViewSigError(error: unknown): boolean {
  return error instanceof ViewSigError || (error instanceof Error && error.name === "ViewSigError");
}

/**
 * Convert a caught error into a capcli failure, mapping dyffr/ViewSig
 * errors into capcli diagnostics at this edge. Non-dyffr errors defer to
 * protocol classifyErrorInstance (2-arg).
 */
export function classifySyncError(error: unknown, fallbackMessage: string): CaughtFailure {
  if (error instanceof CapcliDomainError) return classifyErrorInstance(error, fallbackMessage);
  const shape = dyffrErrorShapeOf(error);
  if (shape !== null) {
    const message = error instanceof Error && error.message.length > 0 ? error.message : fallbackMessage;
    const mapped = createCapcliError({
      code: mapSyncErrorCode(shape.code, isViewSigError(error)),
      remedy: shape.details.hint ?? message,
      culprit: "caller",
      retryable: shape.retryable,
      ...(shape.details.opId !== undefined ? { opId: shape.details.opId } : {}),
    });
    return classifyErrorInstance(mapped, fallbackMessage);
  }
  return classifyErrorInstance(error instanceof Error ? error : null, fallbackMessage);
}
