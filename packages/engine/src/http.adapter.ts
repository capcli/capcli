import { lookup } from "node:dns/promises";
import {
  DEFAULT_SYSTEM_LIMITS,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
  concatBytes,
  createCapcliError,
} from "@capcli/protocol";
import type { HttpTransportResponse } from "./driver.types";
import { assertSafeEgressHostCore, assertSafeIpLiteralCore } from "./io.core";

const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const MAX_RES_BYTES = DEFAULT_SYSTEM_LIMITS.max_call_egress_bytes;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const verifyResolvedHost = async (urlStr: string): Promise<URL> => {
  assertSafeEgressHostCore(urlStr);
  const u = new URL(urlStr);
  const addrs = await lookup(u.hostname, { all: true, verbatim: true });
  if (addrs.length === 0) throw createCapcliError("E_IO_UPSTREAM", `dns empty for ${u.hostname}`, "engine");
  for (const a of addrs) assertSafeIpLiteralCore(a.address);
  return u;
};
const readStreamCapped = async (
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<{ readonly text: string; readonly overflow: boolean }> => {
  if (body === null) return { text: "", overflow: false };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return { text: "", overflow: true };
    }
    chunks.push(value);
  }
  return { text: new TextDecoder().decode(concatBytes(chunks)), overflow: false };
};
const parseBindAddr = (addr: string): { readonly hostname: string; readonly port: number } => {
  const u = new URL(addr.includes("://") ? addr : addr.startsWith(":") ? `http://127.0.0.1${addr}` : `http://${addr}`);
  const port = Number(u.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid webhook addr ${addr}`);
  return { hostname: u.hostname.replace(/^\[|\]$/g, ""), port };
};

export async function executeHardenedFetchAdapter(
  url: string,
  method: string,
  headers: Readonly<Record<string, string>>,
  body?: string,
): Promise<HttpTransportResponse> {
  let currUrl = url;
  let currMethod = method.toUpperCase();
  let currHeaders: Record<string, string> = { ...headers };
  let currBody = body;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const parsed = await verifyResolvedHost(currUrl);
    const init: RequestInit = {
      method: currMethod,
      headers: currHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    };
    if (currBody !== undefined && currMethod !== "GET" && currMethod !== "HEAD") init.body = currBody;
    const res = await fetch(parsed.toString(), init);
    if (REDIRECT_STATUSES.has(res.status)) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (loc === null || hop === MAX_REDIRECTS) throw createCapcliError("E_IO_SSRF", "blocked redirect", "caller");
      const next = new URL(loc, parsed.toString());
      if (next.origin !== parsed.origin) {
        currHeaders = Object.fromEntries(Object.entries(currHeaders).filter(([k]) => k.toLowerCase() !== "authorization"));
      }
      if (res.status === 303) {
        currMethod = "GET";
        currBody = undefined;
      }
      currUrl = next.toString();
      continue;
    }
    const read = await readStreamCapped(res.body, MAX_RES_BYTES);
    if (read.overflow) throw createCapcliError("E_EGRESS_OVERFLOW", "upstream response exceeds limit", "engine");
    const resHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      resHeaders[k.toLowerCase()] = v;
    });
    return { status: res.status, headers: resHeaders, body: read.text };
  }
  throw createCapcliError("E_IO_SSRF", "redirect limit exceeded", "caller");
}

export function startBunWebhookServerAdapter(
  addr: string,
  onWebhook: (resourceId: string, input: WebhookIngressInput) => WebhookIngressResult,
  onMetrics: () => string,
): Promise<WebhookServerHandle> {
  const { hostname, port } = parseBindAddr(addr);
  const server = Bun.serve({
    hostname,
    port,
    fetch: async (req) => {
      const { pathname } = new URL(req.url);
      if (req.method === "GET" && pathname === "/metrics") {
        return new Response(onMetrics(), { status: 200, headers: { "content-type": "text/plain; version=0.0.4" } });
      }
      if (req.method === "POST" && pathname.startsWith("/webhooks/")) {
        const resourceId = pathname.slice(10);
        if (resourceId.length === 0 || resourceId.includes("/")) return new Response("bad resource", { status: 400 });
        const bodyRead = await readStreamCapped(req.body, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
        if (bodyRead.overflow) return new Response("payload too large", { status: 413 });
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        const sourceIp = headers["x-forwarded-for"]?.split(",")[0]?.trim() ?? server.requestIP(req)?.address ?? "";
        const out = onWebhook(resourceId, { headers, rawBody: bodyRead.text, sourceIp, nowMs: Date.now() });
        return Response.json(out.signalId !== undefined ? { signal_id: out.signalId } : { status: out.httpStatus }, {
          status: out.httpStatus,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return Promise.resolve({ addr: `${server.hostname}:${server.port}`, stop: () => Promise.resolve(server.stop(true)) });
}
