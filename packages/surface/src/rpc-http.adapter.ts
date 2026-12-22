import { readCappedStream } from "@capcli/engine";
import {
  CapcliDomainError,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  DIAGNOSTIC_CODE_VERIFY_AST,
  FROZEN_LIMITS,
  parseBindAddrCore,
} from "@capcli/protocol";
import type { LineErrorFormatter, RpcGate, RpcServerHandle } from "./surface.types.js";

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

const validateHttpRpcReq = (req: Request, path: string, formatLineError: LineErrorFormatter): Response | null => {
  if (new URL(req.url).pathname !== path) return jsonResp(formatLineError("unknown rpc path"), 404);
  if (req.method !== "POST") return jsonResp(formatLineError("rpc requires POST"), 405);
  if (req.headers.has("origin")) return jsonResp(formatLineError("browser origin rejected"), 403);
  if (req.headers.get("content-type")?.toLowerCase().split(";", 1)[0]?.trim() !== "application/json") {
    return jsonResp(formatLineError("rpc requires application/json"), 415);
  }
  return null;
};

export function startRpcHttpServerAdapter(
  addr: string,
  onLine: (line: string) => Promise<string>,
  formatLineError: LineErrorFormatter,
): Promise<RpcServerHandle> {
  const { hostname, port, path } = parseBindAddrCore(addr, { allowZeroPort: true });
  const gate = createRpcGate(MAX_CONCURRENT_RPCS);
  const active = new Set<Promise<void>>();
  const server = Bun.serve({
    hostname,
    port,
    maxRequestBodySize: FROZEN_LIMITS.MAX_RPC_BYTES,
    idleTimeout: 30,
    fetch: async (req): Promise<Response> => {
      const rejected = validateHttpRpcReq(req, path, formatLineError);
      if (rejected !== null) return rejected;
      const release = gate.tryAcquire();
      if (release === null) return jsonResp(formatLineError("rpc server saturated", "E_IO_RATE_LIMIT", true), 503);
      const { promise: task, resolve: done } = Promise.withResolvers<void>();
      active.add(task);
      try {
        const body = utf8.decode(await readCappedStream(req.body, FROZEN_LIMITS.MAX_RPC_BYTES, "rpc body"));
        return jsonResp(await onLine(body));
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
    endpoint: `http://${hostFmt}:${server.port}${path}`,
    stop: async () => {
      await server.stop(false);
      await drainActive(active);
      await server.stop(true);
    },
  });
}
