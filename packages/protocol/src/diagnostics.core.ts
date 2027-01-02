import type { Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, DiagnosticInput, DiagnosticOptions, ExitCode } from "./wire.types.js";

export const frozen = <const T extends Record<string, unknown>>(value: T): Readonly<T> => Object.freeze(value);

export class CapcliDomainError extends Error {
  public override readonly name: string;
  public readonly diagnostic: Diagnostic;
  public readonly exit_code: ExitCode;

  public constructor(name: string, exit_code: ExitCode, diagnostic: Diagnostic, message?: string) {
    super(message ?? diagnostic.remedy);
    this.name = name;
    this.exit_code = exit_code;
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

export const EXIT_CODES = { OK: 0, ERROR: 1, CONFLICT: 4, GATE_OR_LEAK: 5, PARKED: 6 } as const;
Object.freeze(EXIT_CODES);

export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>> = Object.freeze({
  E_PERMIT_INVALID: ["policy", 1],
  E_PERMIT_REVOKED: ["policy", 1],
  E_BUDGET_EXHAUSTED: ["policy", 1],
  E_SCOPE_DENIED: ["policy", 1],
  E_PERMISSION_DENIED: ["policy", 1],
  E_TAINT_REJECTED: ["policy", 1],
  E_CONTRACT_VIOLATION: ["policy", 1],
  E_THRASH_COOLDOWN: ["policy", 1],
  E_HIDDEN_TARGET: ["policy", 4],
  E_FIELD_MASKED: ["policy", 4],
  E_STALE_FENCE: ["policy", 4],
  E_VERIFY_COMPILE: ["verify", 1],
  E_VERIFY_AST: ["verify", 1],
  E_VERIFY_DETERMINISM: ["verify", 1],
  E_VERIFY_VIEW: ["verify", 1],
  E_VERIFY_SCENARIO: ["verify", 1],
  E_VERIFY_RESOURCE: ["verify", 1],
  E_VERIFY_SCOPE: ["verify", 1],
  E_TXN_TIMEOUT: ["store", 1],
  E_DISK_MARGIN: ["store", 1],
  E_PREFETCH_OVERFLOW: ["store", 1],
  E_QUEUE_FULL: ["store", 1],
  E_SCHEMA_DRIFT: ["store", 1],
  E_MIRROR_FENCED: ["store", 1],
  E_MIRROR_IO: ["store", 1],
  E_CURSOR_EXPIRED: ["store", 4],
  E_IDENTITY_MISMATCH: ["store", 1],
  E_WORKER_CRASH: ["worker", 1],
  E_WORKER_TIMEOUT: ["worker", 5],
  E_SANDBOX_UNAVAILABLE: ["worker", 1],
  E_EGRESS_OVERFLOW: ["worker", 1],
  E_SECRET_LEAK: ["worker", 5],
  E_LEASE_RECLAIMED: ["worker", 1],
  E_IO_UPSTREAM: ["io", 5],
  E_IO_SSRF: ["io", 1],
  E_IO_RATE_LIMIT: ["io", 1],
  E_IO_AMBIGUOUS: ["io", 6],
  E_MISSING_SECRET: ["io", 6],
  E_BANNED_FLAG: ["surface", 1],
  E_NEEDS_INPUT: ["surface", 6],
  E_CAS_DRIFT: ["apply", 4],
  E_ENV_MISMATCH: ["apply", 1],
  E_APPROVAL_REQUIRED: ["apply", 6],
  E_WAIT_PARKED: ["apply", 6],
} satisfies Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>);
for (const meta of Object.values(DIAGNOSTIC_META)) Object.freeze(meta);

function diagnosticCodes(): readonly DiagnosticCode[];
function diagnosticCodes(): readonly string[] {
  return Object.freeze(Object.keys(DIAGNOSTIC_META));
}

export const DIAGNOSTIC_CODES: readonly DiagnosticCode[] = diagnosticCodes();

function diagnosticRecord<T>(build: (code: DiagnosticCode, index: number) => T): Readonly<Record<DiagnosticCode, T>>;
function diagnosticRecord(build: (code: DiagnosticCode, index: number) => unknown): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  DIAGNOSTIC_CODES.forEach((code, index) => {
    out[code] = build(code, index);
  });
  return Object.freeze(out);
}

function diagnosticIdentity(): { readonly [K in DiagnosticCode]: K };
function diagnosticIdentity(): Readonly<Record<string, string>> {
  return diagnosticRecord((code) => code);
}

export const DiagCode: { readonly [K in DiagnosticCode]: K } = diagnosticIdentity();

const DIAGNOSTIC_OPTIONAL_KEYS: readonly (keyof DiagnosticOptions)[] = [
  "measured",
  "ceiling",
  "next_command",
  "op_id",
  "retryable",
  "retry_after_ms",
  "trace_id",
  "expected",
  "actual",
];

const diagnosticOptionalFields = (input: DiagnosticInput): Partial<Diagnostic> => {
  const fields: Record<string, unknown> = {};
  if (input.span !== undefined) fields["span"] = Object.freeze({ ...input.span });
  for (const key of DIAGNOSTIC_OPTIONAL_KEYS) if (input[key] !== undefined) fields[key] = input[key];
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
  const [, exit_code] = DIAGNOSTIC_META[input.code];
  return new CapcliDomainError("CapcliDomainError", exit_code, createDiagnostic(input));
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
    ...(usage !== undefined ? { next_command: usage } : {}),
  });
}

export function contractFail(message: string): never {
  throw contractError(message);
}

export function failCore(code: DiagnosticCode, remedy: string, culprit: Culprit, extra?: DiagnosticOptions): never {
  throw createCapcliError({ code, remedy, culprit, ...extra });
}

export function decodeFail(code: DiagnosticCode, culprit: Culprit, prefix = ""): (remedy: string) => never {
  return (remedy: string): never => {
    throw createCapcliError({ code, remedy: `${prefix}${remedy}`, culprit });
  };
}

export const isCursorExpiredCore = (err: unknown): boolean =>
  (err instanceof CapcliDomainError && err.diagnostic.code === "E_CURSOR_EXPIRED") || extractErrCode(err) === "E_CURSOR_EXPIRED";

function undefinedOnError<T>(fn: () => T, swallow: (err: unknown) => boolean): T | undefined {
  try {
    return fn();
  } catch (err) {
    if (swallow(err)) return undefined;
    throw err;
  }
}

export const enoentOrUndefinedCore = <T>(fn: () => T): T | undefined =>
  undefinedOnError(fn, (err) => err instanceof Error && extractErrCode(err) === "ENOENT");

export const ignoreEnoentCore = <T>(fn: () => T): T | undefined => undefinedOnError(fn, isEnoent);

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

export function needsInputError(remedy: string, next_command?: string): CapcliDomainError {
  return createCapcliError({
    code: DiagCode.E_NEEDS_INPUT,
    remedy,
    culprit: "caller",
    ...(next_command !== undefined ? { next_command } : {}),
  });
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
