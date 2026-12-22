import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { CapcliDomainError, assertSafeEgressUrlCore, createCapcliError } from "@capcli/protocol";
import type { EgressFetchRequest, HttpTransportDeps, HttpTransportResponse } from "./engine-registry.types.js";

const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_STRIPPED_HEADERS: ReadonlySet<string> = new Set("authorization cookie x-signature x-api-key idempotency-key".split(" "));
const FORBIDDEN_REQUEST_HEADERS: ReadonlySet<string> = new Set(
  "host content-length connection proxy-authorization proxy-connection transfer-encoding te trailer upgrade".split(" "),
);
const CONNECT_RETRY_CODES: ReadonlySet<string> = new Set("ECONNREFUSED ETIMEDOUT EHOSTUNREACH ENETUNREACH EAI_AGAIN".split(" "));
export type PinnedHttpRequest = Omit<EgressFetchRequest, "body" | "maxRedirects"> & { readonly body?: Uint8Array | undefined };
export type PinnedHttpResponse = { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: Uint8Array };
export type PinnedTransportOptions = {
  readonly allowLoopback?: boolean | undefined;
  readonly lookupFn?: ((hostname: string) => Promise<readonly { readonly address: string; readonly family: number }[]>) | undefined;
};
const isLoopbackAddress = (address: string): boolean => address === "::1" || address.startsWith("127.");
const isLoopbackHost = (hostname: string): boolean =>
  hostname === "localhost" || hostname.endsWith(".localhost") || isLoopbackAddress(hostname.replace(/^\[|\]$/g, ""));
const parseLoopbackUrl = (urlStr: string, egressHosts: readonly string[] | undefined, httpsOnly: boolean): URL => {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw createCapcliError("E_IO_SSRF", "invalid egress url", "caller");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    (httpsOnly && url.protocol !== "https:") ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw createCapcliError("E_IO_SSRF", `blocked egress protocol ${url.protocol}`, "caller");
  }
  const host = url.hostname.toLowerCase();
  if (egressHosts !== undefined && !egressHosts.some((entry) => host === entry.toLowerCase() || host.endsWith(`.${entry.toLowerCase()}`))) {
    throw createCapcliError("E_IO_SSRF", `egress host ${JSON.stringify(host)} is not allowlisted`, "caller");
  }
  return url;
};
const lookupAddresses = async (
  hostname: string,
  opts: PinnedTransportOptions,
): Promise<readonly { readonly address: string; readonly family: number }[]> => {
  if (opts.lookupFn !== undefined) return opts.lookupFn(hostname);
  if (isIP(hostname) !== 0) return [{ address: hostname, family: isIP(hostname) }];
  return lookup(hostname, { all: true, verbatim: true });
};
const resolvePinnedAddresses = async (
  req: PinnedHttpRequest,
  deps: HttpTransportDeps,
  opts: PinnedTransportOptions,
): Promise<{ readonly url: URL; readonly addresses: readonly { readonly address: string; readonly family: number }[] }> => {
  const loopback = opts.allowLoopback === true && (isLoopbackHost(new URL(req.url).hostname.toLowerCase()) || opts.lookupFn !== undefined);
  const url = loopback
    ? parseLoopbackUrl(req.url, req.egressHosts, req.httpsOnly)
    : assertSafeEgressUrlCore(req.url, {
        httpsOnly: req.httpsOnly,
        ...(req.egressHosts !== undefined ? { egressHosts: req.egressHosts } : {}),
      });
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await lookupAddresses(hostname, opts);
  if (addresses.length === 0) throw createCapcliError("E_IO_UPSTREAM", `dns empty for ${hostname}`, "engine");
  for (const entry of addresses) {
    if (loopback && !isLoopbackAddress(entry.address)) {
      throw createCapcliError("E_IO_SSRF", `blocked non-loopback egress ip ${entry.address}`, "caller");
    }
    if (!loopback) deps.assertSafeIp(entry.address);
  }
  return { url, addresses };
};
const pinnedHeaders = (url: URL, headers: Readonly<Record<string, string>>, body: Uint8Array | undefined): Record<string, string> => {
  const out: Record<string, string> = Object.fromEntries(
    Object.entries(headers).filter(([name]) => !FORBIDDEN_REQUEST_HEADERS.has(name.toLowerCase())),
  );
  out["host"] = url.host;
  out["connection"] = "close";
  if (!Object.keys(out).some((name) => name.toLowerCase() === "accept-encoding")) out["accept-encoding"] = "identity";
  if (body !== undefined) out["content-length"] = String(body.byteLength);
  return out;
};
const defaultPort = (isHttps: boolean): number => (isHttps ? 443 : 80);
const requestAtAddress = (
  req: PinnedHttpRequest,
  url: URL,
  address: string,
  family: number,
  timeoutMs: number,
): Promise<PinnedHttpResponse> =>
  new Promise((resolvePromise, rejectPromise) => {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const isHttps = url.protocol === "https:";
    const requestFn = isHttps ? https.request : http.request;
    const client = requestFn(
      {
        hostname: address,
        family,
        port: url.port.length > 0 ? Number(url.port) : defaultPort(isHttps),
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
              createCapcliError(
                "E_EGRESS_OVERFLOW",
                `response from ${url.origin} exceeded ${req.maxBytes} bytes`,
                "engine",
                total,
                req.maxBytes,
              ),
            );
            return;
          }
          chunks.push(new Uint8Array(chunk));
        });
        res.on("end", () => {
          clearTimeout(timer);
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(res.headers)) {
            if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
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
    const timer = setTimeout(() => {
      client.destroy(Object.assign(new Error(`egress request timed out after ${timeoutMs}ms`), { code: "ETIMEDOUT" }));
    }, timeoutMs);
    client.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    if (req.body !== undefined && req.body.byteLength > 0) client.write(req.body);
    client.end();
  });
const errCodeOf = (err: object | null): string => (err !== null && "code" in err && typeof err.code === "string" ? err.code : "");
export async function pinnedHttpRequestAdapter(
  req: PinnedHttpRequest,
  deps: HttpTransportDeps,
  opts: PinnedTransportOptions = {},
): Promise<PinnedHttpResponse> {
  const timeoutMs = Math.min(Math.max(req.timeoutMs, 1), FETCH_TIMEOUT_MS);
  const { url, addresses } = await resolvePinnedAddresses(req, deps, opts);
  let lastError: Error | null = null;
  for (const entry of addresses) {
    try {
      return await requestAtAddress(req, url, entry.address, entry.family, timeoutMs);
    } catch (err) {
      if (err instanceof CapcliDomainError) throw err;
      lastError = err instanceof Error ? err : new Error(String(err));
      if (!CONNECT_RETRY_CODES.has(errCodeOf(lastError))) throw lastError;
    }
  }
  throw lastError ?? createCapcliError("E_IO_UPSTREAM", `egress connect failed for ${url.hostname}`, "engine");
}
const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
export const assertRedirectAllowedAdapter = (
  parsed: URL,
  next: URL,
  status: number,
  headers: Readonly<Record<string, string>>,
  body: string | undefined,
): Record<string, string> => {
  if (parsed.protocol === "https:" && next.protocol === "http:") {
    throw createCapcliError("E_IO_SSRF", "https to http redirect downgrade refused", "caller");
  }
  if (next.origin === parsed.origin) return { ...headers };
  const carriesAuth = Object.entries(headers).some(
    ([name, value]) => CROSS_ORIGIN_STRIPPED_HEADERS.has(name.toLowerCase()) && value.length > 0,
  );
  if (carriesAuth || (status !== 303 && body !== undefined && body.length > 0)) {
    throw createCapcliError("E_IO_SSRF", "cross-origin redirect carrying body or auth headers refused", "caller");
  }
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !CROSS_ORIGIN_STRIPPED_HEADERS.has(name.toLowerCase())));
};
export async function fetchWithHardenedRedirectsAdapter(
  req: EgressFetchRequest,
  deps: HttpTransportDeps,
  opts: PinnedTransportOptions = {},
): Promise<HttpTransportResponse> {
  let currUrl = req.url;
  let currMethod = req.method.toUpperCase();
  let currHeaders: Record<string, string> = { ...req.headers };
  let currBody = req.body;
  const maxRedirects = Math.min(Math.max(req.maxRedirects ?? MAX_REDIRECTS, 0), 10);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const parsed = new URL(currUrl);
    const sendBody =
      currBody !== undefined && currMethod !== "GET" && currMethod !== "HEAD" ? new TextEncoder().encode(currBody) : undefined;
    const res = await pinnedHttpRequestAdapter(
      {
        url: currUrl,
        method: currMethod,
        headers: currHeaders,
        body: sendBody,
        httpsOnly: req.httpsOnly,
        egressHosts: req.egressHosts,
        maxBytes: req.maxBytes,
        timeoutMs: req.timeoutMs,
      },
      deps,
      opts,
    );
    if (!REDIRECT_STATUSES.has(res.status)) return { status: res.status, headers: res.headers, body: decodeUtf8(res.body) };
    const loc = res.headers["location"];
    if (loc === undefined || loc.length === 0) throw createCapcliError("E_IO_SSRF", "redirect without location", "caller");
    if (hop === maxRedirects) throw createCapcliError("E_IO_SSRF", "redirect limit exceeded", "caller");
    const next = new URL(loc, parsed.toString());
    currHeaders = assertRedirectAllowedAdapter(parsed, next, res.status, currHeaders, sendBody === undefined ? undefined : currBody);
    if (res.status === 303) {
      currMethod = "GET";
      currBody = undefined;
    }
    currUrl = next.toString();
  }
  throw createCapcliError("E_IO_SSRF", "redirect limit exceeded", "caller");
}
