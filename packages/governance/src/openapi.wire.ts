import type { OpenApiSyncInput, OpenApiSyncResult } from "@capcli/contracts";
import { sha256Hex } from "@capcli/sdk";
import { fetchOpenApiTextAdapter } from "./openapi.adapter";
import { assertOpenApiServersSafeCore, assertOpenApiSsrfSafeCore, parseOpenApiJsonCore, renderResourceModuleTsCore } from "./openapi.core";

export function syncOpenApiResource(input: OpenApiSyncInput, rawOpenApiJson: string): OpenApiSyncResult {
  assertOpenApiSsrfSafeCore(input.source);
  assertOpenApiServersSafeCore(rawOpenApiJson);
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
