import {
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type RegistryViewEntry,
  type ViewDefinition,
  type ViewEnvelope,
  type ViewQueryInput,
} from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter.js";
import { executeReadonlyViewQuery } from "./sqlite-views.wire.js";
import {
  assembleViewEnvelopeCore,
  bindViewScopeParamsCore,
  buildViewDefinitionCore,
  buildViewPaginationCore,
  computeViewResultHashCore,
  convertViewRowTypesCore,
} from "./view.core.js";

export function buildViewDefinition(viewId: string, sql: string, entry: RegistryViewEntry): ViewDefinition {
  return buildViewDefinitionCore(viewId, sql, entry);
}

export function executeViewQuery(store: EngineStoreHandle, def: ViewDefinition, input: ViewQueryInput): ViewEnvelope {
  const bound = bindViewScopeParamsCore(input.params, input.scopeKey, def.optionalParams, def.params, def.id);
  const limit = input.limit ?? FROZEN_LIMITS.MAX_VIEW_ROWS;
  const queried = executeReadonlyViewQuery(store, def.sql, bound, limit, input.afterKey, input.cutKey);
  const paged = buildViewPaginationCore(convertViewRowTypesCore(queried.items, def.columns), limit, def.keyCol, def.priorityCol);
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
