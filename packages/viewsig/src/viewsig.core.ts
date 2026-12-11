import { UnimplementedError } from "@capcli/protocol";
import type { DyffrEntityPolicy } from "@dyffr/codec";
import type { DyffrFieldsRegistry, DyffrParsedToken, DyffrViewSig, DyffrVisibilityOptions } from "./viewsig.types";

export function parseTokenCore(_token: string): DyffrParsedToken {
  throw new UnimplementedError("dyffrViewsig.parseToken");
}

export function formatTokenCore(_token: DyffrParsedToken): string {
  throw new UnimplementedError("dyffrViewsig.formatToken");
}

export function createFieldsRegistryCore(_viewId?: string, _fields?: readonly string[]): DyffrFieldsRegistry {
  throw new UnimplementedError("dyffrViewsig.createFieldsRegistry");
}

export function assertVisibleCore(_policy: DyffrEntityPolicy, _viewSig: DyffrViewSig | undefined, _options: DyffrVisibilityOptions): void {
  throw new UnimplementedError("dyffrViewsig.assertVisible");
}
