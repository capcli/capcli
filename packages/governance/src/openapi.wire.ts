import { fetchWithHardenedRedirects } from "@capcli/io-server";
import { DiagCode, type OpenApiSyncInput, type OpenApiSyncResult, createCapcliError } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import { assertOpenApiServersSafeCore, assertOpenApiSsrfSafeCore, parseOpenApiJsonCore } from "./openapi-parse.core.js";
import { renderResourceModuleTsCore } from "./resource-codegen.core.js";

const MAX_OPENAPI_BYTES = 2_097_152;
const FETCH_TIMEOUT_MS = 10_000;

async function fetchOpenApiText(sourceUrl: string): Promise<string> {
  const res = await fetchWithHardenedRedirects({
    url: sourceUrl,
    method: "GET",
    headers: { accept: "application/json" },
    https_only: true,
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

export function syncOpenApiResource(input: OpenApiSyncInput, rawOpenApiJson: string): OpenApiSyncResult {
  if (input.fetch_remote) assertOpenApiSsrfSafeCore(input.source);
  assertOpenApiServersSafeCore(rawOpenApiJson, { allowLocalServers: !input.fetch_remote });
  const specSha256 = sha256Hex(rawOpenApiJson);
  const ops = parseOpenApiJsonCore(rawOpenApiJson, input.ops, specSha256);
  return {
    resource_id: input.resource_id,
    spec_sha256: specSha256,
    ops,
    generated_ts: renderResourceModuleTsCore(input.resource_id, specSha256, ops),
  };
}

export async function fetchAndSyncOpenApiResource(input: OpenApiSyncInput): Promise<OpenApiSyncResult> {
  assertOpenApiSsrfSafeCore(input.source);
  const rawJson = await fetchOpenApiText(input.source);
  return syncOpenApiResource(input, rawJson);
}
