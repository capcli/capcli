import {
  DiagCode,
  FROZEN_LIMITS,
  type ViewEnvelope,
  type ViewQueryInput,
  createCapcliError,
  stripSqlLiteralsAndComments,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import type { EngineRegistryView, ResolvedViewEntry } from "./driver.types.js";
import type { EngineStore } from "./store.types.js";
import {
  assembleViewEnvelopeCore,
  bindViewScopeParamsCore,
  buildViewDefinitionCore,
  buildViewPaginationCore,
  computeViewResultHashCore,
  convertViewRowTypesCore,
} from "./view.core.js";
import { executeReadonlyViewQuery } from "./view.repo.js";

const ROOT_ONLY_TABLE_RE = /\bpending_applies\b/i;

export const viewSqlIsRootOnly = (sql: string): boolean => ROOT_ONLY_TABLE_RE.test(stripSqlLiteralsAndComments(sql));

export function buildViewDefinition(viewId: string, sql: string, entry: EngineRegistryView): ResolvedViewEntry {
  const def = buildViewDefinitionCore(viewId, sql, entry);
  return { ...def, rootOnly: entry.rootOnly || viewSqlIsRootOnly(sql) };
}

const defRootOnly = (def: ResolvedViewEntry): boolean => def.rootOnly || viewSqlIsRootOnly(def.sql);

export function executeViewQuery(store: EngineStore, def: ResolvedViewEntry, input: ViewQueryInput): ViewEnvelope {
  if (defRootOnly(def) && input.scope_key !== "*") {
    throw createCapcliError({
      code: DiagCode.E_SCOPE_DENIED,
      remedy: `view ${def.id} is root-only and requires root scope`,
      culprit: "caller",
    });
  }
  const bound = bindViewScopeParamsCore(input.params, input.scope_key, def.optionalParams, def.params, def.id);
  const limit = input.limit ?? FROZEN_LIMITS.MAX_VIEW_ROWS;
  const queried = executeReadonlyViewQuery({ store, sql: def.sql, params: bound, limit, afterKey: input.after_key, cutKey: input.cut_key });
  const paged = buildViewPaginationCore(convertViewRowTypesCore(queried.items, def.columns), limit, def.keyCol, def.priorityCol);
  const resultSha = computeViewResultHashCore(paged.items, paged.pagination, def.volatileCols, sha256Hex);
  return assembleViewEnvelopeCore({
    def,
    items: paged.items,
    pagination: paged.pagination,
    resultSha256: resultSha,
    readEpoch: queried.readEpoch,
    staleSnapshot: queried.staleSnapshot,
    sha256Hex,
  });
}
