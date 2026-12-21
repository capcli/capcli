import type { Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode, SourceSpan } from "./wire.types.js";

const frozen = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);
const meta = (domain: DiagnosticDomain, exitCode: ExitCode): readonly [DiagnosticDomain, ExitCode] => Object.freeze([domain, exitCode]);

export class CapcliDomainError extends Error {
  public override readonly name: string;
  public readonly diagnostic: Diagnostic;
  public readonly exitCode: ExitCode;

  public constructor(name: string, exitCode: ExitCode, diagnostic: Diagnostic, message?: string) {
    super(message ?? diagnostic.remedy);
    this.name = name;
    this.exitCode = exitCode;
    this.diagnostic = diagnostic;
  }
}

export class UnimplementedError extends Error {
  public override readonly name: string;
  public readonly feature: string;

  public constructor(feature: string) {
    super(`unimplemented: ${feature}`);
    this.name = "UnimplementedError";
    this.feature = feature;
  }
}

export const EXIT_CODES: { readonly OK: 0; readonly ERROR: 1; readonly CONFLICT: 4; readonly GATE_OR_LEAK: 5; readonly PARKED: 6 } = frozen(
  {
    OK: 0,
    ERROR: 1,
    CONFLICT: 4,
    GATE_OR_LEAK: 5,
    PARKED: 6,
  },
);

export const DIAGNOSTIC_CODE_SECRET_LEAK: DiagnosticCode = "E_SECRET_LEAK";

export const DIAGNOSTIC_CODE_VERIFY_AST: DiagnosticCode = "E_VERIFY_AST";
export const DIAGNOSTIC_CODE_PERMIT_INVALID: DiagnosticCode = "E_PERMIT_INVALID";

export const DIAGNOSTIC_CODES: readonly DiagnosticCode[] = Object.freeze([
  "E_PERMIT_INVALID",
  "E_PERMIT_REVOKED",
  "E_BUDGET_EXHAUSTED",
  "E_SCOPE_DENIED",
  "E_PERMISSION_DENIED",
  "E_TAINT_REJECTED",
  "E_CONTRACT_VIOLATION",
  "E_THRASH_COOLDOWN",
  "E_HIDDEN_TARGET",
  "E_FIELD_MASKED",
  "E_STALE_FENCE",
  "E_VERIFY_COMPILE",
  "E_VERIFY_AST",
  "E_VERIFY_DETERMINISM",
  "E_VERIFY_VIEW",
  "E_VERIFY_SCENARIO",
  "E_VERIFY_RESOURCE",
  "E_VERIFY_SCOPE",
  "E_TXN_TIMEOUT",
  "E_DISK_MARGIN",
  "E_PREFETCH_OVERFLOW",
  "E_QUEUE_FULL",
  "E_SCHEMA_DRIFT",
  "E_MIRROR_FENCED",
  "E_MIRROR_IO",
  "E_IDENTITY_MISMATCH",
  "E_WORKER_CRASH",
  "E_WORKER_TIMEOUT",
  "E_EGRESS_OVERFLOW",
  "E_SECRET_LEAK",
  "E_LEASE_RECLAIMED",
  "E_IO_UPSTREAM",
  "E_IO_SSRF",
  "E_IO_RATE_LIMIT",
  "E_IO_AMBIGUOUS",
  "E_MISSING_SECRET",
  "E_BANNED_FLAG",
  "E_NEEDS_INPUT",
  "E_CAS_DRIFT",
  "E_ENV_MISMATCH",
  "E_APPROVAL_REQUIRED",
]);

export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = Object.freeze({
  E_PERMIT_INVALID: meta("policy", EXIT_CODES.ERROR),
  E_PERMIT_REVOKED: meta("policy", EXIT_CODES.ERROR),
  E_BUDGET_EXHAUSTED: meta("policy", EXIT_CODES.ERROR),
  E_SCOPE_DENIED: meta("policy", EXIT_CODES.CONFLICT),
  E_PERMISSION_DENIED: meta("policy", EXIT_CODES.ERROR),
  E_TAINT_REJECTED: meta("policy", EXIT_CODES.ERROR),
  E_CONTRACT_VIOLATION: meta("policy", EXIT_CODES.ERROR),
  E_THRASH_COOLDOWN: meta("policy", EXIT_CODES.ERROR),
  E_HIDDEN_TARGET: meta("policy", EXIT_CODES.CONFLICT),
  E_FIELD_MASKED: meta("policy", EXIT_CODES.CONFLICT),
  E_STALE_FENCE: meta("policy", EXIT_CODES.CONFLICT),
  E_VERIFY_COMPILE: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_AST: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_DETERMINISM: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_VIEW: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_SCENARIO: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_RESOURCE: meta("verify", EXIT_CODES.ERROR),
  E_VERIFY_SCOPE: meta("verify", EXIT_CODES.ERROR),
  E_TXN_TIMEOUT: meta("store", EXIT_CODES.ERROR),
  E_DISK_MARGIN: meta("store", EXIT_CODES.ERROR),
  E_PREFETCH_OVERFLOW: meta("store", EXIT_CODES.ERROR),
  E_QUEUE_FULL: meta("store", EXIT_CODES.ERROR),
  E_SCHEMA_DRIFT: meta("store", EXIT_CODES.ERROR),
  E_MIRROR_FENCED: meta("store", EXIT_CODES.ERROR),
  E_MIRROR_IO: meta("store", EXIT_CODES.ERROR),
  E_IDENTITY_MISMATCH: meta("store", EXIT_CODES.ERROR),
  E_WORKER_CRASH: meta("worker", EXIT_CODES.ERROR),
  E_WORKER_TIMEOUT: meta("worker", EXIT_CODES.GATE_OR_LEAK),
  E_EGRESS_OVERFLOW: meta("worker", EXIT_CODES.ERROR),
  E_SECRET_LEAK: meta("worker", EXIT_CODES.GATE_OR_LEAK),
  E_LEASE_RECLAIMED: meta("worker", EXIT_CODES.ERROR),
  E_IO_UPSTREAM: meta("io", EXIT_CODES.ERROR),
  E_IO_SSRF: meta("io", EXIT_CODES.ERROR),
  E_IO_RATE_LIMIT: meta("io", EXIT_CODES.ERROR),
  E_IO_AMBIGUOUS: meta("io", EXIT_CODES.PARKED),
  E_MISSING_SECRET: meta("io", EXIT_CODES.PARKED),
  E_BANNED_FLAG: meta("surface", EXIT_CODES.ERROR),
  E_NEEDS_INPUT: meta("surface", EXIT_CODES.PARKED),
  E_CAS_DRIFT: meta("apply", EXIT_CODES.CONFLICT),
  E_ENV_MISMATCH: meta("apply", EXIT_CODES.ERROR),
  E_APPROVAL_REQUIRED: meta("apply", EXIT_CODES.PARKED),
});

export function createDiagnostic(
  code: DiagnosticCode,
  remedy: string,
  culprit: Culprit = "caller",
  measured?: number,
  ceiling?: number,
  nextCommand?: string,
  span?: SourceSpan,
  opId?: string,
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
  });
}

export function createCapcliError(
  code: DiagnosticCode,
  remedy: string,
  culprit: Culprit = "caller",
  measured?: number,
  ceiling?: number,
  nextCommand?: string,
  span?: SourceSpan,
  opId?: string,
): CapcliDomainError {
  const [, exitCode] = DIAGNOSTIC_META[code];
  return new CapcliDomainError(
    "CapcliDomainError",
    exitCode,
    createDiagnostic(code, remedy, culprit, measured, ceiling, nextCommand, span, opId),
  );
}

export const getDiagnosticExitCode = (code: DiagnosticCode): ExitCode => DIAGNOSTIC_META[code][1];

const DIAGNOSTIC_CODE_MAP: ReadonlyMap<string, DiagnosticCode> = new Map(DIAGNOSTIC_CODES.map((c) => [c, c]));

export const findDiagnosticCode = (raw: string): DiagnosticCode | undefined => DIAGNOSTIC_CODE_MAP.get(raw);

export const isDiagnosticCode = (raw: string): raw is DiagnosticCode => DIAGNOSTIC_CODE_MAP.has(raw);

export const createNoActiveBundleError = (context: string): CapcliDomainError =>
  createCapcliError("E_NEEDS_INPUT", `no active bundle for ${context}; run capcli verify && capcli apply`, "caller");
