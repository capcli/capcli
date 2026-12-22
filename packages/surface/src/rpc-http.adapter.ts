import { readFileSync } from "node:fs";
import { readCappedStream } from "@capcli/engine";
import {
  CapcliDomainError,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  DIAGNOSTIC_CODE_VERIFY_AST,
  FROZEN_LIMITS,
  createCapcliError,
  isPlainObject,
  parseBindAddrCore,
  parseJcs,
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

const jsonResp = (body: string, status = 200): Response => new Response(body, { status, headers: { "content-type": "application/json" } });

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

const isLoopbackHostname = (raw: string): boolean => {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return host.split(".").every((part) => Number(part) <= 255);
  const mapped = /^::ffff:(127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  if (mapped?.[1] !== undefined) return isLoopbackHostname(mapped[1]);
  const groups = host.split(":");
  return groups.length >= 3 && groups[groups.length - 1] === "1" && groups.slice(0, -1).every((g) => g === "" || /^0+$/.test(g));
};

export const rpcBindIsLoopbackAdapter = (hostname: string): boolean => isLoopbackHostname(hostname);

const hostHeaderOk = (req: Request, bindHostname: string, serverPort: number): boolean => {
  const hostHeader = req.headers.get("host");
  if (hostHeader === null || hostHeader.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(`http://${hostHeader}`);
  } catch {
    return false;
  }
  if (parsed.port.length > 0 && Number(parsed.port) !== serverPort) return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (isLoopbackHostname(bindHostname)) return isLoopbackHostname(host);
  if (bindHostname === "0.0.0.0" || bindHostname === "::") return true;
  return host === bindHostname.toLowerCase();
};

const bearerTokenOf = (req: Request): string | null => {
  const header = req.headers.get("authorization");
  if (header === null) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
};

interface RpcReqPolicy {
  readonly path: string;
  readonly bindHostname: string;
  readonly serverPort: () => number;
  readonly requireBearer: boolean;
}

const validateHttpRpcReq = (req: Request, policy: RpcReqPolicy, formatLineError: LineErrorFormatter): Response | null => {
  if (new URL(req.url).pathname !== policy.path) return jsonResp(formatLineError("unknown rpc path"), 404);
  if (req.method !== "POST") return jsonResp(formatLineError("rpc requires POST"), 405);
  if (req.headers.has("origin")) return jsonResp(formatLineError("browser origin rejected"), 403);
  if (!hostHeaderOk(req, policy.bindHostname, policy.serverPort())) return jsonResp(formatLineError("host header rejected"), 403);
  if (policy.requireBearer && bearerTokenOf(req) === null) {
    return jsonResp(formatLineError("Authorization Bearer permit token required", DIAGNOSTIC_CODE_PERMIT_INVALID), 401);
  }
  if (req.headers.get("content-type")?.toLowerCase().split(";", 1)[0]?.trim() !== "application/json") {
    return jsonResp(formatLineError("rpc requires application/json"), 415);
  }
  return null;
};

const injectTransportBearer = (frame: Record<string, string | number | boolean | null | object>, token: string): void => {
  const rawInput = frame["input"];
  if (!isPlainObject(rawInput)) return;
  const input = Object.fromEntries(Object.entries(rawInput));
  if (typeof input["authHeader"] !== "string" || input["authHeader"].length === 0) input["authHeader"] = `Bearer ${token}`;
  frame["input"] = input;
};

const injectBearerToken = (body: string, token: string | null): string => {
  if (token === null) return body;
  try {
    const parsed = parseJcs(body);
    if (!isPlainObject(parsed)) return body;
    const frame = Object.fromEntries(Object.entries(parsed));
    if (frame["kind"] === "control" && typeof frame["permit_token"] !== "string") frame["permit_token"] = token;
    if (frame["kind"] === "transport") injectTransportBearer(frame, token);
    return JSON.stringify(frame);
  } catch {
    return body;
  }
};

const tlsMaterial = (value: string): string => (value.includes("-----BEGIN") ? value : readFileSync(value, "utf8"));

const bunTlsOptions = (tls: DaemonTlsOptions): Bun.TLSOptions => ({
  cert: tlsMaterial(tls.cert),
  key: tlsMaterial(tls.key),
  ...(tls.ca !== undefined ? { ca: tlsMaterial(tls.ca), requestCert: true, rejectUnauthorized: true } : {}),
});

export function assertRpcBindPolicyAdapter(addr: string, opts?: RpcHttpOptions): { readonly hostname: string; readonly https: boolean } {
  const https = addr.startsWith("https://");
  const { hostname } = parseBindAddrCore(https ? `http://${addr.slice("https://".length)}` : addr, { allowZeroPort: true });
  if (https && opts?.tls === undefined) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "https rpc bind requires TLS cert/key options", "caller");
  }
  if (!isLoopbackHostname(hostname) && opts?.tls === undefined && opts?.allowPlaintextNonLoopback !== true) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `refusing plaintext non-loopback rpc bind ${hostname}; configure TLS or explicit allow-plaintext`,
      "caller",
    );
  }
  return { hostname, https };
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
  const active = new Set<Promise<void>>();
  const requireBearer = opts?.tls !== undefined || !isLoopbackHostname(hostname);
  const server = Bun.serve({
    hostname,
    port,
    ...(opts?.tls !== undefined ? { tls: bunTlsOptions(opts.tls) } : {}),
    maxRequestBodySize: FROZEN_LIMITS.MAX_RPC_BYTES,
    idleTimeout: 30,
    fetch: async (req): Promise<Response> => {
      const rejected = validateHttpRpcReq(
        req,
        { path, bindHostname: hostname, serverPort: () => server.port ?? port, requireBearer },
        formatLineError,
      );
      if (rejected !== null) return rejected;
      const release = gate.tryAcquire();
      if (release === null) return jsonResp(formatLineError("rpc server saturated", "E_IO_RATE_LIMIT", true), 503);
      const { promise: task, resolve: done } = Promise.withResolvers<void>();
      active.add(task);
      try {
        const body = utf8.decode(await readCappedStream(req.body, FROZEN_LIMITS.MAX_RPC_BYTES, "rpc body"));
        return jsonResp(await onLine(injectBearerToken(body, bearerTokenOf(req))));
      } catch (err) {
        if (err instanceof CapcliDomainError)
          return jsonResp(formatLineError(err.diagnostic.remedy, err.diagnostic.code), DOMAIN_HTTP_STATUS[err.diagnostic.code] ?? 500);
        if (err instanceof RangeError) return jsonResp(formatLineError(err.message, "E_EGRESS_OVERFLOW"), 413);
        if (err instanceof TypeError) return jsonResp(formatLineError("invalid UTF-8 rpc body"), 400);
        return jsonResp(formatLineError(err instanceof Error ? err.message : String(err)), 500);
      } finally {
        release();
        active.delete(task);
        done();
      }
    },
  });
  const hostFmt = hostname.includes(":") ? `[${hostname}]` : hostname;
  return Promise.resolve({
    endpoint: `${opts?.tls !== undefined ? "https" : "http"}://${hostFmt}:${server.port}${path}`,
    stop: async () => {
      await server.stop(false);
      await drainActive(active);
      await server.stop(true);
    },
  });
}
