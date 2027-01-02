import { CapcliDomainError, DiagCode, type DiagnosticCode } from "@capcli/protocol";
import type { EndpointBinding, HttpTransportResponse, IoExecutionResult, IoOutboxQuotaRecord, IoReply } from "@capcli/protocol";
import type { JcsValue, OutboxGeneration, ReconcileIoInput, ResourceOpSpec, ResourceSpec } from "@capcli/protocol";
import { type SimMode, assertStrictJcs, decodeUtf8, normalizeIoReplyCore, objectEntries } from "@capcli/protocol";
import { objectValues, parseJcs, parseUrl, utf8Bytes, validateSchemaNode } from "@capcli/protocol";
import { type PinnedTransportOptions, encodeBase64, hmacSha256Hex, pinnedHttpRequest } from "@capcli/runtime";
import type { EgressFetchRequest, IoHost, IoOutboxRecordInput, SecretLeakForms } from "./driver.types.js";
import { MAX_REDIRECTS, MAX_REDIRECT_HOPS, REDIRECT_STATUSES, assertIoRateQuotaCore, buildIoRequestHeadersCore } from "./io.core.js";
import { classifyIoResponse, classifyIoTransportFaultCore, nextRedirectStateCore, parseIoReqParamsCore } from "./io.core.js";
import { ioFail as fail, resolveIoTargetUrlCore, resolveOutboxEndpointCore } from "./io.core.js";
import { assertNoVaultLeak, findVaultLeak } from "./vault.core.js";
import { leakFormsListOf } from "./vault.wire.js";

async function authorizeOutboxEgress(host: IoHost, outboxId: string): Promise<void> {
  const authorizeOutbox = host.authorizeOutbox;
  if (authorizeOutbox === undefined)
    throw fail(DiagCode.E_CONTRACT_VIOLATION, "io host must provide authorizeOutbox; refusing unauthenticated settle or egress", "engine", {
      retryable: true,
    });
  const authorization = await authorizeOutbox(outboxId);
  if (authorization.authorized) return;
  if (authorization.error_code === DiagCode.E_PERMIT_REVOKED)
    throw fail(DiagCode.E_PERMIT_REVOKED, "permit revoked; egress and settle refused");
  throw fail(
    authorization.error_code ?? DiagCode.E_CONTRACT_VIOLATION,
    "outbox authorization withheld egress; retry after the permit state clears",
    "engine",
    { retryable: true },
  );
}

function outboxGenerationOf(record: IoOutboxQuotaRecord): OutboxGeneration {
  if (typeof record.row.leased_until !== "number" || !Number.isSafeInteger(record.row.leased_until))
    throw fail(
      DiagCode.E_CONTRACT_VIOLATION,
      `io_outbox ${record.row.id} settle requires a claimed lease generation; leased_until is null`,
      "engine",
    );
  return { attempts: record.row.attempts, leased_until: record.row.leased_until };
}

class IoControlError extends Error {
  readonly causeError: unknown;
  readonly settled: boolean;
  constructor(causeError: unknown, settled: boolean) {
    super(settled && causeError instanceof Error ? causeError.message : "authorize withheld");
    this.causeError = causeError;
    this.settled = settled;
  }
}

const isRevoked = (err: unknown): boolean => err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_PERMIT_REVOKED;

const authorizeGuarded = async (host: IoHost, outboxId: string): Promise<void> => {
  try {
    await authorizeOutboxEgress(host, outboxId);
  } catch (err) {
    if (isRevoked(err)) throw err;
    throw new IoControlError(err, false);
  }
};

const failureResult = (outboxId: string, errorCode: DiagnosticCode, httpStatus?: number): IoExecutionResult => ({
  status: "failed",
  error_code: errorCode,
  ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
  reply_payload: normalizeIoReplyCore(false, undefined, errorCode, httpStatus, outboxId),
});

const retryResult = (
  outboxId: string,
  errorCode: DiagnosticCode,
  nextDeliverAt: number,
  replyStatus?: number,
  httpStatus?: number,
): IoExecutionResult => ({
  status: "retry",
  ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
  error_code: errorCode,
  next_deliver_at: nextDeliverAt,
  reply_payload: normalizeIoReplyCore(false, undefined, errorCode, replyStatus, outboxId),
});

const assertEgressCaps = (req: EgressFetchRequest): number => {
  if (!Number.isSafeInteger(req.maxBytes) || req.maxBytes < 0)
    throw fail(DiagCode.E_CONTRACT_VIOLATION, `egress maxBytes must be a non-negative integer, got ${req.maxBytes}`);
  if (!Number.isFinite(req.timeoutMs) || req.timeoutMs <= 0)
    throw fail(DiagCode.E_CONTRACT_VIOLATION, `egress timeoutMs must be positive, got ${req.timeoutMs}`);
  const maxRedirects = Math.min(Math.max(req.maxRedirects ?? MAX_REDIRECTS, 0), MAX_REDIRECT_HOPS);
  if (!Number.isInteger(maxRedirects))
    throw fail(DiagCode.E_CONTRACT_VIOLATION, `egress maxRedirects must be an integer, got ${req.maxRedirects}`);
  return maxRedirects;
};

export async function fetchWithHardenedRedirects(
  req: EgressFetchRequest,
  opts: PinnedTransportOptions & { readonly authorize?: ((url: string, hop: number) => Promise<void>) | undefined } = {},
): Promise<HttpTransportResponse> {
  const { authorize, ...transport } = opts;
  let currUrl = req.url;
  let currMethod = req.method.toUpperCase();
  let currHeaders: Record<string, string> = { ...req.headers };
  let currBody = req.body;
  const maxRedirects = assertEgressCaps(req);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const parsed = parseUrl(currUrl);
    if (authorize !== undefined) await authorize(currUrl, hop);
    const sendBody = currBody !== undefined && currMethod !== "GET" && currMethod !== "HEAD" ? utf8Bytes(currBody) : undefined;
    const res = await pinnedHttpRequest(
      {
        url: currUrl,
        method: currMethod,
        headers: currHeaders,
        body: sendBody,
        https_only: req.https_only,
        egress_hosts: req.egress_hosts,
        maxBytes: req.maxBytes,
        timeoutMs: req.timeoutMs,
        redirect: "manual",
        ...(req.tls !== undefined ? { tls: req.tls } : {}),
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
      },
      transport,
    );
    if (!REDIRECT_STATUSES.includes(res.status)) return { status: res.status, headers: res.headers, body: decodeUtf8(res.body) };
    const loc = res.headers["location"];
    if (loc === undefined || loc.length === 0) throw fail(DiagCode.E_IO_SSRF, "redirect without location");
    if (hop === maxRedirects) throw fail(DiagCode.E_IO_SSRF, "redirect limit exceeded");
    const nextState = nextRedirectStateCore({
      parsed,
      loc,
      status: res.status,
      method: currMethod,
      headers: currHeaders,
      body: sendBody === undefined ? undefined : currBody,
    });
    currUrl = nextState.url;
    currMethod = nextState.method;
    currHeaders = nextState.headers;
    currBody = nextState.body;
  }
  throw fail(DiagCode.E_IO_SSRF, "redirect limit exceeded");
}

type IoAttemptInput = IoOutboxRecordInput & { readonly opSpec: ResourceOpSpec };

async function attemptIoSimCall(input: IoAttemptInput): Promise<IoExecutionResult> {
  const { host, record, opSpec, simMode } = input;
  try {
    await authorizeGuarded(host, record.row.id);
  } catch (err) {
    if (isRevoked(err)) return failureResult(record.row.id, DiagCode.E_PERMIT_REVOKED);
    throw err;
  }
  return {
    status: "done",
    http_status: 200,
    reply_payload: normalizeIoReplyCore(true, simMode === "mock" ? opSpec.sim_mock : undefined, undefined, 200, record.row.id),
  };
}

type PreparedIoRequest = {
  readonly targetUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
  readonly secretForms: readonly SecretLeakForms[];
};

const prepareIoRequest = (input: IoAttemptInput): PreparedIoRequest => {
  const { host, binding, spec, opSpec, record } = input;
  const secrets = host.vaultSecrets(spec.vault_refs);
  const secretForms = leakFormsListOf(host.leakFormsCache, objectValues(secrets));
  const targetUrl = resolveIoTargetUrlCore(binding.base_url, opSpec.path, parseIoReqParamsCore(record.row.req_json), binding.egress_hosts, {
    https_only: binding.allow_http !== true,
    allow_loopback: binding.allow_http === true,
  });
  assertNoVaultLeak(record.row.req_json, secretForms);
  const headers = buildIoRequestHeadersCore(
    spec.http.auth,
    secrets,
    opSpec.idempotency_header,
    record.row.idempotency_key,
    hmacSha256Hex,
    encodeBase64,
  );
  return { targetUrl, headers, body: opSpec.method === "GET" || opSpec.method === "DELETE" ? undefined : record.row.req_json, secretForms };
};

const quotaSettlement = (input: IoAttemptInput): IoExecutionResult | null => {
  const { host, record, spec, nowMs } = input;
  try {
    assertIoRateQuotaCore(record.min_count, record.month_count, spec.http.rate_limit.calls_per_min, spec.http.rate_limit.calls_per_month);
    return null;
  } catch (err) {
    if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== DiagCode.E_IO_RATE_LIMIT) throw err;
    if (record.row.attempts >= host.limits().max_attempts)
      return {
        status: "failed",
        error_code: DiagCode.E_IO_RATE_LIMIT,
        reply_payload: normalizeIoReplyCore(false, undefined, DiagCode.E_IO_RATE_LIMIT, 429, record.row.id),
      };
    return retryResult(record.row.id, DiagCode.E_IO_RATE_LIMIT, nowMs + 60_000, 429);
  }
};

function finalizeIoResponse(input: IoAttemptInput, response: HttpTransportResponse, maxAttempts: number): IoExecutionResult {
  const { record, opSpec, nowMs } = input;
  const outboxId = record.row.id;
  const base = classifyIoResponse(
    response.status,
    opSpec.delivery,
    nowMs,
    response.headers["retry-after"] ?? null,
    undefined,
    record.row.attempts,
    maxAttempts,
  );
  let parsedBody: JcsValue | undefined;
  if (base.status === "done" && response.body.length > 0) {
    try {
      parsedBody = parseJcs(response.body);
    } catch {
      return failureResult(outboxId, DiagCode.E_CONTRACT_VIOLATION, response.status);
    }
  }
  if (base.status === "done") {
    if (validateSchemaNode(opSpec.res, parsedBody ?? null).length > 0)
      return failureResult(outboxId, DiagCode.E_CONTRACT_VIOLATION, response.status);
    return {
      status: "done",
      http_status: response.status,
      reply_payload: normalizeIoReplyCore(true, parsedBody, undefined, response.status, outboxId),
    };
  }
  if (base.status === "retry") return retryResult(outboxId, base.error_code, base.next_deliver_at, response.status, response.status);
  return {
    status: base.status,
    http_status: response.status,
    error_code: base.error_code,
    reply_payload: normalizeIoReplyCore(false, undefined, base.error_code, response.status, outboxId),
  };
}

const isTerminalFetchError = (err: unknown): err is CapcliDomainError =>
  err instanceof CapcliDomainError &&
  (err.diagnostic.code === DiagCode.E_IO_SSRF ||
    err.diagnostic.code === DiagCode.E_EGRESS_OVERFLOW ||
    err.diagnostic.code === DiagCode.E_PERMIT_REVOKED);

async function attemptIoRealCall(input: IoAttemptInput): Promise<IoExecutionResult> {
  const { host, binding, opSpec, record, nowMs } = input;
  const outboxId = record.row.id;
  const limited = quotaSettlement(input);
  if (limited !== null) return limited;
  const prepared = prepareIoRequest(input);
  if (opSpec.delivery === "at_most_once") await host.flushAtMostOnce?.();
  const limits = host.limits();
  let response: HttpTransportResponse;
  try {
    response = await fetchWithHardenedRedirects(
      {
        url: prepared.targetUrl,
        method: opSpec.method,
        headers: prepared.headers,
        body: prepared.body,
        https_only: binding.allow_http !== true,
        egress_hosts: binding.egress_hosts,
        maxBytes: limits.max_call_egress_bytes,
        timeoutMs: limits.timeout_ms,
      },
      {
        allow_loopback: binding.allow_http === true,
        authorize: () => authorizeGuarded(host, outboxId),
      },
    );
  } catch (err) {
    if (err instanceof IoControlError) throw err;
    if (isTerminalFetchError(err)) return failureResult(outboxId, err.diagnostic.code);
    return classifyIoTransportFaultCore({
      delivery: opSpec.delivery,
      attempts: record.row.attempts,
      maxAttempts: limits.max_attempts,
      nowMs,
      outboxId,
    });
  }
  const match = findVaultLeak(response.body, prepared.secretForms) ?? findVaultLeak(JSON.stringify(response.headers), prepared.secretForms);
  if (match !== null) {
    if (match.confidence === "high" && record.permit_id.length > 0) await host.revokePermit?.(record.permit_id, nowMs);
    return failureResult(outboxId, DiagCode.E_SECRET_LEAK);
  }
  return finalizeIoResponse(input, response, limits.max_attempts);
}

function assertSimMock(input: IoAttemptInput): void {
  const { record, spec, opSpec, simMode } = input;
  if (simMode !== "mock") return;
  if (opSpec.sim_mock === undefined)
    throw fail(DiagCode.E_CONTRACT_VIOLATION, `missing sim_mock for ${spec.id}.${record.row.op} in mock mode`, "cell");
  const errs = validateSchemaNode(opSpec.res, opSpec.sim_mock);
  if (errs.length > 0) throw fail(DiagCode.E_CONTRACT_VIOLATION, errs[0] ?? "sim_mock schema mismatch", "cell");
}

async function executeIoOutboxRecordInternal(input: IoOutboxRecordInput): Promise<{ readonly result: IoExecutionResult }> {
  const { host, record, spec, simMode, nowMs } = input;
  const opSpec = Object.hasOwn(spec.operations, record.row.op) ? spec.operations[record.row.op] : undefined;
  if (opSpec === undefined) throw fail(DiagCode.E_CONTRACT_VIOLATION, `unknown io op ${spec.id}.${record.row.op}`, "engine");
  if (simMode === "prod-only" && host.env() !== "prod")
    throw fail(DiagCode.E_ENV_MISMATCH, `io ${spec.id}.${record.row.op} blocked by prod-only sim mode`);
  const attemptInput: IoAttemptInput = { ...input, opSpec };
  const sim = simMode === "dry-run" || simMode === "mock";
  if (sim) assertSimMock(attemptInput);
  const generation = outboxGenerationOf(record);
  let result: IoExecutionResult;
  try {
    result = sim ? await attemptIoSimCall(attemptInput) : await attemptIoRealCall(attemptInput);
  } catch (err) {
    if (err instanceof IoControlError && !err.settled) throw err.causeError;
    result = failureResult(record.row.id, err instanceof CapcliDomainError ? err.diagnostic.code : DiagCode.E_IO_UPSTREAM);
  }
  try {
    await host.settle(record.row.id, result, nowMs, generation);
  } catch (err) {
    throw new IoControlError(err, true);
  }
  return { result };
}

export async function executeIoOutboxRecord(input: IoOutboxRecordInput): Promise<{ readonly result: IoExecutionResult }> {
  try {
    return await executeIoOutboxRecordInternal(input);
  } catch (err) {
    if (err instanceof IoControlError && err.settled) throw err.causeError;
    throw err;
  }
}

export async function executeIoOutboxItem(input: IoOutboxRecordInput): Promise<IoExecutionResult> {
  return (await executeIoOutboxRecord(input)).result;
}

const markOutboxRetry = async (host: IoHost, record: IoOutboxQuotaRecord, err: Error, nowMs: number): Promise<void> => {
  const errorCode = err instanceof CapcliDomainError ? err.diagnostic.code : DiagCode.E_IO_UPSTREAM;
  const attempts = Math.max(1, record.row.attempts);
  const result: IoExecutionResult =
    attempts >= host.limits().max_attempts
      ? failureResult(record.row.id, errorCode)
      : retryResult(record.row.id, errorCode, nowMs + Math.min(300_000, 5_000 * 2 ** Math.min(6, attempts - 1)));
  await host.settle(record.row.id, result, nowMs, outboxGenerationOf(record));
};

interface IoOutboxTickInput {
  readonly host: IoHost;
  readonly claim: (limit: number, nowMs: number) => Promise<readonly IoOutboxQuotaRecord[]>;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly endpoints: Readonly<Record<string, EndpointBinding>>;
  readonly simMode: SimMode;
  readonly maxWorkers: number;
  readonly nowMs: number;
  readonly sequential?: boolean | undefined;
}

export async function runIoOutboxTick(input: IoOutboxTickInput): Promise<{ readonly processed: number }> {
  const { host, claim, resources, endpoints, simMode, maxWorkers, nowMs } = input;
  const limit = Math.max(1, Math.min(64, Math.trunc(maxWorkers)));
  const records = await claim(limit, nowMs);
  const runOne = async (record: IoOutboxQuotaRecord): Promise<void> => {
    try {
      const target = resolveOutboxEndpointCore(record, resources, endpoints, simMode);
      await executeIoOutboxRecordInternal({ host, record, binding: target.binding, spec: target.spec, simMode, nowMs });
    } catch (err) {
      if (err instanceof IoControlError && err.settled) return;
      await markOutboxRetry(host, record, err instanceof Error ? err : new Error(String(err)), nowMs);
    }
  };
  if (input.sequential === true) {
    for (const record of records) await runOne(record);
  } else {
    await Promise.all(records.map(runOne));
  }
  return { processed: records.length };
}

export function validateResourceSimMocks(spec: ResourceSpec): void {
  for (const [opName, op] of objectEntries(spec.operations)) {
    if (op.sim_mock === undefined) continue;
    const errors = validateSchemaNode(op.res, op.sim_mock);
    if (errors.length > 0)
      throw fail(DiagCode.E_VERIFY_RESOURCE, `resource ${spec.id}.${opName} sim_mock: ${errors[0] ?? "schema mismatch"}`, "cell");
  }
}

export async function reconcileAmbiguousIo(
  host: IoHost & {
    readonly reconcileAmbiguous?: ((input: ReconcileIoInput, reply: IoReply, nowMs: number) => Promise<boolean>) | undefined;
  },
  input: ReconcileIoInput,
  nowMs: number,
  generation: OutboxGeneration,
): Promise<boolean> {
  const normalizedReply =
    input.resolution === "ok"
      ? normalizeIoReplyCore(true, assertStrictJcs(input.payload ?? null), undefined, undefined, input.io_id)
      : normalizeIoReplyCore(false, undefined, input.error_code ?? DiagCode.E_IO_UPSTREAM, undefined, input.io_id);
  if (host.reconcileAmbiguous !== undefined) return host.reconcileAmbiguous(input, normalizedReply, nowMs);
  await host.settle(
    input.io_id,
    input.resolution === "ok"
      ? { status: "done", reply_payload: normalizedReply }
      : { status: "failed", error_code: input.error_code ?? DiagCode.E_IO_UPSTREAM, reply_payload: normalizedReply },
    nowMs,
    generation,
  );
  return true;
}
