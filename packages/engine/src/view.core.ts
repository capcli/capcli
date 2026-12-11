import { type JcsObject, UnimplementedError } from "@capcli/protocol";
import type { ViewDefinition, ViewEnvelope, ViewQueryInput } from "./driver.types";

export function bindViewScopeParamsCore(_sqlParams: JcsObject, _scopeKey: string, _optionalParams: readonly string[]): JcsObject {
  throw new UnimplementedError("view.bindScopeParams");
}

export function buildViewEnvelopeCore(
  _dbPath: string,
  _def: ViewDefinition,
  _input: ViewQueryInput,
  _canonicalParams: string,
): ViewEnvelope {
  throw new UnimplementedError("view.executeQuery");
}
