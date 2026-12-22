import { createCapcliError } from "@capcli/protocol";
import type {
  EgressFetchRequest,
  HttpTransportDeps,
  HttpTransportResponse,
  PinnedTransportOptions,
  RedirectState,
} from "./engine-registry.types.js";
import { pinnedHttpRequestAdapter } from "./http-egress.adapter.js";

const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
const CROSS_ORIGIN_STRIPPED_HEADERS: readonly string[] = "authorization cookie x-signature x-api-key idempotency-key".split(" ");

const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
export const assertRedirectAllowedAdapter = (
  parsed: URL,
  next: URL,
  status: number,
  headers: Readonly<Record<string, string>>,
  body: string | undefined,
): Record<string, string> => {
  if (parsed.protocol === "https:" && next.protocol === "http:")
    throw createCapcliError("E_IO_SSRF", "https to http redirect downgrade refused", "caller");
  if (next.origin === parsed.origin) return { ...headers };
  const carriesAuth = Object.entries(headers).some(
    ([name, value]) => CROSS_ORIGIN_STRIPPED_HEADERS.includes(name.toLowerCase()) && value.length > 0,
  );
  if (carriesAuth || (status !== 303 && body !== undefined && body.length > 0))
    throw createCapcliError("E_IO_SSRF", "cross-origin redirect carrying body or auth headers refused", "caller");
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !CROSS_ORIGIN_STRIPPED_HEADERS.includes(name.toLowerCase())));
};
const nextRedirectState = (
  parsed: URL,
  loc: string,
  status: number,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
): RedirectState => {
  const next = new URL(loc, parsed.toString());
  const dropBody = status === 303 || ((status === 301 || status === 302) && method === "POST");
  const nextHeaders = assertRedirectAllowedAdapter(parsed, next, status, headers, dropBody ? undefined : body);
  if (!dropBody) return { url: next.toString(), method, headers: nextHeaders, body };
  for (const name of Object.keys(nextHeaders)) {
    if (["content-type", "content-length"].includes(name.toLowerCase())) delete nextHeaders[name];
  }
  return { url: next.toString(), method: "GET", headers: nextHeaders, body: undefined };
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
    if (!REDIRECT_STATUSES.includes(res.status)) return { status: res.status, headers: res.headers, body: decodeUtf8(res.body) };
    const loc = res.headers["location"];
    if (loc === undefined || loc.length === 0) throw createCapcliError("E_IO_SSRF", "redirect without location", "caller");
    if (hop === maxRedirects) throw createCapcliError("E_IO_SSRF", "redirect limit exceeded", "caller");
    const nextState = nextRedirectState(parsed, loc, res.status, currMethod, currHeaders, sendBody === undefined ? undefined : currBody);
    currUrl = nextState.url;
    currMethod = nextState.method;
    currHeaders = nextState.headers;
    currBody = nextState.body;
  }
  throw createCapcliError("E_IO_SSRF", "redirect limit exceeded", "caller");
}
