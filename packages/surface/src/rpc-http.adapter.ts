import { bindBearerToFrame } from "@capcli/client";
import {
  CapcliDomainError,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  DIAGNOSTIC_CODE_VERIFY_AST,
  DiagCode,
  FROZEN_LIMITS,
  type RawHttpRequest,
  type RawHttpResponse,
  assertHttpBindPolicy,
  decodeUtf8,
  formatRawHttpResponse,
  hostHeaderOk,
  httpRequireBearer,
  parseBindAddr,
  parseRawHttpRequest,
  strictBearerToken,
} from "@capcli/protocol";
import { type TimerHandle, afterMs, classifyBearerAuth, materializeTlsOptions, startRawHttpServer } from "@capcli/runtime";
import type { DaemonTlsOptions, LineErrorFormatter, RpcGate, RpcHttpOptions, RpcServerHandle } from "./surface.types.js";

const MAX_CONCURRENT_RPCS = 16;
const SHUTDOWN_DRAIN_MS = 5_000;

export const createRpcGate = (max: number): RpcGate => {
  let active = 0;
  return {
    tryAcquire: (): (() => void) | null => {
      if (active >= max) return null;
      active += 1;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          active -= 1;
        }
      };
    },
  };
};

export const drainActive = async (active: ReadonlySet<Promise<void>>): Promise<void> => {
  if (active.size === 0) return;
  let timer: TimerHandle | undefined;
  try {
    await Promise.race([
      Promise.allSettled([...active]),
      new Promise<void>((res) => {
        timer = afterMs(SHUTDOWN_DRAIN_MS, res);
      }),
    ]);
  } finally {
    if (timer !== undefined) timer.cancel();
  }
};

const jsonResp = (body: string, status = 200): RawHttpResponse => ({ status, headers: { "content-type": "application/json" }, body });

const DOMAIN_HTTP_STATUS: Readonly<Record<string, number>> = {
  [DIAGNOSTIC_CODE_PERMIT_INVALID]: 401,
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
  [DIAGNOSTIC_CODE_VERIFY_AST]: 400,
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
  readonly bindHostname: string;
  readonly requireBearer: boolean;
}

function validateHttpRpcReq(
  req: RawHttpRequest,
  serverPort: number,
  policy: RpcReqPolicy,
  formatLineError: LineErrorFormatter,
): RawHttpResponse | null {
  if (!hostHeaderOk(req.headers["host"], policy.bindHostname, serverPort)) {
    return jsonResp(formatLineError("host header rejected"), 403);
  }
  if (req.path !== policy.path) return jsonResp(formatLineError("unknown rpc path"), 404);
  if (req.method !== "POST") return jsonResp(formatLineError("rpc requires POST"), 405);
  if (req.headers["origin"] !== undefined) return jsonResp(formatLineError("browser origin rejected"), 403);
  const auth = classifyBearerAuth(req.headers, { requireBearer: policy.requireBearer });
  if (auth.kind === "malformed") {
    return jsonResp(formatLineError("Authorization header must be Bearer <permit-token>", DIAGNOSTIC_CODE_PERMIT_INVALID), 401);
  }
  if (auth.kind === "required") {
    return jsonResp(formatLineError("Authorization Bearer permit token required", DIAGNOSTIC_CODE_PERMIT_INVALID), 401);
  }
  if (req.headers["content-type"]?.toLowerCase().split(";", 1)[0]?.trim() !== "application/json") {
    return jsonResp(formatLineError("rpc requires application/json"), 415);
  }
  return null;
}

export function assertRpcBindPolicyAdapter(addr: string, opts?: RpcHttpOptions): { readonly hostname: string; readonly https: boolean } {
  const https = addr.startsWith("https://");
  const { hostname } = parseBindAddr(https ? `http://${addr.slice("https://".length)}` : addr, { allowZeroPort: true });
  assertHttpBindPolicy({
    hostname,
    https,
    tlsPresent: opts?.tls !== undefined,
    allowPlaintextNonLoopback: opts?.allowPlaintextNonLoopback,
    httpsMessage: "https rpc bind requires TLS cert/key options",
    plaintextMessage: `refusing plaintext non-loopback rpc bind ${hostname}; configure TLS or explicit allow-plaintext`,
  });
  return { hostname, https };
}

const rpcTls = (tls: DaemonTlsOptions) => materializeTlsOptions(tls, { requestCertWhenCa: true });

function mapRpcError(err: Error, formatLineError: LineErrorFormatter): RawHttpResponse {
  if (err instanceof CapcliDomainError) {
    return jsonResp(formatLineError(err.diagnostic.remedy, err.diagnostic.code), DOMAIN_HTTP_STATUS[err.diagnostic.code] ?? 500);
  }
  if (err instanceof RangeError) return jsonResp(formatLineError(err.message, DiagCode.E_EGRESS_OVERFLOW), 413);
  if (err instanceof TypeError) return jsonResp(formatLineError("invalid UTF-8 rpc body"), 400);
  return jsonResp(formatLineError(err instanceof Error ? err.message : String(err)), 500);
}

export function startRpcHttpServerAdapter(
  addr: string,
  onLine: (line: string) => Promise<string>,
  formatLineError: LineErrorFormatter,
  opts?: RpcHttpOptions,
): Promise<RpcServerHandle> {
  const { https } = assertRpcBindPolicyAdapter(addr, opts);
  const { hostname, port, path } = parseBindAddr(https ? `http://${addr.slice("https://".length)}` : addr, { allowZeroPort: true });
  const gate = createRpcGate(MAX_CONCURRENT_RPCS);
  const requireBearer = httpRequireBearer(hostname, opts?.tls !== undefined);
  const server = startRawHttpServer(
    {
      hostname,
      port,
      maxBodyBytes: FROZEN_LIMITS.MAX_RPC_BYTES,
      maxConnections: 32,
      ...(opts?.tls !== undefined ? { tls: rpcTls(opts.tls) } : {}),
    },
    async (req, serverPort) => {
      const rejected = validateHttpRpcReq(req, serverPort, { path, bindHostname: hostname, requireBearer }, formatLineError);
      if (rejected !== null) return rejected;
      const release = gate.tryAcquire();
      if (release === null) return jsonResp(formatLineError("rpc server saturated", DiagCode.E_IO_RATE_LIMIT, true), 503);
      try {
        const body = decodeUtf8(req.body);
        const bound = bindBearerToFrame(body, strictBearerToken(req.headers));
        if (bound === null) {
          return jsonResp(
            formatLineError("Authorization Bearer token does not match frame permit token", DIAGNOSTIC_CODE_PERMIT_INVALID),
            401,
          );
        }
        return jsonResp(await onLine(bound));
      } catch (err) {
        return mapRpcError(err instanceof Error ? err : new Error(String(err)), formatLineError);
      } finally {
        release();
      }
    },
    (status, message) => jsonResp(formatLineError(message, status === 413 ? DiagCode.E_EGRESS_OVERFLOW : undefined), status),
    { parse: parseRawHttpRequest, format: formatRawHttpResponse },
  );
  const hostFmt = hostname.includes(":") ? `[${hostname}]` : hostname;
  return Promise.resolve({
    endpoint: `${opts?.tls !== undefined ? "https" : "http"}://${hostFmt}:${server.port}${path}`,
    stop: () => server.stop(),
  });
}
