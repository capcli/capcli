import { canonicalizeJcs } from "@capcli/sdk";
import type { ViewDefinition, ViewEnvelope, ViewQueryInput } from "./driver.types";
import { executeReadonlyViewQueryAdapter } from "./sqlite-ops.adapter";
import type { EngineStoreHandle } from "./store.types";
import { assembleViewEnvelopeCore, bindViewScopeParamsCore, buildViewPaginationCore, computeViewResultHashCore } from "./view.core";

export function executeViewQuery(store: EngineStoreHandle, def: ViewDefinition, input: ViewQueryInput): ViewEnvelope {
  const bound = bindViewScopeParamsCore(input.params, input.scopeKey, def.optionalParams);
  canonicalizeJcs(bound);
  const queried = executeReadonlyViewQueryAdapter(store, def.sql, bound);
  const paged = buildViewPaginationCore(queried.items, input.limit ?? 200, def.keyCol);
  const resultSha = computeViewResultHashCore(paged.items, paged.pagination, []);
  return assembleViewEnvelopeCore(def, paged.items, paged.pagination, resultSha, queried.readEpoch, queried.staleSnapshot);
}
