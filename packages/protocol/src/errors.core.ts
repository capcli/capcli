import { DIAGNOSTIC_CODES, DIAGNOSTIC_META, createCapcliError } from "./diagnostics.types.js";
import type { CapcliDomainError } from "./diagnostics.types.js";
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
