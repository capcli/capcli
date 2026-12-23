import { DiagCode, createCapcliError, decodeUtf8, fromEntries, objectEntries, utf8Bytes } from "@capcli/protocol";
import { readCappedStream } from "@capcli/runtime";
import type {
  EgressFetchRequest,
  HttpTransportDeps,
  HttpTransportResponse,
  PinnedTransportOptions,
  RedirectState,
} from "./driver.types.js";
import { pinnedHttpRequestAdapter } from "./http-egress.adapter.js";
import { assertSafeIpLiteralCore } from "./io.core.js";

const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
const CROSS_ORIGIN_STRIPPED_HEADERS: readonly string[] = "authorization cookie x-signature x-api-key idempotency-key".split(" ");

export const assertRedirectAllowed = (
  parsed: URL,
  next: URL,
  status: number,
  headers: Readonly<Record<string, string>>,
  body: string | undefined,
): Record<string, string> => {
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
};
const nextRedirectState = (input: {
  readonly parsed: URL;
  readonly loc: string;
  readonly status: number;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}): RedirectState => {
  const { parsed, loc, status, method, headers, body } = input;
  const next = new URL(loc, parsed.toString());
  const dropBody = status === 303 || ((status === 301 || status === 302) && method === "POST");
  const nextHeaders = assertRedirectAllowed(parsed, next, status, headers, dropBody ? undefined : body);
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
    const sendBody = currBody !== undefined && currMethod !== "GET" && currMethod !== "HEAD" ? utf8Bytes(currBody) : undefined;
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
    if (loc === undefined || loc.length === 0)
      throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "redirect without location", culprit: "caller" });
    if (hop === maxRedirects) throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "redirect limit exceeded", culprit: "caller" });
    const nextState = nextRedirectState({
      parsed,
      loc,
      status: res.status,
      method: currMethod,
      headers: currHeaders,
      body: sendBody === undefined ? undefined : currBody,
    });
    currUrl = nextState.url;
    currMethod = nextState.method;
    currHeaders = nextState.headers;
    currBody = nextState.body;
  }
  throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "redirect limit exceeded", culprit: "caller" });
}

export const fetchWithHardenedRedirects = (req: EgressFetchRequest): Promise<HttpTransportResponse> =>
  fetchWithHardenedRedirectsAdapter(req, { assertSafeIp: assertSafeIpLiteralCore, readCappedStream: readCappedStream });
