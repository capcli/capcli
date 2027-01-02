import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import {
  CapcliDomainError,
  DiagCode,
  type TlsConfig,
  type UrlLike,
  assertByteCapCore,
  assertSafeEgressUrl,
  createCapcliError,
  extractErrCode,
  fromEntries,
  isBlockedIp,
  isLoopbackAddress,
  isLoopbackHost,
  objectEntries,
  utf8Bytes,
} from "@capcli/protocol";
import { type TimerHandle, afterMs } from "./process.adapter.js";

interface HttpRequestBase {
  readonly url: string;
  readonly method: string;
  readonly max_bytes: number;
  readonly signal?: AbortSignal | undefined;
  readonly tls?: TlsConfig | undefined;
  readonly redirect?: "error" | "follow" | "manual" | undefined;
  readonly max_redirects?: number | undefined;
}

export interface PinnedHttpRequest extends HttpRequestBase {
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | undefined;
  readonly https_only: boolean;
  readonly egress_hosts?: readonly string[] | undefined;
  readonly timeout_ms: number;
}

export interface PinnedHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export interface PinnedTransportOptions {
  readonly allow_loopback?: boolean | undefined;
  readonly lookup_fn?: ((hostname: string) => Promise<readonly { readonly address: string; readonly family: number }[]>) | undefined;
  readonly authorize_hop?: ((url: string, hop: number) => Promise<void>) | undefined;
  readonly timeout_scope?: "total" | "hop" | undefined;
}

export interface OperatorHttpRequest extends HttpRequestBase {
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: string | Uint8Array | undefined;
  readonly timeout_ms?: number | undefined;
  readonly overflow_message?: string | undefined;
}

export interface OperatorHttpResponse extends PinnedHttpResponse {
  readonly ok: boolean;
}

type HttpErrorPhase = "request" | "body";
type HttpPolicy = "egress" | "operator";

export class OperatorHttpError extends Error {
  public override readonly name: string;
  public readonly phase: HttpErrorPhase;
  public readonly code: string | undefined;
  public override readonly cause: Error;

  public constructor(phase: HttpErrorPhase, cause: Error) {
    super(cause.message, { cause });
    this.name = cause.name;
    this.phase = phase;
    this.code = extractErrCode(cause) ?? extractErrCode(cause.cause);
    this.cause = cause;
  }
}

const EGRESS_TIMEOUT_CAP_MS = 15_000;
const OPERATOR_MAX_REDIRECT_HOPS = 20;
const EGRESS_DEFAULT_MAX_REDIRECTS = 3;
const EGRESS_MAX_REDIRECT_HOPS = 10;
const CROSS_ORIGIN_STRIPPED_HEADERS: readonly string[] = "authorization cookie x-signature x-api-key idempotency-key".split(" ");
const CONNECT_RETRY_CODES: readonly string[] = "ECONNREFUSED ETIMEDOUT EHOSTUNREACH ENETUNREACH EAI_AGAIN".split(" ");
const FORBIDDEN_REQUEST_HEADERS: readonly string[] =
  "host content-length connection proxy-authorization proxy-connection transfer-encoding te trailer upgrade".split(" ");
const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];

type CoreHttpRequest = Omit<OperatorHttpRequest, "headers" | "body" | "timeout_ms" | "redirect" | "max_redirects"> & {
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | undefined;
  readonly timeout_ms: number | undefined;
  readonly redirect: "error" | "follow" | "manual";
  readonly max_redirects: number;
  readonly policy: HttpPolicy;
  readonly https_only: boolean;
  readonly egress_hosts: readonly string[] | undefined;
  readonly transport: PinnedTransportOptions;
};

const mapHttpError = (err: unknown, phase: HttpErrorPhase, policy: HttpPolicy): Error => {
  if (err instanceof CapcliDomainError || err instanceof OperatorHttpError) return err;
  const cause = err instanceof Error ? err : new Error(String(err));
  return policy === "operator" ? new OperatorHttpError(phase, cause) : cause;
};

const namedError = (name: string, message: string, code?: string): Error => {
  const err = new Error(message);
  err.name = name;
  if (code !== undefined) Object.assign(err, { code });
  return err;
};

const abortCause = (signal: AbortSignal): Error => {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : namedError("AbortError", "The operation was aborted");
};

const throwIfAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted === true) throw abortCause(signal);
};

function parseOperatorUrl(urlStr: string): URL {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new TypeError(`invalid url ${JSON.stringify(urlStr)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new TypeError(`unsupported protocol ${url.protocol}`);
  return url;
}

const isLoopbackEgress = (req: CoreHttpRequest): boolean =>
  req.policy === "egress" &&
  req.transport.allow_loopback === true &&
  (isLoopbackHost(new URL(req.url).hostname.toLowerCase()) || req.transport.lookup_fn !== undefined);

function parseEgressUrl(req: CoreHttpRequest): UrlLike {
  if (!isLoopbackEgress(req))
    return assertSafeEgressUrl(req.url, {
      https_only: req.https_only,
      ...(req.egress_hosts !== undefined ? { egress_hosts: req.egress_hosts } : {}),
    });
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "invalid egress url", culprit: "caller" });
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    (req.https_only && url.protocol !== "https:") ||
    url.username.length > 0 ||
    url.password.length > 0
  )
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `blocked egress protocol ${url.protocol}`, culprit: "caller" });
  const host = url.hostname.toLowerCase();
  if (
    req.egress_hosts !== undefined &&
    !req.egress_hosts.some((entry) => host === entry.toLowerCase() || host.endsWith(`.${entry.toLowerCase()}`))
  )
    throw createCapcliError({
      code: DiagCode.E_IO_SSRF,
      remedy: `egress host ${JSON.stringify(host)} is not allowlisted`,
      culprit: "caller",
    });
  return url;
}

function requestHeaders(req: CoreHttpRequest, url: UrlLike): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!FORBIDDEN_REQUEST_HEADERS.includes(name.toLowerCase())) out[name] = value;
  }
  if (req.policy === "operator" && url.username.length > 0 && !Object.keys(out).some((name) => name.toLowerCase() === "authorization"))
    out["authorization"] =
      `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`, "utf8").toString("base64")}`;
  out["host"] = url.host;
  out["connection"] = "close";
  if (!Object.keys(out).some((name) => name.toLowerCase() === "accept-encoding")) out["accept-encoding"] = "identity";
  if (req.body !== undefined) out["content-length"] = String(req.body.byteLength);
  return out;
}

interface ResolvedTarget {
  readonly url: UrlLike;
  readonly addresses: readonly { readonly address: string; readonly family: number }[];
}

async function resolveTarget(req: CoreHttpRequest): Promise<ResolvedTarget> {
  const url = req.policy === "operator" ? parseOperatorUrl(req.url) : parseEgressUrl(req);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  const addresses =
    req.transport.lookup_fn !== undefined
      ? await req.transport.lookup_fn(hostname)
      : family !== 0
        ? [{ address: hostname, family }]
        : await lookup(hostname, { all: true, verbatim: true });
  throwIfAborted(req.signal);
  if (addresses.length === 0)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `dns empty for ${hostname}`, culprit: "engine" });
  if (req.policy === "egress") {
    const loopback = isLoopbackEgress(req);
    for (const entry of addresses) {
      if (loopback && !isLoopbackAddress(entry.address))
        throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `blocked non-loopback egress ip ${entry.address}`, culprit: "caller" });
      if (!loopback && isBlockedIp(entry.address))
        throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `blocked egress ip ${entry.address}`, culprit: "caller" });
    }
  }
  return { url, addresses };
}

const overflowError = (req: CoreHttpRequest, url: UrlLike, measured: number): Error =>
  createCapcliError({
    code: DiagCode.E_EGRESS_OVERFLOW,
    remedy: req.overflow_message ?? `response from ${url.origin} exceeded ${req.max_bytes} bytes`,
    culprit: "engine",
    measured,
    ceiling: req.max_bytes,
  });

function requestAtAddress(
  req: CoreHttpRequest,
  url: UrlLike,
  address: string,
  family: number,
  deadlineMs: number | undefined,
): Promise<PinnedHttpResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const isHttps = url.protocol === "https:";
    const requestFn = isHttps ? https.request : http.request;
    let phase: HttpErrorPhase = "request";
    let settled = false;
    let timer: TimerHandle | undefined;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      timer?.cancel();
      if (req.signal !== undefined) req.signal.removeEventListener("abort", onAbort);
      settle();
    };
    const fail = (err: unknown): void => finish(() => rejectPromise(mapHttpError(err, phase, req.policy)));
    const client = requestFn(
      {
        hostname: address,
        family,
        port: url.port.length > 0 ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: req.method.toUpperCase(),
        headers: requestHeaders(req, url),
        setHost: false,
        agent: false,
        ...(isHttps
          ? {
              servername: isIP(hostname) === 0 ? hostname : undefined,
              rejectUnauthorized: req.tls?.reject_unauthorized ?? true,
              ...(req.tls?.ca !== undefined ? { ca: req.tls.ca } : {}),
              ...(req.tls?.cert !== undefined ? { cert: req.tls.cert } : {}),
              ...(req.tls?.key !== undefined ? { key: req.tls.key } : {}),
            }
          : {}),
      },
      (res) => {
        phase = "body";
        const headers: Record<string, string> = {};
        for (const name of Object.keys(res.headers)) {
          const value = res.headers[name];
          if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
        }
        const declared = Number(headers["content-length"]);
        if (Number.isSafeInteger(declared) && declared > req.max_bytes) {
          client.destroy();
          fail(overflowError(req, url, declared));
          return;
        }
        const chunks: Uint8Array[] = [];
        let total = 0;
        res.on("data", (chunk: Uint8Array) => {
          total += chunk.byteLength;
          if (total > req.max_bytes) {
            client.destroy();
            fail(overflowError(req, url, total));
            return;
          }
          chunks.push(new Uint8Array(chunk));
        });
        res.on("end", () => {
          const body = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            body.set(chunk, offset);
            offset += chunk.byteLength;
          }
          finish(() => resolvePromise({ status: res.statusCode ?? 0, headers, body }));
        });
        res.on("error", fail);
      },
    );
    const onAbort = (): void => {
      if (req.signal !== undefined) client.destroy(abortCause(req.signal));
    };
    if (req.signal !== undefined) {
      if (req.signal.aborted) client.destroy(abortCause(req.signal));
      else req.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (deadlineMs !== undefined) {
      timer = afterMs(Math.max(0, deadlineMs - Date.now()), () => {
        const timeout_ms = req.timeout_ms ?? 0;
        client.destroy(
          req.policy === "operator"
            ? namedError("TimeoutError", `operator http request timed out after ${timeout_ms}ms`)
            : Object.assign(new Error(`egress request timed out after ${timeout_ms}ms`), { code: "ETIMEDOUT" }),
        );
      });
    }
    client.on("error", fail);
    if (req.body !== undefined && req.body.byteLength > 0) client.write(req.body);
    client.end();
  });
}

async function executeOnce(req: CoreHttpRequest, deadlineMs: number | undefined): Promise<PinnedHttpResponse> {
  throwIfAborted(req.signal);
  const { url, addresses } = await resolveTarget(req);
  let lastError: Error | null = null;
  for (const entry of addresses) {
    try {
      return await requestAtAddress(req, url, entry.address, entry.family, deadlineMs);
    } catch (err) {
      if (err instanceof CapcliDomainError) throw err;
      const mapped = err instanceof Error ? err : new Error(String(err));
      lastError = mapped;
      const cause = mapped instanceof OperatorHttpError ? mapped.cause : mapped;
      const retryable =
        CONNECT_RETRY_CODES.includes(extractErrCode(cause) ?? "") &&
        cause.name !== "TimeoutError" &&
        cause.name !== "AbortError" &&
        req.signal?.aborted !== true;
      if (!retryable) throw mapped;
    }
  }
  throw (
    lastError ??
    mapHttpError(
      createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `egress connect failed for ${url.hostname}`, culprit: "engine" }),
      "request",
      req.policy,
    )
  );
}

const ssrfRedirectError = (remedy: string): Error => createCapcliError({ code: DiagCode.E_IO_SSRF, remedy, culprit: "caller" });

const egressRedirectRequest = (req: CoreHttpRequest, res: PinnedHttpResponse, nextUrl: URL, fromUrl: URL): CoreHttpRequest => {
  if (fromUrl.protocol === "https:" && nextUrl.protocol === "http:") throw ssrfRedirectError("https to http redirect downgrade refused");
  const method = req.method.toUpperCase();
  const dropBody = res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST");
  const body = dropBody ? undefined : req.body;
  let headers: Record<string, string> = { ...req.headers };
  if (nextUrl.origin !== fromUrl.origin) {
    const carriesAuth = objectEntries(headers).some(
      ([name, value]) => CROSS_ORIGIN_STRIPPED_HEADERS.includes(name.toLowerCase()) && value.length > 0,
    );
    if (carriesAuth || (body !== undefined && body.byteLength > 0))
      throw ssrfRedirectError("cross-origin redirect carrying body or auth headers refused");
    headers = fromEntries(objectEntries(headers).filter(([name]) => !CROSS_ORIGIN_STRIPPED_HEADERS.includes(name.toLowerCase())));
  }
  if (dropBody)
    headers = fromEntries(
      objectEntries(headers).filter(([name]) => name.toLowerCase() !== "content-type" && name.toLowerCase() !== "content-length"),
    );
  return { ...req, url: nextUrl.href, method: dropBody ? "GET" : req.method, headers, body };
};

const redirectRequest = (req: CoreHttpRequest, res: PinnedHttpResponse, location: string): CoreHttpRequest => {
  const nextUrl = new URL(location, req.url);
  const fromUrl = new URL(req.url);
  if (req.policy === "egress") return egressRedirectRequest(req, res, nextUrl, fromUrl);
  const method = req.method.toUpperCase();
  const dropBody = res.status === 303 ? method !== "HEAD" : (res.status === 301 || res.status === 302) && method === "POST";
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (dropBody && (lower === "content-length" || lower === "content-type")) continue;
    if (lower === "authorization" && nextUrl.origin !== fromUrl.origin) continue;
    headers[name] = value;
  }
  return { ...req, url: nextUrl.toString(), method: dropBody ? "GET" : req.method, headers, body: dropBody ? undefined : req.body };
};

function resolveMaxRedirects(policy: HttpPolicy, raw: number | undefined): number {
  if (policy === "operator") {
    const clamped = Math.min(Math.max(raw ?? OPERATOR_MAX_REDIRECT_HOPS, 0), OPERATOR_MAX_REDIRECT_HOPS);
    if (!Number.isInteger(clamped)) throw new TypeError(`max_redirects must be an integer, got ${raw}`);
    return clamped;
  }
  const clamped = Math.min(Math.max(raw ?? EGRESS_DEFAULT_MAX_REDIRECTS, 0), EGRESS_MAX_REDIRECT_HOPS);
  if (!Number.isInteger(clamped))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `egress max_redirects must be an integer, got ${raw}`,
      culprit: "caller",
    });
  return clamped;
}

async function executeHttp(req: CoreHttpRequest): Promise<PinnedHttpResponse> {
  const totalDeadlineMs = req.timeout_ms === undefined ? undefined : Date.now() + req.timeout_ms;
  let current = req;
  for (let hop = 0; ; hop += 1) {
    if (current.transport.authorize_hop !== undefined) {
      new URL(current.url);
      await current.transport.authorize_hop(current.url, hop);
    }
    const deadlineMs =
      current.transport.timeout_scope === "hop" && current.timeout_ms !== undefined ? Date.now() + current.timeout_ms : totalDeadlineMs;
    const res = await executeOnce(current, deadlineMs);
    if (!REDIRECT_STATUSES.includes(res.status) || current.redirect === "manual") return res;
    const location = res.headers["location"];
    if (current.redirect === "error")
      throw mapHttpError(namedError("Error", `unexpected redirect ${res.status}`, "UnexpectedRedirect"), "request", req.policy);
    if (location === undefined || location.length === 0) {
      if (req.policy === "egress") throw ssrfRedirectError("redirect without location");
      return res;
    }
    if (hop >= current.max_redirects) {
      if (req.policy === "egress") throw ssrfRedirectError("redirect limit exceeded");
      throw mapHttpError(namedError("Error", "redirect limit exceeded", "TooManyRedirects"), "request", req.policy);
    }
    current = redirectRequest(current, res, location);
  }
}

export async function pinnedHttpRequest(req: PinnedHttpRequest, opts: PinnedTransportOptions = {}): Promise<PinnedHttpResponse> {
  assertByteCapCore(req.max_bytes, "egress");
  return executeHttp({
    url: req.url,
    method: req.method,
    headers: req.headers,
    body: req.body,
    max_bytes: req.max_bytes,
    overflow_message: undefined,
    timeout_ms: Math.min(Math.max(req.timeout_ms, 1), EGRESS_TIMEOUT_CAP_MS),
    signal: req.signal,
    tls: req.tls,
    redirect: req.redirect ?? "manual",
    max_redirects: resolveMaxRedirects("egress", req.max_redirects),
    policy: "egress",
    https_only: req.https_only,
    egress_hosts: req.egress_hosts,
    transport: opts,
  });
}

export async function operatorHttpRequest(req: OperatorHttpRequest): Promise<OperatorHttpResponse> {
  assertByteCapCore(req.max_bytes, "operator http");
  try {
    const res = await executeHttp({
      url: req.url,
      method: req.method,
      headers: req.headers ?? {},
      body: req.body === undefined ? undefined : typeof req.body === "string" ? utf8Bytes(req.body) : req.body,
      max_bytes: req.max_bytes,
      overflow_message: req.overflow_message,
      timeout_ms: req.timeout_ms,
      signal: req.signal,
      tls: req.tls,
      redirect: req.redirect ?? "error",
      max_redirects: resolveMaxRedirects("operator", req.max_redirects),
      policy: "operator",
      https_only: false,
      egress_hosts: undefined,
      transport: {},
    });
    return { status: res.status, ok: res.status >= 200 && res.status < 300, headers: res.headers, body: res.body };
  } catch (err) {
    throw mapHttpError(err, "request", "operator");
  }
}
