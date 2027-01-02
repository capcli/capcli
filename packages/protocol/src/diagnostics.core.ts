import type {
  Culprit,
  Diagnostic,
  DiagnosticCode,
  DiagnosticDomain,
  DiagnosticInput,
  DiagnosticOptions,
  ExitCode,
  SecretLeakConfidence,
} from "./wire.types.js";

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

export interface DiagnosticMeta {
  readonly domain: DiagnosticDomain;
  readonly exit_code: ExitCode;
}

export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, DiagnosticMeta>> = Object.freeze({
  E_PERMIT_INVALID: { domain: "policy", exit_code: 1 },
  E_PERMIT_REVOKED: { domain: "policy", exit_code: 1 },
  E_BUDGET_EXHAUSTED: { domain: "policy", exit_code: 1 },
  E_SCOPE_DENIED: { domain: "policy", exit_code: 1 },
  E_PERMISSION_DENIED: { domain: "policy", exit_code: 1 },
  E_TAINT_REJECTED: { domain: "policy", exit_code: 1 },
  E_CONTRACT_VIOLATION: { domain: "policy", exit_code: 1 },
  E_THRASH_COOLDOWN: { domain: "policy", exit_code: 1 },
  E_HIDDEN_TARGET: { domain: "policy", exit_code: 4 },
  E_FIELD_MASKED: { domain: "policy", exit_code: 4 },
  E_STALE_FENCE: { domain: "policy", exit_code: 4 },
  E_VERIFY_COMPILE: { domain: "verify", exit_code: 1 },
  E_VERIFY_AST: { domain: "verify", exit_code: 1 },
  E_VERIFY_DETERMINISM: { domain: "verify", exit_code: 1 },
  E_VERIFY_VIEW: { domain: "verify", exit_code: 1 },
  E_VERIFY_SCENARIO: { domain: "verify", exit_code: 1 },
  E_VERIFY_RESOURCE: { domain: "verify", exit_code: 1 },
  E_VERIFY_SCOPE: { domain: "verify", exit_code: 1 },
  E_TXN_TIMEOUT: { domain: "store", exit_code: 1 },
  E_DISK_MARGIN: { domain: "store", exit_code: 1 },
  E_PREFETCH_OVERFLOW: { domain: "store", exit_code: 1 },
  E_QUEUE_FULL: { domain: "store", exit_code: 1 },
  E_SCHEMA_DRIFT: { domain: "store", exit_code: 1 },
  E_MIRROR_FENCED: { domain: "store", exit_code: 1 },
  E_MIRROR_IO: { domain: "store", exit_code: 1 },
  E_CURSOR_EXPIRED: { domain: "store", exit_code: 4 },
  E_IDENTITY_MISMATCH: { domain: "store", exit_code: 1 },
  E_WORKER_CRASH: { domain: "worker", exit_code: 1 },
  E_WORKER_TIMEOUT: { domain: "worker", exit_code: 5 },
  E_SANDBOX_UNAVAILABLE: { domain: "worker", exit_code: 1 },
  E_EGRESS_OVERFLOW: { domain: "worker", exit_code: 1 },
  E_SECRET_LEAK: { domain: "worker", exit_code: 5 },
  E_LEASE_RECLAIMED: { domain: "worker", exit_code: 1 },
  E_IO_UPSTREAM: { domain: "io", exit_code: 5 },
  E_IO_SSRF: { domain: "io", exit_code: 1 },
  E_IO_RATE_LIMIT: { domain: "io", exit_code: 1 },
  E_IO_AMBIGUOUS: { domain: "io", exit_code: 6 },
  E_MISSING_SECRET: { domain: "io", exit_code: 6 },
  E_BANNED_FLAG: { domain: "surface", exit_code: 1 },
  E_NEEDS_INPUT: { domain: "surface", exit_code: 6 },
  E_CAS_DRIFT: { domain: "apply", exit_code: 4 },
  E_ENV_MISMATCH: { domain: "apply", exit_code: 1 },
  E_APPROVAL_REQUIRED: { domain: "apply", exit_code: 6 },
  E_WAIT_PARKED: { domain: "apply", exit_code: 6 },
} satisfies Record<DiagnosticCode, DiagnosticMeta>);
for (const meta of Object.values(DIAGNOSTIC_META)) Object.freeze(meta);

function diagnosticCodes(): readonly DiagnosticCode[];
function diagnosticCodes(): readonly string[] {
  return Object.freeze(Object.keys(DIAGNOSTIC_META));
}

export const DIAGNOSTIC_CODES: readonly DiagnosticCode[] = diagnosticCodes();

function diagnosticIdentity(): { readonly [K in DiagnosticCode]: K };
function diagnosticIdentity(): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const code of DIAGNOSTIC_CODES) out[code] = code;
  return Object.freeze(out);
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
    domain: DIAGNOSTIC_META[input.code].domain,
    culprit: input.culprit ?? "caller",
    remedy: input.remedy,
    ...diagnosticOptionalFields(input),
    ...(input.retryable === undefined && input.code === "E_CURSOR_EXPIRED" ? { retryable: false } : {}),
  });
}

export function createCapcliError(input: DiagnosticInput): CapcliDomainError {
  const { exit_code } = DIAGNOSTIC_META[input.code];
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

export class SecretLeakError extends CapcliDomainError {
  public readonly leak_confidence: SecretLeakConfidence;
  public readonly leak_kind: string;

  public constructor(confidence: SecretLeakConfidence, kind: string, culprit: Culprit, remedy: string, next_command?: string) {
    const base = createCapcliError({
      code: DiagCode.E_SECRET_LEAK,
      remedy,
      culprit,
      ...(next_command !== undefined ? { next_command } : {}),
    });
    super(base.name, base.exit_code, base.diagnostic, base.message);
    this.leak_confidence = confidence === "low" ? "low" : "high";
    this.leak_kind = typeof kind === "string" && kind.length > 0 ? kind : "raw";
  }
}

export const leakConfidenceOfErrorCore = (err: unknown): SecretLeakConfidence | null => {
  if (err instanceof SecretLeakError) return err.leak_confidence === "low" ? "low" : "high";
  if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_SECRET_LEAK) return "high";
  return null;
};

export const leakKindOfErrorCore = (err: unknown): string | null =>
  err instanceof SecretLeakError && typeof err.leak_kind === "string" && err.leak_kind.length > 0 ? err.leak_kind : null;

export function vaultScanUnavailableError(): SecretLeakError {
  return new SecretLeakError(
    "high",
    "scan_unavailable",
    "engine",
    "vault secret scan unavailable: active registry declares vault refs but no io-server vault.scan callback is wired; refusing to proceed (fail-closed)",
  );
}

export function vaultLeakDetectedError(
  confidence: SecretLeakConfidence | undefined,
  kind: string | undefined,
  culprit: Culprit = "cell",
): SecretLeakError {
  return new SecretLeakError(confidence ?? "high", kind ?? "raw", culprit, "vault secret detected in payload");
}

export function rethrowDomainOrError(err: unknown, fallback: CapcliDomainError): never {
  throw err instanceof CapcliDomainError ? err : fallback;
}

export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row.push(Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost));
    }
    prev = row;
  }
  return prev[b.length] ?? Number.MAX_SAFE_INTEGER;
}

export function didYouMean(input: string, candidates: readonly string[]): string | undefined {
  const clean = input.replace(/^--/, "").toLowerCase();
  if (clean.length < 3) return undefined;
  let best: string | undefined;
  let bestDist = Number.MAX_SAFE_INTEGER;
  let prefix: string | undefined;
  for (const cand of candidates) {
    const bare = cand.replace(/^--/, "").toLowerCase();
    if (bare === clean) return cand;
    if (bare.startsWith(clean) && (prefix === undefined || cand.length < prefix.length)) prefix = cand;
    if (bare[0] !== clean[0]) continue;
    const dist = editDistance(clean, bare);
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  if (bestDist <= Math.max(2, Math.floor(clean.length / 3))) return best;
  return prefix;
}

export const suggestionSuffix = (input: string, candidates: readonly string[]): string => {
  const hit = didYouMean(input, candidates);
  return hit !== undefined && hit !== input ? `; did you mean ${hit}?` : "";
};
