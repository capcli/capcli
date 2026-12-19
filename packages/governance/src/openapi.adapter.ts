import { UnimplementedError } from "@capcli/protocol";

export function fetchOpenApiTextAdapter(_sourceUrl: string): Promise<string> {
  throw new UnimplementedError("openapi.fetchText");
}
