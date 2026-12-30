import type { DiagnosticInput } from "./diagnostics.types.js";
import { frozen } from "./object.core.js";
import type { Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode } from "./wire.types.js";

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
  "E_CURSOR_EXPIRED",
  "E_IDENTITY_MISMATCH",
  "E_WORKER_CRASH",
  "E_WORKER_TIMEOUT",
  "E_SANDBOX_UNAVAILABLE",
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
  "E_WAIT_PARKED",
]);

export const DiagCode: { readonly [K in DiagnosticCode]: K } = Object.freeze({
  E_PERMIT_INVALID: "E_PERMIT_INVALID",
  E_PERMIT_REVOKED: "E_PERMIT_REVOKED",
  E_BUDGET_EXHAUSTED: "E_BUDGET_EXHAUSTED",
  E_SCOPE_DENIED: "E_SCOPE_DENIED",
  E_PERMISSION_DENIED: "E_PERMISSION_DENIED",
  E_TAINT_REJECTED: "E_TAINT_REJECTED",
  E_CONTRACT_VIOLATION: "E_CONTRACT_VIOLATION",
  E_THRASH_COOLDOWN: "E_THRASH_COOLDOWN",
  E_HIDDEN_TARGET: "E_HIDDEN_TARGET",
  E_FIELD_MASKED: "E_FIELD_MASKED",
  E_STALE_FENCE: "E_STALE_FENCE",
  E_VERIFY_COMPILE: "E_VERIFY_COMPILE",
  E_VERIFY_AST: "E_VERIFY_AST",
  E_VERIFY_DETERMINISM: "E_VERIFY_DETERMINISM",
  E_VERIFY_VIEW: "E_VERIFY_VIEW",
  E_VERIFY_SCENARIO: "E_VERIFY_SCENARIO",
  E_VERIFY_RESOURCE: "E_VERIFY_RESOURCE",
  E_VERIFY_SCOPE: "E_VERIFY_SCOPE",
  E_TXN_TIMEOUT: "E_TXN_TIMEOUT",
  E_DISK_MARGIN: "E_DISK_MARGIN",
  E_PREFETCH_OVERFLOW: "E_PREFETCH_OVERFLOW",
  E_QUEUE_FULL: "E_QUEUE_FULL",
  E_SCHEMA_DRIFT: "E_SCHEMA_DRIFT",
  E_MIRROR_FENCED: "E_MIRROR_FENCED",
  E_MIRROR_IO: "E_MIRROR_IO",
  E_CURSOR_EXPIRED: "E_CURSOR_EXPIRED",
  E_IDENTITY_MISMATCH: "E_IDENTITY_MISMATCH",
  E_WORKER_CRASH: "E_WORKER_CRASH",
  E_WORKER_TIMEOUT: "E_WORKER_TIMEOUT",
  E_SANDBOX_UNAVAILABLE: "E_SANDBOX_UNAVAILABLE",
  E_EGRESS_OVERFLOW: "E_EGRESS_OVERFLOW",
  E_SECRET_LEAK: "E_SECRET_LEAK",
  E_LEASE_RECLAIMED: "E_LEASE_RECLAIMED",
  E_IO_UPSTREAM: "E_IO_UPSTREAM",
  E_IO_SSRF: "E_IO_SSRF",
  E_IO_RATE_LIMIT: "E_IO_RATE_LIMIT",
  E_IO_AMBIGUOUS: "E_IO_AMBIGUOUS",
  E_MISSING_SECRET: "E_MISSING_SECRET",
  E_BANNED_FLAG: "E_BANNED_FLAG",
  E_NEEDS_INPUT: "E_NEEDS_INPUT",
  E_CAS_DRIFT: "E_CAS_DRIFT",
  E_ENV_MISMATCH: "E_ENV_MISMATCH",
  E_APPROVAL_REQUIRED: "E_APPROVAL_REQUIRED",
  E_WAIT_PARKED: "E_WAIT_PARKED",
});

const DIAGNOSTIC_DOMAIN_RANGES: readonly (readonly [number, DiagnosticDomain])[] = [
  [11, "policy"],
  [18, "verify"],
  [27, "store"],
  [33, "worker"],
  [38, "io"],
  [40, "surface"],
  [44, "apply"],
];

const DIAGNOSTIC_EXIT_OVERRIDES: Readonly<Partial<Record<DiagnosticCode, ExitCode>>> = {
  E_HIDDEN_TARGET: EXIT_CODES.CONFLICT,
  E_FIELD_MASKED: EXIT_CODES.CONFLICT,
  E_STALE_FENCE: EXIT_CODES.CONFLICT,
  E_CAS_DRIFT: EXIT_CODES.CONFLICT,
  E_CURSOR_EXPIRED: EXIT_CODES.CONFLICT,
  E_WORKER_TIMEOUT: EXIT_CODES.GATE_OR_LEAK,
  E_SECRET_LEAK: EXIT_CODES.GATE_OR_LEAK,
  E_IO_AMBIGUOUS: EXIT_CODES.PARKED,
  E_IO_UPSTREAM: EXIT_CODES.GATE_OR_LEAK,
  E_MISSING_SECRET: EXIT_CODES.PARKED,
  E_NEEDS_INPUT: EXIT_CODES.PARKED,
  E_APPROVAL_REQUIRED: EXIT_CODES.PARKED,
  E_WAIT_PARKED: EXIT_CODES.PARKED,
};

const domainForIndex = (index: number): DiagnosticDomain => DIAGNOSTIC_DOMAIN_RANGES.find(([end]) => index < end)?.[1] ?? "apply";

const metaEntry = (code: DiagnosticCode, index: number): readonly [DiagnosticCode, readonly [DiagnosticDomain, ExitCode]] => [
  code,
  Object.freeze([domainForIndex(index), DIAGNOSTIC_EXIT_OVERRIDES[code] ?? EXIT_CODES.ERROR]),
];

const isCompleteMeta = (
  value: Partial<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>>,
): value is Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]> => DIAGNOSTIC_CODES.every((code) => value[code] !== undefined);

const buildDiagnosticMeta = (): Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> => {
  const out: Partial<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = Object.fromEntries(DIAGNOSTIC_CODES.map(metaEntry));
  if (!isCompleteMeta(out)) {
    throw new CapcliDomainError("CapcliDomainError", EXIT_CODES.ERROR, {
      code: "E_CONTRACT_VIOLATION",
      domain: "apply",
      culprit: "engine",
      remedy: "incomplete diagnostic meta",
    });
  }
  return Object.freeze(out);
};

export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = buildDiagnosticMeta();

const diagnosticOptionalFields = (input: DiagnosticInput): Partial<Diagnostic> => {
  const fields: Record<string, unknown> = {};
  const entries: readonly (readonly [string, unknown])[] = [
    ["span", input.span === undefined ? undefined : Object.freeze({ ...input.span })],
    ["measured", input.measured],
    ["ceiling", input.ceiling],
    ["next_command", input.nextCommand],
    ["op_id", input.opId],
    ["retryable", input.retryable],
    ["retry_after_ms", input.retryAfterMs],
    ["trace_id", input.traceId],
    ["expected", input.expected],
    ["actual", input.actual],
  ];
  for (const [key, value] of entries) if (value !== undefined) fields[key] = value;
  return fields;
};

export function createDiagnostic(input: DiagnosticInput): Diagnostic {
  return Object.freeze({
    code: input.code,
    domain: DIAGNOSTIC_META[input.code][0],
    culprit: input.culprit ?? "caller",
    remedy: input.remedy,
    ...diagnosticOptionalFields(input),
    ...(input.retryable === undefined && input.code === "E_CURSOR_EXPIRED" ? { retryable: false } : {}),
  });
}

export function createCapcliError(input: DiagnosticInput): CapcliDomainError {
  const [, exitCode] = DIAGNOSTIC_META[input.code];
  return new CapcliDomainError("CapcliDomainError", exitCode, createDiagnostic(input));
}

export function extractErrCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const value: unknown = Object.getOwnPropertyDescriptor(err, "code")?.value;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function isEnoent(err: unknown): boolean {
  const c = extractErrCode(err);
  return c === "ENOENT" || c === "ENOTDIR";
}
export function contractError(message: string, usage?: string): CapcliDomainError {
  return createCapcliError({
    code: "E_CONTRACT_VIOLATION",
    remedy: message,
    culprit: "caller",
    ...(usage !== undefined ? { nextCommand: usage } : {}),
  });
}

export function contractFail(message: string): never {
  throw contractError(message);
}

export function decodeFail(code: DiagnosticCode, culprit: Culprit, prefix = ""): (remedy: string) => never {
  return (remedy: string): never => {
    throw createCapcliError({ code, remedy: `${prefix}${remedy}`, culprit });
  };
}

export function ignoreEnoentCore<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw err;
  }
}

export function assertByteCapCore(maxBytes: number, label: string): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `${label} byte cap must be a non-negative integer, got ${maxBytes}`,
      culprit: "caller",
    });
}

export function errorMessageOfCore(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function ioUpstreamError(prefix: string, err: unknown): CapcliDomainError {
  const code = extractErrCode(err);
  return createCapcliError({
    code: "E_IO_UPSTREAM",
    remedy: `${prefix}${code !== undefined ? ` (${code})` : ""}: ${errorMessageOfCore(err)}`,
    culprit: "engine",
  });
}

export function bunExecutableNotFoundError(execPath: string): CapcliDomainError {
  return createCapcliError({
    code: "E_IO_UPSTREAM",
    remedy: `bun executable not found (process.execPath=${execPath}); reinstall bun or put bun on PATH`,
    culprit: "engine",
  });
}

export function retryOnWindowsBusyCore<T>(fn: () => T, sleep: (ms: number) => void, isWindows: boolean): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      const code = extractErrCode(err);
      if (!isWindows || attempt >= 10 || (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES")) throw err;
      sleep(25);
    }
  }
}

export function guardCallCore<T>(fn: () => T, mapErr: (err: Error | null) => Error): T {
  try {
    return fn();
  } catch (err) {
    throw mapErr(err instanceof Error ? err : null);
  }
}

export function ioUpstreamRetryableError(remedy: string): CapcliDomainError {
  return createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy, culprit: "engine", retryable: true });
}

export function needsInputError(remedy: string, nextCommand?: string): CapcliDomainError {
  return createCapcliError({
    code: DiagCode.E_NEEDS_INPUT,
    remedy,
    culprit: "caller",
    ...(nextCommand !== undefined ? { nextCommand } : {}),
  });
}

export function sandboxUnavailableError(remedy: string): CapcliDomainError {
  return createCapcliError({ code: DiagCode.E_SANDBOX_UNAVAILABLE, remedy, culprit: "engine" });
}

export function egressOverflowError(remedy: string, measured: number, ceiling: number): CapcliDomainError {
  return createCapcliError({ code: DiagCode.E_EGRESS_OVERFLOW, remedy, culprit: "engine", measured, ceiling });
}

export function txnTimeoutError(remedy: string): CapcliDomainError {
  return createCapcliError({ code: DiagCode.E_TXN_TIMEOUT, remedy, culprit: "engine", retryable: true });
}

export function ioAmbiguousError(remedy: string): CapcliDomainError {
  return createCapcliError({ code: DiagCode.E_IO_AMBIGUOUS, remedy, culprit: "engine" });
}

export const isDomainErrorLike = (err: unknown): boolean => err instanceof Error && err.name === "CapcliDomainError";

export const isTxnTimeoutError = (err: unknown): boolean =>
  err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_TXN_TIMEOUT;

export function sleepSyncCore(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function mirrorChunkMissingError(offset: number): CapcliDomainError {
  return createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: `mirror wal chunk missing at offset ${offset}`, culprit: "engine" });
}

export function vaultScanUnavailableError(): CapcliDomainError {
  return createCapcliError({
    code: DiagCode.E_SECRET_LEAK,
    remedy:
      "vault secret scan unavailable: active registry declares vault refs but no io-server vault.scan callback is wired; refusing to proceed (fail-closed)",
    culprit: "engine",
  });
}

export function vaultLeakDetectedError(confidence: string | undefined, kind: string | undefined): CapcliDomainError {
  return createCapcliError({
    code: DiagCode.E_SECRET_LEAK,
    remedy: `vault secret detected in payload (confidence=${confidence ?? "high"} kind=${kind ?? "raw"})`,
    culprit: "cell",
  });
}

export function rethrowDomainOrError(err: unknown, fallback: CapcliDomainError): never {
  throw err instanceof CapcliDomainError ? err : fallback;
}
