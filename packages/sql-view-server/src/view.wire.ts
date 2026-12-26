import {
  DiagCode,
  type EngineRegistryView,
  FROZEN_LIMITS,
  type ResolvedViewEntry,
  type ViewEnvelope,
  type ViewQueryInput,
  computeViewResultHashCore,
  createCapcliError,
  stripSqlLiteralsAndComments,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";

import type { SqliteSession } from "@capcli/runtime";
import {
  assembleViewEnvelopeCore,
  bindViewScopeParamsCore,
  buildViewDefinitionCore,
  buildViewPaginationCore,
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

export function executeViewQuery(db: SqliteSession, def: ResolvedViewEntry, input: ViewQueryInput): ViewEnvelope {
  if (defRootOnly(def) && input.scope_key !== "*") {
    throw createCapcliError({
      code: DiagCode.E_SCOPE_DENIED,
      remedy: `view ${def.id} is root-only and requires root scope`,
      culprit: "caller",
    });
  }
  const bound = bindViewScopeParamsCore(input.params, input.scope_key, def.optionalParams, def.params, def.id);
  const limit = input.limit ?? FROZEN_LIMITS.MAX_VIEW_ROWS;
  const queried = executeReadonlyViewQuery({ db, sql: def.sql, params: bound, limit, afterKey: input.after_key, cutKey: input.cut_key });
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

/** Engine sqlViewQuery seam input -> view query (single mapping owner). */
export function executeSqlViewQueryInput(
  db: SqliteSession,
  input: {
    readonly def: ResolvedViewEntry;
    readonly scope_key: string;
    readonly params: ViewQueryInput["params"];
    readonly after_key?: string | undefined;
    readonly cut_key?: string | undefined;
    readonly limit?: number | undefined;
  },
): ViewEnvelope {
  return executeViewQuery(db, input.def, {
    scope_key: input.scope_key,
    params: input.params,
    ...(input.after_key !== undefined ? { after_key: input.after_key } : {}),
    ...(input.cut_key !== undefined ? { cut_key: input.cut_key } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  });
}
