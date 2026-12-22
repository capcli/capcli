import { lookup } from "node:dns/promises";
import {
  CapcliDomainError,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
  assertSafeEgressUrlCore,
  createCapcliError,
  parseBindAddrCore,
} from "@capcli/protocol";
import type {
  EgressFetchRequest,
  HttpTransportDeps,
  HttpTransportResponse,
  ReadCappedStreamFn,
  WebhookServerDeps,
} from "./engine-registry.types.js";

const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_STRIPPED_HEADERS: ReadonlySet<string> = new Set(["authorization", "x-signature"]);

const verifyResolvedHost = async (
  urlStr: string,
  httpsOnly: boolean,
  assertSafeIp: HttpTransportDeps["assertSafeIp"],
  egressHosts?: readonly string[],
): Promise<URL> => {
  const parsed = assertSafeEgressUrlCore(urlStr, { httpsOnly, ...(egressHosts !== undefined ? { egressHosts } : {}) });
  const addrs = await lookup(parsed.hostname, { all: true, verbatim: true });
  if (addrs.length === 0) throw createCapcliError("E_IO_UPSTREAM", `dns empty for ${parsed.hostname}`, "engine");
  for (const a of addrs) assertSafeIp(a.address);
  return parsed;
};

const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

const fetchOnce = async (
  url: string,
  init: RequestInit,
  maxBytes: number,
  readCappedStream: ReadCappedStreamFn,
): Promise<{ readonly status: number; readonly headers: Record<string, string>; readonly body: string }> => {
  const res = await fetch(url, { ...init, redirect: "manual" });
  const resHeaders: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    resHeaders[k.toLowerCase()] = v;
  });
  const bytes = await readCappedStream(res.body, maxBytes, `response from ${url}`);
  return { status: res.status, headers: resHeaders, body: decodeUtf8(bytes) };
};

export async function fetchWithHardenedRedirectsAdapter(req: EgressFetchRequest, deps: HttpTransportDeps): Promise<HttpTransportResponse> {
  let currUrl = req.url;
  let currMethod = req.method.toUpperCase();
  let currHeaders: Record<string, string> = { ...req.headers };
  let currBody = req.body;
  const maxRedirects = req.maxRedirects ?? MAX_REDIRECTS;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const parsed = await verifyResolvedHost(currUrl, req.httpsOnly, deps.assertSafeIp, req.egressHosts);
    const init: RequestInit = {
      method: currMethod,
      headers: currHeaders,
      signal: AbortSignal.timeout(Math.min(req.timeoutMs, FETCH_TIMEOUT_MS)),
    };
    if (currBody !== undefined && currMethod !== "GET" && currMethod !== "HEAD") init.body = currBody;
    const res = await fetchOnce(parsed.toString(), init, req.maxBytes, deps.readCappedStream);
    if (REDIRECT_STATUSES.has(res.status)) {
      const loc = res.headers["location"];
      if (loc === undefined || loc.length === 0) throw createCapcliError("E_IO_SSRF", "redirect without location", "caller");
      if (hop === maxRedirects) throw createCapcliError("E_IO_SSRF", "redirect limit exceeded", "caller");
      const next = new URL(loc, parsed.toString());
      if (next.origin !== parsed.origin) {
        currHeaders = Object.fromEntries(Object.entries(currHeaders).filter(([k]) => !CROSS_ORIGIN_STRIPPED_HEADERS.has(k.toLowerCase())));
      }
      if (res.status === 303) {
        currMethod = "GET";
        currBody = undefined;
      }
      currUrl = next.toString();
      continue;
    }
    return res;
  }
  throw createCapcliError("E_IO_SSRF", "redirect limit exceeded", "caller");
}

export function startBunWebhookServerAdapter(
  addr: string,
  onWebhook: (resourceId: string, input: WebhookIngressInput) => Promise<WebhookIngressResult>,
  onMetrics: () => string,
  getMaxWebhookBytes: () => number,
  deps: WebhookServerDeps,
): Promise<WebhookServerHandle> {
  const { hostname, port } = parseBindAddrCore(addr, { allowZeroPort: true });
  const server = Bun.serve({
    hostname,
    port,
    fetch: async (req) => {
      const { pathname } = new URL(req.url);
      if (req.method === "GET" && pathname === "/metrics") {
        return new Response(onMetrics(), { status: 200, headers: { "content-type": "text/plain; version=0.0.4" } });
      }
      if (req.method === "POST" && pathname.startsWith("/webhooks/")) {
        const resourceId = pathname.slice("/webhooks/".length);
        if (resourceId.length === 0 || resourceId.includes("/")) return new Response("bad resource", { status: 400 });
        let bytes: Uint8Array;
        try {
          bytes = await deps.readCappedStream(req.body, getMaxWebhookBytes(), "webhook payload");
        } catch (err) {
          if (err instanceof CapcliDomainError && err.diagnostic.code === "E_EGRESS_OVERFLOW") {
            return new Response("payload too large", { status: 413 });
          }
          throw err;
        }
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        const input: WebhookIngressInput = { headers, rawBody: decodeUtf8(bytes), nowMs: deps.nowMs() };
        const out = await onWebhook(resourceId, input);
        return Response.json(
          out.signalId !== undefined ? { signal_id: out.signalId, deduplicated: out.deduplicated ?? false } : { status: out.httpStatus },
          {
            status: out.httpStatus,
          },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  return Promise.resolve({ addr: `${server.hostname}:${server.port}`, stop: () => Promise.resolve(server.stop(true)) });
}
