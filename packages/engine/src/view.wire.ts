import { canonicalizeJcs } from "@capcli/sdk";
import type { ViewDefinition, ViewEnvelope, ViewQueryInput } from "./driver.types";
import type { EngineStoreHandle } from "./store.types";
import { bindViewScopeParamsCore, buildViewEnvelopeCore } from "./view.core";

export function executeViewQuery(store: EngineStoreHandle, def: ViewDefinition, input: ViewQueryInput): ViewEnvelope {
  const bound = bindViewScopeParamsCore(input.params, input.scopeKey, def.optionalParams);
  return buildViewEnvelopeCore(store.dbPath, def, input, canonicalizeJcs(bound));
}
