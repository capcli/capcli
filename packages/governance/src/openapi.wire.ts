import { sha256Hex } from "@capcli/sdk";
import type { OpenApiSyncInput, OpenApiSyncResult } from "./apply.types";
import { assertOpenApiSsrfSafeCore, parseOpenApiJsonCore, renderResourceModuleTsCore } from "./openapi.core";

export function syncOpenApiResource(input: OpenApiSyncInput, rawOpenApiJson: string): OpenApiSyncResult {
  assertOpenApiSsrfSafeCore(input.source);
  const specSha256 = sha256Hex(rawOpenApiJson);
  const ops = parseOpenApiJsonCore(rawOpenApiJson, input.ops, specSha256);
  return {
    resource_id: input.resource_id,
    spec_sha256: specSha256,
    ops,
    generated_ts: renderResourceModuleTsCore(input.resource_id, specSha256, ops),
  };
}
