import { DIAGNOSTIC_CODES, DIAGNOSTIC_META, createCapcliError } from "./diagnostics.core.js";
import type { CapcliDomainError } from "./diagnostics.core.js";
import { DiagCode } from "./diagnostics.core.js";
import type { DiagnosticCode, ExitCode } from "./wire.types.js";

export const getDiagnosticExitCode = (code: DiagnosticCode): ExitCode => DIAGNOSTIC_META[code][1];

export const findDiagnosticCode = (raw: string): DiagnosticCode | undefined => DIAGNOSTIC_CODES.find((code) => code === raw);

export const isDiagnosticCode = (raw: string): raw is DiagnosticCode => DIAGNOSTIC_CODES.some((code) => code === raw);

export const createNoActiveBundleError = (context: string): CapcliDomainError =>
  createCapcliError({
    code: "E_NEEDS_INPUT",
    remedy: `no active bundle for ${context}; run capcli verify && capcli apply`,
    culprit: "caller",
  });

const VIEWSIG_DIAG_MAP: Readonly<Record<string, DiagnosticCode>> = {
  CAS_CONFLICT: DiagCode.E_STALE_FENCE,
  HIDDEN_TARGET: DiagCode.E_HIDDEN_TARGET,
  FIELD_MASKED: DiagCode.E_FIELD_MASKED,
  SCOPE_MISMATCH: DiagCode.E_SCOPE_DENIED,
};

export const mapViewSigCode = (code: string): DiagnosticCode => VIEWSIG_DIAG_MAP[code] ?? DiagCode.E_CONTRACT_VIOLATION;
