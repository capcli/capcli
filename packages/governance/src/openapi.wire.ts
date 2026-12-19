import type { OpenApiSyncInput, OpenApiSyncResult } from "@capcli/protocol";
import { sha256HexAdapter } from "@capcli/engine";
import { fetchOpenApiTextAdapter } from "./openapi.adapter";
import {
  assertOpenApiServersSafeCore,
  assertOpenApiSsrfSafeCore,
  parseOpenApiJsonCore,
} from "./openapi-parse.core";
import { renderResourceModuleTsCore } from "./resource-codegen.core";

export function syncOpenApiResource(input: OpenApiSyncInput, rawOpenApiJson: string): OpenApiSyncResult {
  assertOpenApiSsrfSafeCore(input.source);
  assertOpenApiServersSafeCore(rawOpenApiJson);
  const specSha256 = sha256HexAdapter(rawOpenApiJson);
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
