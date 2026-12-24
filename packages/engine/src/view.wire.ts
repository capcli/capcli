import {
  DiagCode,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type RegistryViewEntry,
  type ViewEnvelope,
  type ViewQueryInput,
  createCapcliError,
  ownPropValue,
  stripSqlLiteralsAndComments,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import type { ResolvedViewEntry } from "./driver.types.js";
import { executeReadonlyViewQuery } from "./sqlite-views.wire.js";
import {
  assembleViewEnvelopeCore,
  bindViewScopeParamsCore,
  buildViewDefinitionCore,
  buildViewPaginationCore,
  computeViewResultHashCore,
  convertViewRowTypesCore,
} from "./view.core.js";

const ROOT_ONLY_TABLE_RE = /\bpending_applies\b/i;

export const viewSqlIsRootOnly = (sql: string): boolean => ROOT_ONLY_TABLE_RE.test(stripSqlLiteralsAndComments(sql));

const entryRootOnly = (entry: RegistryViewEntry): boolean => ownPropValue(entry, "root_only") === true;

export function buildViewDefinition(viewId: string, sql: string, entry: RegistryViewEntry): ResolvedViewEntry {
  const def = buildViewDefinitionCore(viewId, sql, entry);
  return { ...def, root_only: entryRootOnly(entry) || viewSqlIsRootOnly(sql) };
}

const defRootOnly = (def: ResolvedViewEntry): boolean => ownPropValue(def, "root_only") === true || viewSqlIsRootOnly(def.sql);

export function executeViewQuery(store: EngineStoreHandle, def: ResolvedViewEntry, input: ViewQueryInput): ViewEnvelope {
  if (defRootOnly(def) && input.scope_key !== "*") {
    throw createCapcliError({
      code: DiagCode.E_SCOPE_DENIED,
      remedy: `view ${def.id} is root-only and requires root scope`,
      culprit: "caller",
    });
  }
  const bound = bindViewScopeParamsCore(input.params, input.scope_key, def.optional_params, def.params, def.id);
  const limit = input.limit ?? FROZEN_LIMITS.MAX_VIEW_ROWS;
  const queried = executeReadonlyViewQuery({ store, sql: def.sql, params: bound, limit, afterKey: input.after_key, cutKey: input.cut_key });
  const paged = buildViewPaginationCore(convertViewRowTypesCore(queried.items, def.columns), limit, def.key_col, def.priority_col);
  const resultSha = computeViewResultHashCore(paged.items, paged.pagination, def.volatile_cols, sha256Hex);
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
