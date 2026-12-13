import { UnimplementedError } from "@capcli/contracts";

export function fetchOpenApiTextAdapter(_sourceUrl: string): Promise<string> {
  throw new UnimplementedError("openapi.fetchText");
}
