import {
  CapcliDomainError,
  DiagCode,
  type RawHttpErrorFormatter,
  type RawHttpHandler,
  type RawHttpRequest,
  type RawHttpResponse,
  type RawHttpServerHandle,
  type RawHttpServerOptions,
  createCapcliError,
  parseUrl,
} from "@capcli/protocol";
import type { CollectCappedBytesFn, TimerHandle } from "./runtime.types.js";

const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const HANDLER_TIMEOUT_MS = 120_000;
const STOP_GRACE_MS = 5_000;
const BODY_SIZE_SLACK_BYTES = 65_536;
const MAX_IDLE_TIMEOUT_SECONDS = 255;

type RaceOutcome<T> = { readonly kind: "done"; readonly value: T } | { readonly kind: "timeout" };

const raceTimeout = async <T>(task: Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<RaceOutcome<T>> => {
  let timer: TimerHandle | undefined;
  try {
    return await Promise.race([
      task.then((value): RaceOutcome<T> => ({ kind: "done", value })),
      new Promise<RaceOutcome<T>>((resolveRace) => {
        const handle = setTimeout(() => {
          onTimeout();
          resolveRace({ kind: "timeout" });
        }, timeoutMs);
        timer = { cancel: () => clearTimeout(handle) };
      }),
    ]);
  } finally {
    if (timer !== undefined) timer.cancel();
  }
};

const toResponse = (res: RawHttpResponse): Response =>
  new Response(res.body instanceof Uint8Array ? new Uint8Array(res.body) : (res.body ?? null), {
    status: res.status,
    ...(res.headers !== undefined ? { headers: { ...res.headers } } : {}),
  });

const headersRecord = (headers: Headers): Readonly<Record<string, string>> => {
  const record: Record<string, string> = {};
  headers.forEach((value, name) => {
    record[name] = value;
  });
  return record;
};

const declaredBodyTooLarge = (headers: Readonly<Record<string, string>>, maxBodyBytes: number): boolean => {
  const raw = headers["content-length"];
  if (raw === undefined || !/^\d+$/.test(raw)) return false;
  const length = Number(raw);
  return Number.isSafeInteger(length) && length > maxBodyBytes;
};

const isOverflowError = (err: unknown): boolean => err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_EGRESS_OVERFLOW;

export function startHttpServerWithDeps(
  collectCappedBytes: CollectCappedBytesFn,
  options: RawHttpServerOptions,
  handler: RawHttpHandler,
  formatError: RawHttpErrorFormatter,
): RawHttpServerHandle {
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const idleTimeoutSeconds = Math.min(MAX_IDLE_TIMEOUT_SECONDS, Math.max(1, Math.ceil(idleTimeoutMs / 1000)));
  const errorResponse = (status: number, message: string): Response => toResponse(formatError(status, message));
  const readBody = async (req: Request, headers: Readonly<Record<string, string>>): Promise<Uint8Array | Response> => {
    if (declaredBodyTooLarge(headers, options.maxBodyBytes)) {
      await req.body?.cancel().catch(() => undefined);
      return errorResponse(413, "request body too large");
    }
    if (req.body === null) return new Uint8Array();
    const reader = req.body.getReader();
    let outcome: RaceOutcome<Uint8Array>;
    try {
      outcome = await raceTimeout(collectCappedBytes(reader, options.maxBodyBytes, "request body too large"), idleTimeoutMs, () => {
        void reader.cancel().catch(() => undefined);
      });
    } catch (err) {
      if (isOverflowError(err)) return errorResponse(413, "request body too large");
      if (err instanceof Error && err.message.includes("maxRequestBodySize")) return errorResponse(413, "request body too large");
      return errorResponse(400, "malformed request body");
    }
    if (outcome.kind === "timeout") return errorResponse(408, "request timeout");
    return outcome.value;
  };
  const serveRequest = async (req: Request, serverPort: number): Promise<Response> => {
    const headers = headersRecord(req.headers);
    const body = await readBody(req, headers);
    if (body instanceof Response) return body;
    let url: ReturnType<typeof parseUrl>;
    try {
      url = parseUrl(req.url, "http://127.0.0.1");
    } catch {
      return errorResponse(400, "malformed request target");
    }
    const request: RawHttpRequest = {
      method: req.method,
      target: `${url.pathname}${url.search}`,
      path: url.pathname,
      version: "",
      headers,
      body,
    };
    let outcome: RaceOutcome<RawHttpResponse>;
    try {
      outcome = await raceTimeout(handler(request, serverPort), HANDLER_TIMEOUT_MS, () => undefined);
    } catch {
      return errorResponse(500, "internal server error");
    }
    if (outcome.kind === "timeout") return errorResponse(500, "internal server error");
    try {
      return toResponse(outcome.value);
    } catch {
      return errorResponse(500, "internal server error");
    }
  };
  const server = Bun.serve({
    hostname: options.hostname,
    port: options.port,
    development: false,
    idleTimeout: idleTimeoutSeconds,
    maxRequestBodySize: options.maxBodyBytes + BODY_SIZE_SLACK_BYTES,
    ...(options.tls !== undefined
      ? {
          tls: {
            cert: options.tls.cert,
            key: options.tls.key,
            ...(options.tls.ca !== undefined
              ? {
                  ca: options.tls.ca,
                  requestCert: options.tls.request_cert === true,
                  rejectUnauthorized: options.tls.request_cert === true,
                }
              : {}),
          },
        }
      : {}),
    fetch: (req, bunServer) => serveRequest(req, bunServer.port ?? options.port),
    error: () => errorResponse(500, "internal server error"),
  });
  if (server.hostname === undefined || server.port === undefined) {
    void server.stop(true).catch(() => undefined);
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `http server failed to bind ${options.hostname}:${options.port}`,
      culprit: "engine",
    });
  }
  return {
    hostname: server.hostname,
    port: server.port,
    stop: async () => {
      const graceful = server.stop(false).catch(() => undefined);
      const outcome = await raceTimeout(graceful, STOP_GRACE_MS, () => undefined);
      if (outcome.kind === "timeout") await server.stop(true);
      await graceful;
    },
  };
}
