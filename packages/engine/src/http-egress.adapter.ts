import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import {
  CapcliDomainError,
  DiagCode,
  assertSafeEgressUrl,
  createCapcliError,
  fromEntries,
  isArrayOf,
  isLoopbackAddress,
  isLoopbackHost,
  objectEntries,
} from "@capcli/protocol";
import { afterMs, ipAddressFamily } from "@capcli/runtime";
import type { HttpTransportDeps, PinnedHttpRequest, PinnedHttpResponse, PinnedTransportOptions } from "./driver.types.js";

const FETCH_TIMEOUT_MS = 15_000;
const FORBIDDEN_REQUEST_HEADERS: ReadonlySet<string> = new Set(
  "host content-length connection proxy-authorization proxy-connection transfer-encoding te trailer upgrade".split(" "),
);
const CONNECT_RETRY_CODES: ReadonlySet<string> = new Set("ECONNREFUSED ETIMEDOUT EHOSTUNREACH ENETUNREACH EAI_AGAIN".split(" "));
const parseLoopbackUrl = (urlStr: string, egressHosts: readonly string[] | undefined, httpsOnly: boolean): URL => {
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
};
const lookupAddresses = async (
  hostname: string,
  opts: PinnedTransportOptions,
): Promise<readonly { readonly address: string; readonly family: number }[]> => {
  if (opts.lookupFn !== undefined) return opts.lookupFn(hostname);
  if (ipAddressFamily(hostname) !== 0) return [{ address: hostname, family: ipAddressFamily(hostname) }];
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
    if (!loopback) deps.assertSafeIp(entry.address);
  }
  return { url, addresses };
};
const pinnedHeaders = (url: URL, headers: Readonly<Record<string, string>>, body: Uint8Array | undefined): Record<string, string> => {
  const out: Record<string, string> = fromEntries(
    objectEntries(headers).filter(([name]) => !FORBIDDEN_REQUEST_HEADERS.has(name.toLowerCase())),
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
        ...(isHttps ? { servername: ipAddressFamily(hostname) === 0 ? hostname : undefined, rejectUnauthorized: true } : {}),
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
          for (const [name, value] of objectEntries(res.headers)) {
            if (value !== undefined) headers[name.toLowerCase()] = isArrayOf(value) ? value.join(", ") : value;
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
  throw (
    lastError ?? createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `egress connect failed for ${url.hostname}`, culprit: "engine" })
  );
}
