import type { DyffrEntityPolicy } from "@dyffr/codec";
import { assertVisibleCore, createFieldsRegistryCore, formatTokenCore, parseTokenCore } from "./viewsig.core";
import type { DyffrFieldsRegistry, DyffrParsedToken, DyffrViewSig, DyffrVisibilityOptions } from "./viewsig.types";

export function parseToken(token: string): DyffrParsedToken {
  return parseTokenCore(token);
}

export function formatToken(token: DyffrParsedToken): string {
  return formatTokenCore(token);
}

export function createFieldsRegistry(viewId?: string, fields?: readonly string[]): DyffrFieldsRegistry {
  return createFieldsRegistryCore(viewId, fields);
}

export function assertVisible(policy: DyffrEntityPolicy, viewSig: DyffrViewSig | undefined, options: DyffrVisibilityOptions): void {
  assertVisibleCore(policy, viewSig, options);
}
