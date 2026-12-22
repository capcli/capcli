import { CapcliDomainError, DIAGNOSTIC_CODES, DIAGNOSTIC_META } from "./diagnostics.types.js";
import type { Culprit, Diagnostic, DiagnosticCode, ExitCode, SourceSpan } from "./wire.types.js";

export function createDiagnosticCore(
  code: DiagnosticCode,
  remedy: string,
  culprit: Culprit = "caller",
  measured?: number,
  ceiling?: number,
  nextCommand?: string,
  span?: SourceSpan,
  opId?: string,
  retryable?: boolean,
): Diagnostic {
  return Object.freeze({
    code,
    domain: DIAGNOSTIC_META[code][0],
    culprit,
    remedy,
    ...(span !== undefined ? { span: Object.freeze({ ...span }) } : {}),
    ...(measured !== undefined ? { measured } : {}),
    ...(ceiling !== undefined ? { ceiling } : {}),
    ...(nextCommand !== undefined ? { next_command: nextCommand } : {}),
    ...(opId !== undefined ? { op_id: opId } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
  });
}

export function createCapcliErrorCore(
  code: DiagnosticCode,
  remedy: string,
  culprit: Culprit = "caller",
  measured?: number,
  ceiling?: number,
  nextCommand?: string,
  span?: SourceSpan,
  opId?: string,
  retryable?: boolean,
): CapcliDomainError {
  const [, exitCode] = DIAGNOSTIC_META[code];
  return new CapcliDomainError(
    "CapcliDomainError",
    exitCode,
    createDiagnosticCore(code, remedy, culprit, measured, ceiling, nextCommand, span, opId, retryable),
  );
}

export const getDiagnosticExitCodeCore = (code: DiagnosticCode): ExitCode => DIAGNOSTIC_META[code][1];

export const findDiagnosticCodeCore = (raw: string): DiagnosticCode | undefined => DIAGNOSTIC_CODES.find((code) => code === raw);

export const isDiagnosticCodeCore = (raw: string): raw is DiagnosticCode => DIAGNOSTIC_CODES.some((code) => code === raw);

export const createNoActiveBundleErrorCore = (context: string): CapcliDomainError =>
  createCapcliErrorCore("E_NEEDS_INPUT", `no active bundle for ${context}; run capcli verify && capcli apply`, "caller");
