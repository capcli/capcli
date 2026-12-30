import {
  CapcliDomainError,
  DiagCode,
  FROZEN_LIMITS,
  type RawHttpRequest,
  type RawHttpResponse,
  bindBearerToFrame,
  decodeUtf8,
  httpRequireBearer,
  parseBindAddr,
} from "@capcli/protocol";
import { createSemaphore, formatJsonHttpResponse, startPolicyHttpServer, timingSafeTokenEq } from "@capcli/runtime";
import type { LineErrorFormatter, RpcHttpOptions, RpcLineHandler, RpcServerHandle } from "./surface.types.js";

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
  return formatJsonHttpResponse(
    formatLineError({ code: DiagCode.E_IO_UPSTREAM, message: err instanceof Error ? err.message : String(err), retryable: false }),
    500,
  );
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
  const { hostname, port, path } = parseBindAddr(https ? `http://${addr.slice("https://".length)}` : addr, { allowZeroPort: true });
  const gate = createSemaphore(MAX_CONCURRENT_RPCS);
  const requireBearer = httpRequireBearer(hostname, opts?.tls !== undefined);
  const server = startPolicyHttpServer(
    {
      hostname,
      port,
      https,
      maxBodyBytes: FROZEN_LIMITS.MAX_RPC_BYTES,
      ...(opts?.tls !== undefined ? { tls: { ...opts.tls, request_cert: true } } : {}),
      requireBearer: false,
      allow_plaintext_non_loopback: opts?.allow_plaintext_non_loopback,
      httpsMessage: "https rpc bind requires TLS cert/key options",
      plaintextMessage: `refusing plaintext non-loopback rpc bind ${hostname}; configure TLS or explicit allow-plaintext`,
    },
    async (ctx) => {
      const rejected = validateHttpRpcReq(ctx.req, { path, requireBearer }, formatLineError);
      if (rejected !== null) return rejected;
      if (requireBearer && ctx.bearerToken === null) {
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
        const bound = bindBearerToFrame(body, ctx.bearerToken, timingSafeTokenEq);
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
  return Promise.resolve({
    endpoint: `${https ? "https" : "http"}://${hostFmt}:${server.port}${path}`,
    stop: () => server.stop(),
  });
}
