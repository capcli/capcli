import { fetchWithHardenedRedirects } from "@capcli/engine";
import { DiagCode, createCapcliError } from "@capcli/protocol";

const MAX_OPENAPI_BYTES = 2_097_152;
const FETCH_TIMEOUT_MS = 10_000;

export async function fetchOpenApiTextAdapter(sourceUrl: string): Promise<string> {
  const res = await fetchWithHardenedRedirects({
    url: sourceUrl,
    method: "GET",
    headers: { accept: "application/json" },
    httpsOnly: true,
    maxBytes: MAX_OPENAPI_BYTES,
    timeoutMs: FETCH_TIMEOUT_MS,
  });
  if (res.status < 200 || res.status >= 300)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `OpenAPI fetch ${sourceUrl} returned HTTP ${res.status}`,
      culprit: "engine",
    });
  return res.body;
}
