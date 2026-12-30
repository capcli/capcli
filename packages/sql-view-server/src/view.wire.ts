import {
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  type ResolvedViewSpec,
  type ViewEnvelope,
  type ViewQueryInput,
  type ViewSpec,
  computeViewResultHashCore,
  createCapcliError,
  stripSqlLiteralsAndComments,
} from "@capcli/protocol";
import { type SqliteSession, sha256Hex } from "@capcli/runtime";

import { executeReadonlyViewQuery } from "./view-table.wire.js";
import {
  assembleViewEnvelopeCore,
  bindViewScopeParamsCore,
  buildViewDefinitionCore,
  buildViewPaginationCore,
  convertViewRowTypesCore,
  stripSecretColsCore,
} from "./view.core.js";

const ROOT_ONLY_TABLE_RE = /\bpending_applies\b/i;

export const viewSqlIsRootOnly = (sql: string): boolean => ROOT_ONLY_TABLE_RE.test(stripSqlLiteralsAndComments(sql));

export function buildViewDefinition(viewId: string, sql: string, entry: ViewSpec): ResolvedViewSpec {
  const def = buildViewDefinitionCore(viewId, sql, entry);
  return { ...def, root_only: entry.root_only || viewSqlIsRootOnly(sql) };
}

const defRootOnly = (def: ResolvedViewSpec): boolean => def.root_only || viewSqlIsRootOnly(def.sql);

const WRITE_SQL_RE =
  /\b(insert|update|delete|replace|create|drop|alter|pragma|attach|detach|vacuum|reindex|analyze|truncate|grant|revoke|load_extension)\b/i;

export function assertReadonlyViewSql(sql: string): void {
  const stripped = stripSqlLiteralsAndComments(sql)
    .trim()
    .replace(/;+\s*$/, "");
  if (!/^(select|with)\b/i.test(stripped) || stripped.includes(";") || WRITE_SQL_RE.test(stripped)) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "view sql must be a single readonly SELECT statement",
      culprit: "caller",
    });
  }
}

const cappedLimit = (def: ResolvedViewSpec, limit: number | undefined): number => {
  const raw = limit ?? FROZEN_LIMITS.MAX_VIEW_ROWS;
  if (!Number.isInteger(raw) || raw <= 0) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `view ${def.id} limit must be a positive integer`,
      culprit: "caller",
    });
  }
  return Math.min(raw, FROZEN_LIMITS.MAX_VIEW_ROWS);
};

export function executeViewQuery(db: SqliteSession, def: ResolvedViewSpec, input: ViewQueryInput): ViewEnvelope {
  if (defRootOnly(def) && input.scope_key !== "*") {
    throw createCapcliError({
      code: DiagCode.E_SCOPE_DENIED,
      remedy: `view ${def.id} is root-only and requires root scope`,
      culprit: "caller",
    });
  }
  assertReadonlyViewSql(def.sql);
  const bound = bindViewScopeParamsCore(input.params, input.scope_key, def.optional_params, def.params, def.id);
  const limit = cappedLimit(def, input.limit);
  const queried = executeReadonlyViewQuery({ db, sql: def.sql, params: bound, limit, after_key: input.after_key, cut_key: input.cut_key });
  const visible: readonly JcsObject[] = stripSecretColsCore(
    convertViewRowTypesCore(queried.items, def.columns),
    def.secret_cols,
    def.columns,
  );
  const paged = buildViewPaginationCore(visible, limit, def.key_col, def.priority_col);
  const resultSha = computeViewResultHashCore(paged.items, paged.pagination, def.volatile_cols, sha256Hex);
  return assembleViewEnvelopeCore({
    def,
    items: paged.items,
    pagination: paged.pagination,
    result_sha256: resultSha,
    read_epoch: queried.read_epoch,
    stale_snapshot: queried.stale_snapshot,
    sha256Hex,
  });
}

export function executeSqlViewQueryInput(
  db: SqliteSession,
  input: {
    readonly def: ResolvedViewSpec;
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
