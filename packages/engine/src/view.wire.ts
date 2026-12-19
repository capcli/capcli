import {
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type RegistryViewEntry,
  type ViewDefinition,
  type ViewEnvelope,
  type ViewQueryInput,
} from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter";
import { executeReadonlyViewQueryAdapter } from "./sqlite-queries.adapter";
import {
  assembleViewEnvelopeCore,
  bindViewScopeParamsCore,
  buildViewDefinitionCore,
  buildViewPaginationCore,
  computeViewResultHashCore,
} from "./view.core";

export function buildViewDefinition(viewId: string, sql: string, entry: RegistryViewEntry): ViewDefinition {
  return buildViewDefinitionCore(viewId, sql, entry);
}

export function executeViewQuery(store: EngineStoreHandle, def: ViewDefinition, input: ViewQueryInput): ViewEnvelope {
  const bound = bindViewScopeParamsCore(input.params, input.scopeKey, def.optionalParams);
  const limit = input.limit ?? FROZEN_LIMITS.MAX_VIEW_ROWS;
  const queried = executeReadonlyViewQueryAdapter(store, def.sql, bound, limit, input.afterKey, input.cutKey);
  const paged = buildViewPaginationCore(queried.items, limit, def.keyCol);
  const resultSha = computeViewResultHashCore(paged.items, paged.pagination, def.volatileCols, sha256HexAdapter);
  return assembleViewEnvelopeCore(
    def,
    paged.items,
    paged.pagination,
    resultSha,
    queried.readEpoch,
    queried.staleSnapshot,
    sha256HexAdapter,
  );
}
