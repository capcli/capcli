import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { CapcliDomainError, DiagCode, assertSafeEgressUrl, createCapcliError, isLoopbackAddress, isLoopbackHost } from "@capcli/protocol";
import { afterMs, ipAddressFamily } from "@capcli/runtime";
import type { HttpTransportDeps, PinnedHttpRequest, PinnedHttpResponse, PinnedTransportOptions } from "./driver.types.js";
import {
  CONNECT_RETRY_CODES,
  EGRESS_FETCH_TIMEOUT_MS,
  defaultEgressPortCore,
  egressErrCodeOfCore,
  parseLoopbackUrlCore,
  pinnedHeadersCore,
} from "./http-egress.core.js";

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
    ? parseLoopbackUrlCore(req.url, req.egressHosts, req.httpsOnly)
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
        port: url.port.length > 0 ? Number(url.port) : defaultEgressPortCore(isHttps),
        path: `${url.pathname}${url.search}`,
        method: req.method.toUpperCase(),
        headers: pinnedHeadersCore(url, req.headers, req.body),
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
export async function pinnedHttpRequestAdapter(
  req: PinnedHttpRequest,
  deps: HttpTransportDeps,
  opts: PinnedTransportOptions = {},
): Promise<PinnedHttpResponse> {
  const timeoutMs = Math.min(Math.max(req.timeoutMs, 1), EGRESS_FETCH_TIMEOUT_MS);
  const { url, addresses } = await resolvePinnedAddresses(req, deps, opts);
  let lastError: Error | null = null;
  for (const entry of addresses) {
    try {
      return await requestAtAddress(req, url, entry.address, entry.family, timeoutMs);
    } catch (err) {
      if (err instanceof CapcliDomainError) throw err;
      lastError = err instanceof Error ? err : new Error(String(err));
      if (!CONNECT_RETRY_CODES.includes(egressErrCodeOfCore(lastError))) throw lastError;
    }
  }
  throw (
    lastError ?? createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `egress connect failed for ${url.hostname}`, culprit: "engine" })
  );
}
