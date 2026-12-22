import { readFileSync } from "node:fs";
import {
  type RawHttpRequest,
  type RawHttpResponse,
  bindBearerToFrame,
  hostHeaderOk,
  startRawHttpServer,
  strictBearerToken,
} from "@capcli/client";
import {
  CapcliDomainError,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  DIAGNOSTIC_CODE_VERIFY_AST,
  FROZEN_LIMITS,
  createCapcliError,
  isLoopbackHost,
  parseBindAddrCore,
} from "@capcli/protocol";
import type { DaemonTlsOptions, LineErrorFormatter, RpcGate, RpcHttpOptions, RpcServerHandle } from "./surface.types.js";

const MAX_CONCURRENT_RPCS = 16;
const SHUTDOWN_DRAIN_MS = 5_000;
const utf8 = new TextDecoder("utf-8", { fatal: true });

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
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled([...active]),
      new Promise<void>((res) => {
        timer = setTimeout(res, SHUTDOWN_DRAIN_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const jsonResp = (body: string, status = 200): RawHttpResponse => ({ status, headers: { "content-type": "application/json" }, body });

const DOMAIN_HTTP_STATUS: Readonly<Record<string, number>> = {
  [DIAGNOSTIC_CODE_PERMIT_INVALID]: 401,
  E_PERMIT_REVOKED: 401,
  E_PERMISSION_DENIED: 403,
  E_SCOPE_DENIED: 403,
  E_TAINT_REJECTED: 403,
  E_CAS_DRIFT: 409,
  E_STALE_FENCE: 409,
  E_SCHEMA_DRIFT: 409,
  E_HIDDEN_TARGET: 409,
  E_FIELD_MASKED: 409,
  E_ENV_MISMATCH: 409,
  E_MIRROR_FENCED: 409,
  E_EGRESS_OVERFLOW: 413,
  E_PREFETCH_OVERFLOW: 413,
  E_IO_RATE_LIMIT: 429,
  E_THRASH_COOLDOWN: 429,
  E_QUEUE_FULL: 429,
  E_BUDGET_EXHAUSTED: 429,
  E_CONTRACT_VIOLATION: 400,
  E_NEEDS_INPUT: 400,
  E_BANNED_FLAG: 400,
  E_VERIFY_COMPILE: 400,
  [DIAGNOSTIC_CODE_VERIFY_AST]: 400,
  E_VERIFY_DETERMINISM: 400,
  E_VERIFY_VIEW: 400,
  E_VERIFY_SCENARIO: 400,
  E_VERIFY_RESOURCE: 400,
  E_VERIFY_SCOPE: 400,
  E_MISSING_SECRET: 503,
  E_APPROVAL_REQUIRED: 202,
  E_IO_AMBIGUOUS: 202,
  E_WAIT_PARKED: 202,
};

export const rpcBindIsLoopbackAdapter = (hostname: string): boolean => isLoopbackHost(hostname);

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
  if (req.headers["authorization"] !== undefined && strictBearerToken(req.headers) === null) {
    return jsonResp(formatLineError("Authorization header must be Bearer <permit-token>", DIAGNOSTIC_CODE_PERMIT_INVALID), 401);
  }
  if (policy.requireBearer && strictBearerToken(req.headers) === null) {
    return jsonResp(formatLineError("Authorization Bearer permit token required", DIAGNOSTIC_CODE_PERMIT_INVALID), 401);
  }
  if (req.headers["content-type"]?.toLowerCase().split(";", 1)[0]?.trim() !== "application/json") {
    return jsonResp(formatLineError("rpc requires application/json"), 415);
  }
  return null;
}

const tlsMaterial = (value: string): string => (value.includes("-----BEGIN") ? value : readFileSync(value, "utf8"));

export function assertRpcBindPolicyAdapter(addr: string, opts?: RpcHttpOptions): { readonly hostname: string; readonly https: boolean } {
  const https = addr.startsWith("https://");
  const { hostname } = parseBindAddrCore(https ? `http://${addr.slice("https://".length)}` : addr, { allowZeroPort: true });
  if (https && opts?.tls === undefined) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "https rpc bind requires TLS cert/key options", "caller");
  }
  if (!isLoopbackHost(hostname) && opts?.tls === undefined && opts?.allowPlaintextNonLoopback !== true) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `refusing plaintext non-loopback rpc bind ${hostname}; configure TLS or explicit allow-plaintext`,
      "caller",
    );
  }
  return { hostname, https };
}

const rpcTls = (tls: DaemonTlsOptions) => ({
  cert: tlsMaterial(tls.cert),
  key: tlsMaterial(tls.key),
  ...(tls.ca !== undefined ? { ca: tlsMaterial(tls.ca), requestCert: true } : {}),
});

function mapRpcError(err: unknown, formatLineError: LineErrorFormatter): RawHttpResponse {
  if (err instanceof CapcliDomainError) {
    return jsonResp(formatLineError(err.diagnostic.remedy, err.diagnostic.code), DOMAIN_HTTP_STATUS[err.diagnostic.code] ?? 500);
  }
  if (err instanceof RangeError) return jsonResp(formatLineError(err.message, "E_EGRESS_OVERFLOW"), 413);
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
  const { hostname, port, path } = parseBindAddrCore(https ? `http://${addr.slice("https://".length)}` : addr, { allowZeroPort: true });
  const gate = createRpcGate(MAX_CONCURRENT_RPCS);
  const requireBearer = opts?.tls !== undefined || !isLoopbackHost(hostname);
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
      if (release === null) return jsonResp(formatLineError("rpc server saturated", "E_IO_RATE_LIMIT", true), 503);
      try {
        const body = utf8.decode(req.body);
        const bound = bindBearerToFrame(body, strictBearerToken(req.headers));
        if (bound === null) {
          return jsonResp(
            formatLineError("Authorization Bearer token does not match frame permit token", DIAGNOSTIC_CODE_PERMIT_INVALID),
            401,
          );
        }
        return jsonResp(await onLine(bound));
      } catch (err) {
        return mapRpcError(err, formatLineError);
      } finally {
        release();
      }
    },
    (status, message) => jsonResp(formatLineError(message, status === 413 ? "E_EGRESS_OVERFLOW" : undefined), status),
  );
  const hostFmt = hostname.includes(":") ? `[${hostname}]` : hostname;
  return Promise.resolve({
    endpoint: `${opts?.tls !== undefined ? "https" : "http"}://${hostFmt}:${server.port}${path}`,
    stop: () => server.stop(),
  });
}
