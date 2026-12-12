import { UnimplementedError } from "@capcli/protocol";
import type { OpenApiOpLock, OpenApiSyncInput, OpenApiSyncResult } from "./apply.types";

export function assertOpenApiSsrfSafeCore(_sourceUrl: string): void {
  throw new UnimplementedError("openapi.assertSsrf");
}

export function parseOpenApiJsonCore(_rawJson: string, _selectedOps: readonly string[], _specSha256: string): readonly OpenApiOpLock[] {
  throw new UnimplementedError("openapi.parseJson");
}

export function assertOpenApiServersSafeCore(_rawJson: string): void {
  throw new UnimplementedError("openapi.assertServersSsrf");
}

export function renderResourceModuleTsCore(_resourceId: string, _specSha256: string, _ops: readonly OpenApiOpLock[]): string {
  throw new UnimplementedError("openapi.renderResource");
}

export function fetchOpenApiSpecCore(_input: OpenApiSyncInput): Promise<OpenApiSyncResult> {
  throw new UnimplementedError("openapi.fetchSpec");
}
