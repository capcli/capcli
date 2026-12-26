import { DiagCode, type HttpTransportResponse, createCapcliError, decodeUtf8, parseUrl, utf8Bytes } from "@capcli/protocol";
import { type PinnedTransportOptions, pinnedHttpRequest } from "@capcli/runtime";
import type { EgressFetchRequest } from "./driver.types.js";
import { MAX_REDIRECTS, MAX_REDIRECT_HOPS, REDIRECT_STATUSES, nextRedirectStateCore } from "./http-egress.core.js";

export async function fetchWithHardenedRedirects(
  req: EgressFetchRequest,
  opts: PinnedTransportOptions = {},
): Promise<HttpTransportResponse> {
  let currUrl = req.url;
  let currMethod = req.method.toUpperCase();
  let currHeaders: Record<string, string> = { ...req.headers };
  let currBody = req.body;
  const maxRedirects = Math.min(Math.max(req.maxRedirects ?? MAX_REDIRECTS, 0), MAX_REDIRECT_HOPS);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const parsed = parseUrl(currUrl);
    const sendBody = currBody !== undefined && currMethod !== "GET" && currMethod !== "HEAD" ? utf8Bytes(currBody) : undefined;
    const res = await pinnedHttpRequest(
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
      opts,
    );
    if (!REDIRECT_STATUSES.includes(res.status)) return { status: res.status, headers: res.headers, body: decodeUtf8(res.body) };
    const loc = res.headers["location"];
    if (loc === undefined || loc.length === 0)
      throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "redirect without location", culprit: "caller" });
    if (hop === maxRedirects) throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "redirect limit exceeded", culprit: "caller" });
    const nextState = nextRedirectStateCore({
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
