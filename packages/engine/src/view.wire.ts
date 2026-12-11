import { canonicalizeJcs } from "@capcli/sdk";
import type { ViewDefinition, ViewEnvelope, ViewQueryInput } from "./driver.types";
import type { EngineStoreHandle } from "./store.types";
import { bindViewScopeParamsCore, buildViewEnvelopeCore, buildViewPaginationCore, computeViewResultHashCore } from "./view.core";

export function executeViewQuery(_store: EngineStoreHandle, def: ViewDefinition, input: ViewQueryInput): ViewEnvelope {
  const bound = bindViewScopeParamsCore(input.params, input.scopeKey, def.optionalParams);
  const canonicalParams = canonicalizeJcs(bound);
  const paged = buildViewPaginationCore([], input.limit ?? 200, def.keyCol);
  computeViewResultHashCore(paged.items, paged.pagination, []);
  return buildViewEnvelopeCore(def, input, canonicalParams);
}
