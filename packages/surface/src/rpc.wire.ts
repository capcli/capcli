import {
  CapcliDomainError,
  type CaughtFailure,
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  type RawHttpRequest,
  type RawHttpResponse,
  type RpcErrorPayload,
  type RpcRemoteResult,
  type SourceArchive,
  type TransportInvocationResult,
  assertClosedKeys,
  assertJcsObject,
  bindBearerToFrame,
  canonicalizeJcs,
  createDiagnostic,
  decodeUtf8,
  encodeTransportResult,
  filterArchiveEntries,
  findDiagnosticCode,
  getDiagnosticExitCode,
  httpRequireBearer,
  mapTransportFailure,
  parseBindAddr,
  parseJcs,
  toRpcErrorLine,
} from "@capcli/protocol";
import {
  createSemaphore,
  decodeTransportArchive,
  formatJsonHttpResponse,
  joinPath,
  newTraceId,
  startPolicyHttpServer,
  timingSafeTokenEq,
} from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { fail, upstreamLineError } from "./policy.core.js";
import { startRpcSocketServer } from "./rpc-socket.wire.js";
import type { LineErrorFormatter, RpcHttpOptions, RpcLineHandler, RpcServerHandle } from "./surface.types.js";
import { decodeTransportInput } from "./sync.core.js";

const formatRpcLineError = (error: RpcErrorPayload): string => {
  const diagCode = findDiagnosticCode(error.code);
  const failure: CaughtFailure =
    diagCode === undefined
      ? { kind: "other", message: error.message }
      : {
          kind: "capcli",
          diagnostic: createDiagnostic({ code: diagCode, remedy: error.message, culprit: "engine", retryable: error.retryable }),
          exit_code: getDiagnosticExitCode(diagCode),
        };
  return canonicalizeJcs(toRpcErrorLine(mapTransportFailure(failure, error.trace_id ?? newTraceId())));
};

export function resolveDaemonBindSocket(state_dir: string, rpcAddr?: string): string {
  return rpcAddr ?? joinPath(state_dir, "public", "capcli.sock");
}

export type RpcTransportHandler<Bound extends readonly unknown[] = readonly []> = (
  input: TransportInvocationInput,
  archive: SourceArchive | undefined,
  ...rest: [...Bound, peerUid: number | null]
) => Promise<{ readonly result: TransportInvocationResult; readonly client_files?: Readonly<Record<string, string>> | undefined }>;
export type RpcControlHandler<Bound extends readonly unknown[] = readonly [], Result = RpcRemoteResult> = (
  verb: string,
  payload: JcsObject,
  permit_token: string | undefined,
  ...rest: [...Bound, peerUid: number | null]
) => Promise<Result>;

export function trustedUidFromPeer(peerUid: number | null | undefined): number | undefined {
  return peerUid ?? undefined;
}

async function handleTransportFrame(raw: JcsObject, onTransport: RpcTransportHandler, peerUid: number | null): Promise<string> {
  assertClosedKeys(raw, ["kind", "input", "archive"], `RPC ${String(raw["kind"])} frame`, { code: DiagCode.E_CONTRACT_VIOLATION });
  if (raw["input"] === undefined || raw["input"] === null)
    fail(DiagCode.E_CONTRACT_VIOLATION, "transport input must be an object", { culprit: "caller" });
  const out = await onTransport(decodeTransportInput(raw["input"]), decodeTransportArchive(raw["archive"], filterArchiveEntries), peerUid);
  return canonicalizeJcs(encodeTransportResult(out.result, out.client_files));
}

async function handleControlFrame(raw: JcsObject, onControl: RpcControlHandler, peerUid: number | null): Promise<string> {
  assertClosedKeys(raw, ["kind", "verb", "payload", "permit_token"], `RPC ${String(raw["kind"])} frame`, {
    code: DiagCode.E_CONTRACT_VIOLATION,
  });
  const verb = raw["verb"];
  if (typeof verb !== "string" || verb.length === 0)
    fail(DiagCode.E_CONTRACT_VIOLATION, "control verb must be a non-empty string", { culprit: "caller" });
  if (raw["payload"] === null)
    fail(DiagCode.E_CONTRACT_VIOLATION, "control payload must not be null; omit it instead", { culprit: "caller" });
  const payload = assertJcsObject(raw["payload"] ?? {});
  const permitRaw = raw["permit_token"];
  if (permitRaw !== undefined && permitRaw !== null && typeof permitRaw !== "string")
    fail(DiagCode.E_CONTRACT_VIOLATION, "permit_token must be a string or null", { culprit: "caller" });
  const result = await onControl(verb, payload, typeof permitRaw === "string" ? permitRaw : undefined, peerUid);
  return canonicalizeJcs({ state_modified: result.state_modified, data: result.data });
}

export function createDaemonRpcLineHandler(onTransport?: RpcTransportHandler, onControl?: RpcControlHandler): RpcLineHandler {
  return async (line, peerUid) => {
    const raw = assertJcsObject(parseJcs(line));
    if (raw["kind"] === "transport" && onTransport !== undefined) return handleTransportFrame(raw, onTransport, peerUid);
    if (raw["kind"] === "control" && onControl !== undefined) return handleControlFrame(raw, onControl, peerUid);
    fail(DiagCode.E_CONTRACT_VIOLATION, `unknown RPC frame kind ${JSON.stringify(raw["kind"])}; valid kinds: transport|control`, {
      culprit: "caller",
    });
  };
}

export function startDaemonRpcListener(
  socketPath: string,
  onTransport?: RpcTransportHandler,
  onControl?: RpcControlHandler,
): Promise<RpcServerHandle> {
  return startRpcSocketServer(socketPath, createDaemonRpcLineHandler(onTransport, onControl), formatRpcLineError);
}

export function startDaemonRpcHttpListener(addr: string, onLine: RpcLineHandler, opts?: RpcHttpOptions): Promise<RpcServerHandle> {
  return startRpcHttpServer(addr, onLine, formatRpcLineError, opts);
}

const MAX_CONCURRENT_RPCS = 16;

const DOMAIN_HTTP_STATUS: Readonly<Record<string, number>> = {
  [DiagCode.E_PERMIT_INVALID]: 401,
  [DiagCode.E_PERMIT_REVOKED]: 401,
  [DiagCode.E_PERMISSION_DENIED]: 403,
  [DiagCode.E_SCOPE_DENIED]: 403,
  [DiagCode.E_TAINT_REJECTED]: 403,
  [DiagCode.E_CAS_DRIFT]: 409,
  [DiagCode.E_STALE_FENCE]: 409,
  [DiagCode.E_SCHEMA_DRIFT]: 409,
  [DiagCode.E_HIDDEN_TARGET]: 409,
  [DiagCode.E_FIELD_MASKED]: 409,
  [DiagCode.E_ENV_MISMATCH]: 409,
  [DiagCode.E_MIRROR_FENCED]: 409,
  [DiagCode.E_EGRESS_OVERFLOW]: 413,
  [DiagCode.E_PREFETCH_OVERFLOW]: 413,
  [DiagCode.E_IO_RATE_LIMIT]: 429,
  [DiagCode.E_THRASH_COOLDOWN]: 429,
  [DiagCode.E_QUEUE_FULL]: 429,
  [DiagCode.E_BUDGET_EXHAUSTED]: 429,
  [DiagCode.E_CONTRACT_VIOLATION]: 400,
  [DiagCode.E_NEEDS_INPUT]: 400,
  [DiagCode.E_BANNED_FLAG]: 400,
  [DiagCode.E_VERIFY_COMPILE]: 400,
  [DiagCode.E_VERIFY_AST]: 400,
  [DiagCode.E_VERIFY_DETERMINISM]: 400,
  [DiagCode.E_VERIFY_VIEW]: 400,
  [DiagCode.E_VERIFY_SCENARIO]: 400,
  [DiagCode.E_VERIFY_RESOURCE]: 400,
  [DiagCode.E_VERIFY_SCOPE]: 400,
  [DiagCode.E_MISSING_SECRET]: 503,
  [DiagCode.E_APPROVAL_REQUIRED]: 202,
  [DiagCode.E_IO_AMBIGUOUS]: 202,
  [DiagCode.E_WAIT_PARKED]: 202,
};

interface RpcReqPolicy {
  readonly path: string;
  readonly requireBearer: boolean;
}

function validateHttpRpcReq(req: RawHttpRequest, policy: RpcReqPolicy, formatLineError: LineErrorFormatter): RawHttpResponse | null {
  if (req.path !== policy.path)
    return formatJsonHttpResponse(
      formatLineError({ code: DiagCode.E_CONTRACT_VIOLATION, message: "unknown rpc path", retryable: false }),
      404,
    );
  if (req.method !== "POST")
    return formatJsonHttpResponse(
      formatLineError({ code: DiagCode.E_CONTRACT_VIOLATION, message: "rpc requires POST", retryable: false }),
      405,
    );
  if (req.headers["origin"] !== undefined)
    return formatJsonHttpResponse(
      formatLineError({ code: DiagCode.E_CONTRACT_VIOLATION, message: "browser origin rejected", retryable: false }),
      403,
    );
  if (req.headers["content-type"]?.toLowerCase().split(";", 1)[0]?.trim() !== "application/json") {
    return formatJsonHttpResponse(
      formatLineError({ code: DiagCode.E_CONTRACT_VIOLATION, message: "rpc requires application/json", retryable: false }),
      415,
    );
  }
  return null;
}

function mapRpcError(err: Error, formatLineError: LineErrorFormatter): RawHttpResponse {
  if (err instanceof CapcliDomainError) {
    return formatJsonHttpResponse(
      formatLineError({ code: err.diagnostic.code, message: err.diagnostic.remedy, retryable: err.diagnostic.retryable ?? false }),
      DOMAIN_HTTP_STATUS[err.diagnostic.code] ?? 500,
    );
  }
  if (err instanceof RangeError)
    return formatJsonHttpResponse(formatLineError({ code: DiagCode.E_EGRESS_OVERFLOW, message: err.message, retryable: false }), 413);
  if (err instanceof TypeError)
    return formatJsonHttpResponse(
      formatLineError({ code: DiagCode.E_CONTRACT_VIOLATION, message: "invalid UTF-8 rpc body", retryable: false }),
      400,
    );
  return formatJsonHttpResponse(formatLineError(upstreamLineError(err)), 500);
}

function httpErrorCode(status: number): string | undefined {
  if (status === 413) return DiagCode.E_EGRESS_OVERFLOW;
  if (status === 401) return DiagCode.E_PERMIT_INVALID;
  return undefined;
}

export function startRpcHttpServer(
  addr: string,
  onLine: RpcLineHandler,
  formatLineError: LineErrorFormatter,
  opts?: RpcHttpOptions,
): Promise<RpcServerHandle> {
  const https = addr.startsWith("https://");
  const { hostname, port, path } = parseBindAddr(https ? `http://${addr.slice("https://".length)}` : addr, { allow_zero_port: true });
  const gate = createSemaphore(MAX_CONCURRENT_RPCS);
  const requireBearer = httpRequireBearer(hostname, opts?.tls !== undefined);
  const server = startPolicyHttpServer(
    {
      hostname,
      port,
      https,
      max_body_bytes: FROZEN_LIMITS.MAX_RPC_BYTES,
      ...(opts?.tls !== undefined ? { tls: { ...opts.tls, request_cert: true } } : {}),
      require_bearer: false,
      allow_plaintext_non_loopback: opts?.allow_plaintext_non_loopback,
      https_message: "https rpc bind requires TLS cert/key options",
      plaintext_message: `refusing plaintext non-loopback rpc bind ${hostname}; configure TLS or explicit allow-plaintext`,
    },
    async (ctx) => {
      const rejected = validateHttpRpcReq(ctx.req, { path, requireBearer }, formatLineError);
      if (rejected !== null) return rejected;
      if (requireBearer && ctx.bearer_token === null) {
        return formatJsonHttpResponse(
          formatLineError({ code: DiagCode.E_PERMIT_INVALID, message: "Authorization Bearer permit token required", retryable: false }),
          401,
        );
      }
      const release = gate.tryAcquire();
      if (release === null)
        return formatJsonHttpResponse(
          formatLineError({ code: DiagCode.E_IO_RATE_LIMIT, message: "rpc server saturated", retryable: true }),
          503,
        );
      try {
        const body = decodeUtf8(ctx.req.body);
        const bound = bindBearerToFrame(body, ctx.bearer_token, timingSafeTokenEq);
        if (bound === null) {
          return formatJsonHttpResponse(
            formatLineError({
              code: DiagCode.E_PERMIT_INVALID,
              message: "Authorization Bearer token does not match frame permit token",
              retryable: false,
            }),
            401,
          );
        }
        return formatJsonHttpResponse(await onLine(bound, null));
      } catch (err) {
        return mapRpcError(err instanceof Error ? err : new Error(String(err)), formatLineError);
      } finally {
        release();
      }
    },
    (status, message) =>
      formatJsonHttpResponse(formatLineError({ code: httpErrorCode(status) ?? DiagCode.E_IO_UPSTREAM, message, retryable: false }), status),
  );
  const hostFmt = hostname.includes(":") ? `[${hostname}]` : hostname;
  return Promise.resolve({ endpoint: `${https ? "https" : "http"}://${hostFmt}:${server.port}${path}`, stop: () => server.stop() });
}
