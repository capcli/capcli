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

const DIAGNOSTIC_DOMAIN_RANGES: readonly (readonly [number, DiagnosticDomain])[] = [
  [11, "policy"],
  [18, "verify"],
  [26, "store"],
  [31, "worker"],
  [36, "io"],
  [38, "surface"],
  [41, "apply"],
];

const DIAGNOSTIC_EXIT_OVERRIDES: Readonly<Partial<Record<DiagnosticCode, ExitCode>>> = {
  E_SCOPE_DENIED: EXIT_CODES.CONFLICT,
  E_HIDDEN_TARGET: EXIT_CODES.CONFLICT,
  E_FIELD_MASKED: EXIT_CODES.CONFLICT,
  E_STALE_FENCE: EXIT_CODES.CONFLICT,
  E_CAS_DRIFT: EXIT_CODES.CONFLICT,
  E_WORKER_TIMEOUT: EXIT_CODES.GATE_OR_LEAK,
  E_SECRET_LEAK: EXIT_CODES.GATE_OR_LEAK,
  E_IO_AMBIGUOUS: EXIT_CODES.PARKED,
  E_NEEDS_INPUT: EXIT_CODES.PARKED,
  E_APPROVAL_REQUIRED: EXIT_CODES.PARKED,
};

const buildDiagnosticMeta = (): Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> => {
  const out: Partial<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = {};
  DIAGNOSTIC_CODES.forEach((code, i) => {
    const domain = DIAGNOSTIC_DOMAIN_RANGES.find(([end]) => i < end)?.[1] ?? "apply";
    out[code] = meta(domain, DIAGNOSTIC_EXIT_OVERRIDES[code] ?? EXIT_CODES.ERROR);
  });
  const complete = (
    v: Partial<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>>,
  ): v is Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]> => DIAGNOSTIC_CODES.every((code) => v[code] !== undefined);
  if (!complete(out)) throw new Error("incomplete diagnostic meta");
  return Object.freeze(out);
};

export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = buildDiagnosticMeta();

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
