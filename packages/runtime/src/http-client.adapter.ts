import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import {
  CapcliDomainError,
  DiagCode,
  type RawHttpResponse,
  type UrlLike,
  assertByteCapCore,
  assertSafeEgressUrl,
  createCapcliError,
  extractErrCode,
  isBlockedIp,
  isLoopbackAddress,
  isLoopbackHost,
} from "@capcli/protocol";
import type { AfterMsFn, CollectCappedBytesFn } from "./runtime.types.js";

export interface PinnedHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | undefined;
  readonly httpsOnly: boolean;
  readonly egressHosts?: readonly string[] | undefined;
  readonly maxBytes: number;
  readonly timeoutMs: number;
}

export interface PinnedHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export interface PinnedTransportOptions {
  readonly allowLoopback?: boolean | undefined;
  readonly lookupFn?: ((hostname: string) => Promise<readonly { readonly address: string; readonly family: number }[]>) | undefined;
}

const EGRESS_FETCH_TIMEOUT_MS = 15_000;

const CONNECT_RETRY_CODES: readonly string[] = "ECONNREFUSED ETIMEDOUT EHOSTUNREACH ENETUNREACH EAI_AGAIN".split(" ");
const FORBIDDEN_REQUEST_HEADERS: readonly string[] =
  "host content-length connection proxy-authorization proxy-connection transfer-encoding te trailer upgrade".split(" ");

function parseLoopbackUrl(urlStr: string, egressHosts: readonly string[] | undefined, httpsOnly: boolean): UrlLike {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "invalid egress url", culprit: "caller" });
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    (httpsOnly && url.protocol !== "https:") ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `blocked egress protocol ${url.protocol}`, culprit: "caller" });
  }
  const host = url.hostname.toLowerCase();
  if (egressHosts !== undefined && !egressHosts.some((entry) => host === entry.toLowerCase() || host.endsWith(`.${entry.toLowerCase()}`))) {
    throw createCapcliError({
      code: DiagCode.E_IO_SSRF,
      remedy: `egress host ${JSON.stringify(host)} is not allowlisted`,
      culprit: "caller",
    });
  }
  return url;
}

function pinnedHeaders(url: UrlLike, headers: Readonly<Record<string, string>>, body: Uint8Array | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!FORBIDDEN_REQUEST_HEADERS.includes(name.toLowerCase())) out[name] = value;
  }
  out["host"] = url.host;
  out["connection"] = "close";
  if (!Object.keys(out).some((name) => name.toLowerCase() === "accept-encoding")) out["accept-encoding"] = "identity";
  if (body !== undefined) out["content-length"] = String(body.byteLength);
  return out;
}

const lookupAddresses = async (
  hostname: string,
  opts: PinnedTransportOptions,
): Promise<readonly { readonly address: string; readonly family: number }[]> => {
  if (opts.lookupFn !== undefined) return opts.lookupFn(hostname);
  const family = isIP(hostname);
  if (family !== 0) return [{ address: hostname, family }];
  return lookup(hostname, { all: true, verbatim: true });
};

const resolvePinnedAddresses = async (
  req: PinnedHttpRequest,
  opts: PinnedTransportOptions,
): Promise<{ readonly url: UrlLike; readonly addresses: readonly { readonly address: string; readonly family: number }[] }> => {
  const loopback = opts.allowLoopback === true && (isLoopbackHost(new URL(req.url).hostname.toLowerCase()) || opts.lookupFn !== undefined);
  const url = loopback
    ? parseLoopbackUrl(req.url, req.egressHosts, req.httpsOnly)
    : assertSafeEgressUrl(req.url, {
        httpsOnly: req.httpsOnly,
        ...(req.egressHosts !== undefined ? { egressHosts: req.egressHosts } : {}),
      });
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await lookupAddresses(hostname, opts);
  if (addresses.length === 0)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `dns empty for ${hostname}`, culprit: "engine" });
  for (const entry of addresses) {
    if (loopback && !isLoopbackAddress(entry.address)) {
      throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `blocked non-loopback egress ip ${entry.address}`, culprit: "caller" });
    }
    if (!loopback && isBlockedIp(entry.address)) {
      throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `blocked egress ip ${entry.address}`, culprit: "caller" });
    }
  }
  return { url, addresses };
};

const requestAtAddress = (
  afterMs: AfterMsFn,
  req: PinnedHttpRequest,
  url: UrlLike,
  address: string,
  family: number,
  timeoutMs: number,
): Promise<PinnedHttpResponse> =>
  new Promise((resolvePromise, rejectPromise) => {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const isHttps = url.protocol === "https:";
    const requestFn = isHttps ? https.request : http.request;
    const defaultPort = isHttps ? 443 : 80;
    const port = url.port.length > 0 ? Number(url.port) : defaultPort;
    const client = requestFn(
      {
        hostname: address,
        family,
        port,
        path: `${url.pathname}${url.search}`,
        method: req.method.toUpperCase(),
        headers: pinnedHeaders(url, req.headers, req.body),
        setHost: false,
        agent: false,
        ...(isHttps ? { servername: isIP(hostname) === 0 ? hostname : undefined, rejectUnauthorized: true } : {}),
      },
      (res) => {
        const chunks: Uint8Array[] = [];
        let total = 0;
        res.on("data", (chunk: Uint8Array) => {
          total += chunk.byteLength;
          if (total > req.maxBytes) {
            client.destroy();
            rejectPromise(
              createCapcliError({
                code: DiagCode.E_EGRESS_OVERFLOW,
                remedy: `response from ${url.origin} exceeded ${req.maxBytes} bytes`,
                culprit: "engine",
                measured: total,
                ceiling: req.maxBytes,
              }),
            );
            return;
          }
          chunks.push(new Uint8Array(chunk));
        });
        res.on("end", () => {
          timer.cancel();
          const headers: Record<string, string> = {};
          for (const name of Object.keys(res.headers)) {
            const value = res.headers[name];
            if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
          }
          const body = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            body.set(chunk, offset);
            offset += chunk.byteLength;
          }
          resolvePromise({ status: res.statusCode ?? 0, headers, body });
        });
        res.on("error", rejectPromise);
      },
    );
    const timer = afterMs(timeoutMs, () => {
      client.destroy(Object.assign(new Error(`egress request timed out after ${timeoutMs}ms`), { code: "ETIMEDOUT" }));
    });
    client.on("error", (err) => {
      timer.cancel();
      rejectPromise(err);
    });
    if (req.body !== undefined && req.body.byteLength > 0) client.write(req.body);
    client.end();
  });

export async function pinnedHttpRequestWithDeps(
  afterMs: AfterMsFn,
  req: PinnedHttpRequest,
  opts: PinnedTransportOptions = {},
): Promise<PinnedHttpResponse> {
  assertByteCapCore(req.maxBytes, "egress");
  const timeoutMs = Math.min(Math.max(req.timeoutMs, 1), EGRESS_FETCH_TIMEOUT_MS);
  const { url, addresses } = await resolvePinnedAddresses(req, opts);
  let lastError: Error | null = null;
  for (const entry of addresses) {
    try {
      return await requestAtAddress(afterMs, req, url, entry.address, entry.family, timeoutMs);
    } catch (err) {
      if (err instanceof CapcliDomainError) throw err;
      lastError = err instanceof Error ? err : new Error(String(err));
      if (!CONNECT_RETRY_CODES.includes(extractErrCode(lastError) ?? "")) throw lastError;
    }
  }
  throw (
    lastError ?? createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `egress connect failed for ${url.hostname}`, culprit: "engine" })
  );
}

export interface OperatorHttpTls {
  readonly ca?: string | undefined;
  readonly cert?: string | undefined;
  readonly key?: string | undefined;
  readonly rejectUnauthorized?: boolean | undefined;
}

export interface OperatorHttpRequest extends Pick<RawHttpResponse, "headers" | "body"> {
  readonly url: string;
  readonly method: string;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly tls?: OperatorHttpTls | undefined;
  readonly redirect?: "error" | "follow" | "manual" | undefined;
  readonly maxBytes: number;
  readonly overflowMessage?: string | undefined;
}

export interface OperatorHttpResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export type OperatorHttpErrorPhase = "request" | "body";

export class OperatorHttpError extends Error {
  public override readonly name: string;
  public readonly phase: OperatorHttpErrorPhase;
  public readonly code: string | undefined;
  public override readonly cause: Error;

  public constructor(phase: OperatorHttpErrorPhase, cause: Error) {
    super(cause.message, { cause });
    this.name = cause.name;
    this.phase = phase;
    this.code = extractErrCode(cause) ?? extractErrCode(cause.cause);
    this.cause = cause;
  }
}

const operatorSignal = (req: OperatorHttpRequest): AbortSignal | undefined => {
  const timeout = req.timeoutMs === undefined ? undefined : AbortSignal.timeout(req.timeoutMs);
  if (req.signal === undefined) return timeout;
  if (timeout === undefined) return req.signal;
  return AbortSignal.any([req.signal, timeout]);
};

interface OperatorFetchTls {
  readonly ca?: string;
  readonly cert?: string;
  readonly key?: string;
  readonly rejectUnauthorized?: boolean;
}

const operatorTls = (tls: OperatorHttpTls | undefined): OperatorFetchTls | undefined =>
  tls === undefined
    ? undefined
    : {
        ...(tls.ca !== undefined ? { ca: tls.ca } : {}),
        ...(tls.cert !== undefined ? { cert: tls.cert } : {}),
        ...(tls.key !== undefined ? { key: tls.key } : {}),
        ...(tls.rejectUnauthorized !== undefined ? { rejectUnauthorized: tls.rejectUnauthorized } : {}),
      };

const operatorBody = (body: OperatorHttpRequest["body"]): string | Uint8Array<ArrayBuffer> | undefined =>
  body === undefined || typeof body === "string" ? body : new Uint8Array(body);

const readOperatorBody = async (collectCappedBytes: CollectCappedBytesFn, res: Response, req: OperatorHttpRequest): Promise<Uint8Array> => {
  const overflow = req.overflowMessage ?? `response from ${new URL(req.url).origin} exceeded ${req.maxBytes} bytes`;
  const declaredLen = Number(res.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > req.maxBytes) {
    void res.body?.cancel().catch(() => undefined);
    throw createCapcliError({ code: DiagCode.E_EGRESS_OVERFLOW, remedy: overflow });
  }
  if (res.body === null) return new Uint8Array();
  return collectCappedBytes(res.body.getReader(), req.maxBytes, overflow);
};

export async function operatorHttpRequestWithDeps(
  collectCappedBytes: CollectCappedBytesFn,
  req: OperatorHttpRequest,
): Promise<OperatorHttpResponse> {
  assertByteCapCore(req.maxBytes, "operator http");
  const signal = operatorSignal(req);
  const tls = operatorTls(req.tls);
  const requestBody = operatorBody(req.body);
  let res: Response;
  try {
    res = await fetch(req.url, {
      method: req.method,
      ...(req.headers !== undefined ? { headers: { ...req.headers } } : {}),
      ...(requestBody !== undefined ? { body: requestBody } : {}),
      redirect: req.redirect ?? "error",
      ...(signal !== undefined ? { signal } : {}),
      ...(tls !== undefined ? { tls } : {}),
    });
  } catch (err) {
    throw new OperatorHttpError("request", err instanceof Error ? err : new Error(String(err)));
  }
  let body: Uint8Array;
  try {
    body = await readOperatorBody(collectCappedBytes, res, req);
  } catch (err) {
    if (err instanceof CapcliDomainError) throw err;
    throw new OperatorHttpError("body", err instanceof Error ? err : new Error(String(err)));
  }
  const headers: Record<string, string> = {};
  res.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  return { status: res.status, ok: res.ok, headers, body };
}
