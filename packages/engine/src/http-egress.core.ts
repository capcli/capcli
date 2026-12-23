import { DiagCode, createCapcliError, fromEntries, objectEntries } from "@capcli/protocol";
import type { RedirectState } from "./driver.types.js";

export const EGRESS_FETCH_TIMEOUT_MS = 15_000;
export const MAX_REDIRECTS = 3;
export const MAX_REDIRECT_HOPS = 10;
export const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
const CROSS_ORIGIN_STRIPPED_HEADERS: readonly string[] = "authorization cookie x-signature x-api-key idempotency-key".split(" ");
const FORBIDDEN_REQUEST_HEADERS: readonly string[] =
  "host content-length connection proxy-authorization proxy-connection transfer-encoding te trailer upgrade".split(" ");
export const CONNECT_RETRY_CODES: readonly string[] = "ECONNREFUSED ETIMEDOUT EHOSTUNREACH ENETUNREACH EAI_AGAIN".split(" ");

export function parseLoopbackUrlCore(urlStr: string, egressHosts: readonly string[] | undefined, httpsOnly: boolean): URL {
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

export function pinnedHeadersCore(
  url: URL,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array | undefined,
): Record<string, string> {
  const out: Record<string, string> = fromEntries(
    objectEntries(headers).filter(([name]) => !FORBIDDEN_REQUEST_HEADERS.includes(name.toLowerCase())),
  );
  out["host"] = url.host;
  out["connection"] = "close";
  if (!Object.keys(out).some((name) => name.toLowerCase() === "accept-encoding")) out["accept-encoding"] = "identity";
  if (body !== undefined) out["content-length"] = String(body.byteLength);
  return out;
}

export const defaultEgressPortCore = (isHttps: boolean): number => (isHttps ? 443 : 80);

export const egressErrCodeOfCore = (err: object | null): string =>
  err !== null && "code" in err && typeof err.code === "string" ? err.code : "";

export function assertRedirectAllowedCore(
  parsed: URL,
  next: URL,
  status: number,
  headers: Readonly<Record<string, string>>,
  body: string | undefined,
): Record<string, string> {
  if (parsed.protocol === "https:" && next.protocol === "http:")
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "https to http redirect downgrade refused", culprit: "caller" });
  if (next.origin === parsed.origin) return { ...headers };
  const carriesAuth = objectEntries(headers).some(
    ([name, value]) => CROSS_ORIGIN_STRIPPED_HEADERS.includes(name.toLowerCase()) && value.length > 0,
  );
  if (carriesAuth || (status !== 303 && body !== undefined && body.length > 0))
    throw createCapcliError({
      code: DiagCode.E_IO_SSRF,
      remedy: "cross-origin redirect carrying body or auth headers refused",
      culprit: "caller",
    });
  return fromEntries(objectEntries(headers).filter(([name]) => !CROSS_ORIGIN_STRIPPED_HEADERS.includes(name.toLowerCase())));
}

export function nextRedirectStateCore(input: {
  readonly parsed: URL;
  readonly loc: string;
  readonly status: number;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}): RedirectState {
  const { parsed, loc, status, method, headers, body } = input;
  const next = new URL(loc, parsed.toString());
  const dropBody = status === 303 || ((status === 301 || status === 302) && method === "POST");
  const nextHeaders = assertRedirectAllowedCore(parsed, next, status, headers, dropBody ? undefined : body);
  if (!dropBody) return { url: next.toString(), method, headers: nextHeaders, body };
  for (const name of Object.keys(nextHeaders)) {
    if (["content-type", "content-length"].includes(name.toLowerCase())) delete nextHeaders[name];
  }
  return { url: next.toString(), method: "GET", headers: nextHeaders, body: undefined };
}
