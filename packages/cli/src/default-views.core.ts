import { UnimplementedError } from "@capcli/protocol";

export function getDefaultViewsSqlCore(): Readonly<Record<string, string>> {
  throw new UnimplementedError("surface.defaultViews");
}
