import { DiagCode, type UrlParts, createCapcliError, fromEntries, objectEntries, parseUrl } from "@capcli/protocol";
import type { RedirectState } from "./driver.types.js";

export const MAX_REDIRECTS = 3;
export const MAX_REDIRECT_HOPS = 10;
export const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
const CROSS_ORIGIN_STRIPPED_HEADERS: readonly string[] = "authorization cookie x-signature x-api-key idempotency-key".split(" ");

/**
 * Redirect policy only: DNS pinning, IP validation, and transport live in
 * runtime pinnedHttpRequest. Cross-origin redirects carrying auth or a body
 * are refused outright; https->http downgrade is refused.
 */
export function assertRedirectAllowedCore(
  parsed: UrlParts,
  next: UrlParts,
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
  readonly parsed: UrlParts;
  readonly loc: string;
  readonly status: number;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}): RedirectState {
  const { parsed, loc, status, method, headers, body } = input;
  const next = parseUrl(loc, parsed.href);
  const dropBody = status === 303 || ((status === 301 || status === 302) && method === "POST");
  const nextHeaders = assertRedirectAllowedCore(parsed, next, status, headers, dropBody ? undefined : body);
  if (!dropBody) return { url: next.href, method, headers: nextHeaders, body };
  for (const name of Object.keys(nextHeaders)) {
    if (["content-type", "content-length"].includes(name.toLowerCase())) delete nextHeaders[name];
  }
  return { url: next.href, method: "GET", headers: nextHeaders, body: undefined };
}
