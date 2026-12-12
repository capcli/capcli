import { FROZEN_LIMITS } from "@capcli/protocol";
import type { ViewDefinition, ViewEnvelope, ViewQueryInput } from "./driver.types";
import { executeReadonlyViewQueryAdapter } from "./sqlite-ops.adapter";
import type { EngineStoreHandle } from "./store.types";
import { assembleViewEnvelopeCore, bindViewScopeParamsCore, buildViewPaginationCore, computeViewResultHashCore } from "./view.core";

export function executeViewQuery(store: EngineStoreHandle, def: ViewDefinition, input: ViewQueryInput): ViewEnvelope {
  const bound = bindViewScopeParamsCore(input.params, input.scopeKey, def.optionalParams);
  const limit = input.limit ?? FROZEN_LIMITS.MAX_VIEW_ROWS;
  const queried = executeReadonlyViewQueryAdapter(store, def.sql, bound, limit, input.afterKey, input.cutKey);
  const paged = buildViewPaginationCore(queried.items, limit, def.keyCol);
  const resultSha = computeViewResultHashCore(paged.items, paged.pagination, def.volatileCols);
  return assembleViewEnvelopeCore(def, paged.items, paged.pagination, resultSha, queried.readEpoch, queried.staleSnapshot);
}
