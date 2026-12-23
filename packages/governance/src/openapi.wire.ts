import type { OpenApiSyncInput, OpenApiSyncResult } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import { assertOpenApiServersSafeCore, assertOpenApiSsrfSafeCore, parseOpenApiJsonCore } from "./openapi-parse.core.js";
import { fetchOpenApiTextAdapter } from "./openapi.adapter.js";
import { renderResourceModuleTsCore } from "./resource-codegen.core.js";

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
  const rawJson = await fetchOpenApiTextAdapter(input.source);
  return syncOpenApiResource(input, rawJson);
}
