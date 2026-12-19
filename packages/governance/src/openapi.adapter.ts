import { lookup } from "node:dns/promises";
import { concatBytes, createCapcliError } from "@capcli/protocol";
import { assertOpenApiSsrfSafeCore, isBlockedIpCore } from "./openapi.core";

const MAX_REDIRECTS = 3;
const MAX_OPENAPI_BYTES = 2_097_152;
const FETCH_TIMEOUT_MS = 10_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function assertHostDnsSafe(urlStr: string): Promise<void> {
  assertOpenApiSsrfSafeCore(urlStr);
  const host = new URL(urlStr).hostname.replace(/^\[|\]$/g, "");
  const addrs = await lookup(host, { all: true });
  if (addrs.length === 0 || addrs.some((a) => isBlockedIpCore(a.address))) {
    throw createCapcliError("E_IO_SSRF", `OpenAPI host ${host} resolved to blocked IP`, "caller");
  }
}

export async function fetchOpenApiTextAdapter(sourceUrl: string): Promise<string> {
  let current = sourceUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertHostDnsSafe(current);
    const res = await fetch(current, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      await res.body?.cancel();
      const loc = res.headers.get("location");
      if (loc === null || hop === MAX_REDIRECTS) throw createCapcliError("E_IO_SSRF", `blocked OpenAPI redirect from ${current}`, "caller");
      current = new URL(loc, current).href;
      continue;
    }
    if (!res.ok) throw createCapcliError("E_IO_UPSTREAM", `OpenAPI fetch ${current} returned HTTP ${res.status}`, "engine");
    const len = Number(res.headers.get("content-length"));
    if (Number.isFinite(len) && len > MAX_OPENAPI_BYTES)
      throw createCapcliError("E_EGRESS_OVERFLOW", "OpenAPI response exceeds 2MB", "caller", len, MAX_OPENAPI_BYTES);
    if (res.body === null) {
      const text = await res.text();
      const size = new TextEncoder().encode(text).byteLength;
      if (size > MAX_OPENAPI_BYTES)
        throw createCapcliError("E_EGRESS_OVERFLOW", "OpenAPI response exceeds 2MB", "caller", size, MAX_OPENAPI_BYTES);
      return text;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_OPENAPI_BYTES) {
        await reader.cancel();
        throw createCapcliError("E_EGRESS_OVERFLOW", "OpenAPI response exceeds 2MB", "caller", total, MAX_OPENAPI_BYTES);
      }
      chunks.push(value);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(concatBytes(chunks));
  }
  throw createCapcliError("E_IO_SSRF", "OpenAPI redirect limit exceeded", "caller");
}
