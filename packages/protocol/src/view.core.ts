import type { ServerProjection } from "./cli.types.js";
import { canonicalizeJcs } from "./codec.core.js";
import { FROZEN_LIMITS, TAINT_VALUES, assertEntityId } from "./constants.core.js";
import { assertClosedKeys, optBool, optEnum, optField, optInt, optStr, reqBool, reqNonEmptyStr, reqObj, reqStr } from "./decode.core.js";
import { reqStrArr } from "./decode.core.js";
import { DiagCode, contractFail, createCapcliError } from "./diagnostics.core.js";
import type { ViewEnvelope } from "./engine.types.js";
import { fromEntries, isArrayOf, isJcsObject, objectEntries, pickOneOf } from "./primitives.core.js";
import type { QueryRouteRequest, QueryRouteResult, ServerHealth, ServerHealthLive } from "./protocol.types.js";
import type { RegistryColumnType, RegistryFieldClass, RegistryViewColumn, RegistryViewParam, ResolvedViewSpec } from "./system.types.js";
import type { ViewColOpts } from "./system.types.js";
import type { JcsObject, JcsValue, TurnViewData } from "./wire.types.js";

export const VIEW_COLUMN_TYPES: readonly ["string", "int", "number", "boolean", "json"] = Object.freeze([
  "string",
  "int",
  "number",
  "boolean",
  "json",
] as const);
export const VIEW_FIELD_CLASSES: readonly ["key", "identity", "semantic", "volatile", "secret", "noise"] = Object.freeze([
  "key",
  "identity",
  "semantic",
  "volatile",
  "secret",
  "noise",
] as const);

export function viewKeyFieldsCore(
  raw: JcsObject,
  labelled: boolean,
): {
  readonly key_col: string;
  readonly key_cell?: string;
  readonly priority_col?: string;
  readonly optional_params: readonly string[];
} {
  const strOpts = (key: string) => (labelled ? { label: `view def ${key}`, non_empty: true } : {});
  return {
    key_col: labelled ? reqNonEmptyStr(raw, "key_col", { label: "view def key_col" }) : reqStr(raw, "key_col"),
    ...optField("key_cell", optStr(raw, "key_cell", strOpts("key_cell"))),
    ...optField("priority_col", optStr(raw, "priority_col", strOpts("priority_col"))),
    optional_params: labelled
      ? reqStrArr(raw, "optional_params", { label: "view def optional_params" })
      : reqStrArr(raw, "optional_params"),
  };
}

export function viewColCore(
  name: string,
  type: RegistryColumnType,
  field_class: RegistryFieldClass,
  opts: ViewColOpts = {},
): RegistryViewColumn {
  return {
    name,
    type,
    field_class,
    ...(opts.nullable !== undefined ? { nullable: opts.nullable } : {}),
    ...(opts.values !== undefined ? { values: opts.values } : {}),
  };
}

const failDef = (detail: string): never => contractFail(`view def ${detail}`);

export const decodeScalarValueCore = (entry: JcsValue, fail: (detail: string) => never): string | number | boolean => {
  if (typeof entry === "string" || typeof entry === "boolean") return entry;
  if (typeof entry === "number" && Number.isFinite(entry) && !Object.is(entry, -0)) return entry;
  return fail("column values must be string, finite number, or boolean");
};

export const decodeScalarValuesCore = (value: JcsValue, fail: (detail: string) => never): readonly (string | number | boolean)[] => {
  if (!isArrayOf(value)) return fail("column values must be an array");
  return value.map((entry) => decodeScalarValueCore(entry, fail));
};

const scalarValuesOf = (value: JcsValue): readonly (string | number | boolean)[] => decodeScalarValuesCore(value, failDef);

const columnOf = (value: JcsValue): RegistryViewColumn => {
  if (!isJcsObject(value)) return failDef("column must be an object");
  assertClosedKeys(value, ["name", "type", "field_class", "nullable", "values"], "view def column");
  const type = typeof value["type"] === "string" ? pickOneOf(VIEW_COLUMN_TYPES, value["type"]) : undefined;
  const fieldClass = typeof value["field_class"] === "string" ? pickOneOf(VIEW_FIELD_CLASSES, value["field_class"]) : undefined;
  if (type === undefined) return failDef("column type is invalid");
  if (fieldClass === undefined) return failDef("column field_class is invalid");
  const nullable = optBool(value, "nullable", { label: "view def column nullable" });
  const values = value["values"] === undefined ? undefined : scalarValuesOf(value["values"]);
  return viewColCore(reqNonEmptyStr(value, "name", { label: "view def column name" }), type, fieldClass, { nullable, values });
};

const paramOf = (value: JcsValue): RegistryViewParam => {
  if (!isJcsObject(value)) return failDef("param must be an object");
  assertClosedKeys(value, ["name", "type", "optional"], "view def param");
  const type = typeof value["type"] === "string" ? pickOneOf(VIEW_COLUMN_TYPES, value["type"]) : undefined;
  if (type === undefined) return failDef("param type is invalid");
  return {
    name: reqNonEmptyStr(value, "name", { label: "view def param name" }),
    type,
    optional: reqBool(value, "optional", { label: "view def param optional" }),
  };
};

const objArrOf = <T>(raw: JcsObject, key: string, decode: (entry: JcsValue) => T): readonly T[] => {
  const value = raw[key];
  if (!isArrayOf(value)) return failDef(`${key} must be an array`);
  return value.map(decode);
};

export const resolvedViewSpecOfJcsCore = (raw: JcsValue | undefined): ResolvedViewSpec | undefined => {
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw)) return failDef("must be an object");
  assertClosedKeys(
    raw,
    [
      "id",
      "sql",
      "key_col",
      "key_cell",
      "priority_col",
      "optional_params",
      "params",
      "fence_cols",
      "volatile_cols",
      "secret_cols",
      "root_only",
      "columns",
    ],
    "view def",
  );
  const id = reqNonEmptyStr(raw, "id", { label: "view def id" });
  return {
    id,
    sql: reqNonEmptyStr(raw, "sql", { label: "view def sql" }),
    ...viewKeyFieldsCore(raw, true),
    ...(raw["params"] !== undefined ? { params: objArrOf(raw, "params", paramOf) } : {}),
    fence_cols: reqStrArr(raw, "fence_cols", { label: "view def fence_cols" }),
    volatile_cols: reqStrArr(raw, "volatile_cols", { label: "view def volatile_cols" }),
    secret_cols: reqStrArr(raw, "secret_cols", { label: "view def secret_cols" }),
    root_only: reqBool(raw, "root_only", { label: "view def root_only" }),
    columns: objArrOf(raw, "columns", columnOf),
  };
};

export interface KeysetCursor {
  readonly key: string;
  readonly priority: number | null;
}

const cursorPart = (raw: string | number | null | undefined): string | null => {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return null;
};

export function encodeKeysetCursor(key: string | number | null | undefined, priority?: string | number | null): string | null {
  const keyText = cursorPart(key);
  const priorityText = cursorPart(priority);
  if (keyText === null || priorityText === null) return keyText;
  return `${priorityText}:${keyText}`;
}

const KEYSET_PRIORITY_RE = /^(-?\d+(?:\.\d+)?):(.+)$/;

export function parseKeysetCursor(cursor: string): KeysetCursor | null {
  if (cursor.length === 0) return null;
  const match = KEYSET_PRIORITY_RE.exec(cursor);
  if (match === null || match[1] === undefined || match[2] === undefined) return { key: cursor, priority: null };
  return { key: match[2], priority: Number(match[1]) };
}

export const STRING_ARRAY_SPEC: { readonly kind: "array"; readonly items: { readonly kind: "string" } } = {
  kind: "array",
  items: { kind: "string" },
};

const NAME_TYPE_FIELDS: {
  readonly name: { readonly kind: "string"; readonly non_empty: true };
  readonly type: { readonly kind: "enum"; readonly values: typeof VIEW_COLUMN_TYPES };
} = {
  name: { kind: "string", non_empty: true },
  type: { kind: "enum", values: VIEW_COLUMN_TYPES },
};

export const VIEW_DEF_SPEC_BASE: {
  readonly optional_params: typeof STRING_ARRAY_SPEC;
  readonly params: {
    readonly kind: "array";
    readonly optional: true;
    readonly items: {
      readonly kind: "struct";
      readonly fields: typeof NAME_TYPE_FIELDS & { readonly optional: { readonly kind: "boolean" } };
    };
  };
  readonly columns: {
    readonly kind: "array";
    readonly items: {
      readonly kind: "struct";
      readonly fields: typeof NAME_TYPE_FIELDS & {
        readonly field_class: { readonly kind: "enum"; readonly values: typeof VIEW_FIELD_CLASSES };
        readonly nullable: { readonly kind: "boolean"; readonly optional: true };
        readonly values: {
          readonly kind: "array";
          readonly optional: true;
          readonly items: {
            readonly kind: "custom";
            readonly decode: (value: JcsValue, label: string, fail: (message: string) => never) => string | number | boolean;
          };
        };
      };
    };
  };
  readonly fence_cols: typeof STRING_ARRAY_SPEC;
} = {
  optional_params: STRING_ARRAY_SPEC,
  params: {
    kind: "array",
    optional: true,
    items: {
      kind: "struct",
      fields: { ...NAME_TYPE_FIELDS, optional: { kind: "boolean" } },
    },
  },
  columns: {
    kind: "array",
    items: {
      kind: "struct",
      fields: {
        ...NAME_TYPE_FIELDS,
        field_class: { kind: "enum", values: VIEW_FIELD_CLASSES },
        nullable: { kind: "boolean", optional: true },
        values: {
          kind: "array",
          optional: true,
          items: {
            kind: "custom",
            decode: (value: JcsValue, label: string, fail: (message: string) => never): string | number | boolean =>
              decodeScalarValueCore(value, () => fail(`${label} must be string, finite number, or boolean`)),
          },
        },
      },
    },
  },
  fence_cols: STRING_ARRAY_SPEC,
} as const;

export const queryRouteRequestOfParamsCore = (params: JcsObject): QueryRouteRequest => {
  assertClosedKeys(
    params,
    ["provider", "view", "scope_key", "params", "max_taint", "min_commit_seq", "limit", "cursor", "def", "after_key", "cut_key"],
    "query.route params",
  );
  const maxTaint = optEnum(params, "max_taint", ["clean", "untrusted"] as const, { label: "query.route max_taint" });
  const minCommitSeq = optInt(params, "min_commit_seq", { label: "query.route min_commit_seq", min: 0 });
  const limit = optInt(params, "limit", { label: "query.route limit", min: 1 });
  const cursor = optStr(params, "cursor", { label: "query.route cursor" });
  const afterKey = optStr(params, "after_key", { label: "query.route after_key" });
  const cutKey = optStr(params, "cut_key", { label: "query.route cut_key" });
  const def = resolvedViewSpecOfJcsCore(params["def"]);
  return {
    provider: reqNonEmptyStr(params, "provider", { label: "query.route provider" }),
    view: reqNonEmptyStr(params, "view", { label: "query.route view" }),
    scope_key: reqNonEmptyStr(params, "scope_key", { label: "query.route scope_key" }),
    params: reqObj(params, "params", { label: "query.route params" }),
    ...(maxTaint !== undefined ? { max_taint: maxTaint } : {}),
    ...(minCommitSeq !== undefined ? { min_commit_seq: minCommitSeq } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(def !== undefined ? { def } : {}),
    ...(afterKey !== undefined ? { after_key: afterKey } : {}),
    ...(cutKey !== undefined ? { cut_key: cutKey } : {}),
  };
};

export const QUERY_RESULT_SPEC: {
  readonly items: { readonly kind: "array"; readonly items: { readonly kind: "object" } };
  readonly pagination: {
    readonly kind: "struct";
    readonly fields: {
      readonly has_more: { readonly kind: "boolean" };
      readonly next_cursor: { readonly kind: "string"; readonly non_empty: true; readonly nullable: true };
    };
  };
  readonly view_sha256: { readonly kind: "string"; readonly optional: true; readonly non_empty: true };
  readonly result_sha256: { readonly kind: "string"; readonly optional: true; readonly non_empty: true };
  readonly read_epoch: { readonly kind: "int"; readonly min: 0 };
  readonly stale_snapshot: { readonly kind: "boolean"; readonly optional: true };
  readonly degraded: { readonly kind: "boolean"; readonly optional: true };
  readonly quarantined_count: { readonly kind: "int"; readonly optional: true; readonly min: 0 };
  readonly taint: { readonly kind: "enum"; readonly values: typeof TAINT_VALUES };
} = {
  items: { kind: "array", items: { kind: "object" } },
  pagination: {
    kind: "struct",
    fields: {
      has_more: { kind: "boolean" },
      next_cursor: { kind: "string", non_empty: true, nullable: true },
    },
  },
  view_sha256: { kind: "string", optional: true, non_empty: true },
  result_sha256: { kind: "string", optional: true, non_empty: true },
  read_epoch: { kind: "int", min: 0 },
  stale_snapshot: { kind: "boolean", optional: true },
  degraded: { kind: "boolean", optional: true },
  quarantined_count: { kind: "int", optional: true, min: 0 },
  taint: { kind: "enum", values: TAINT_VALUES },
} as const;

export const queryResultMetaCore = (
  result: Pick<QueryRouteResult, "read_epoch" | "stale_snapshot" | "degraded" | "quarantined_count">,
): Pick<QueryRouteResult, "read_epoch" | "stale_snapshot" | "degraded" | "quarantined_count"> => ({
  read_epoch: result.read_epoch,
  ...(result.stale_snapshot === true ? { stale_snapshot: true } : {}),
  ...(result.degraded === true ? { degraded: true } : {}),
  ...optField("quarantined_count", result.quarantined_count),
});

export const viewEnvelopeOfQueryResultCore = (result: QueryRouteResult, remedy: string): ViewEnvelope => {
  if (result.view_sha256 === undefined || result.result_sha256 === undefined)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy, culprit: "engine", retryable: true });
  return {
    items: result.items,
    pagination: result.pagination,
    view_sha256: result.view_sha256,
    result_sha256: result.result_sha256,
    ...queryResultMetaCore(result),
    taint: result.taint,
  };
};

export function toPrefetchedViewsMap(
  prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
  sha256Hex: (text: string) => string,
  viewIds?: Readonly<Record<string, string>>,
): Readonly<Record<string, TurnViewData>> {
  if (prefetched === undefined) return Object.freeze({});
  return Object.freeze(
    fromEntries(
      objectEntries(prefetched).map(([slot, data]): readonly [string, TurnViewData] => [
        assertEntityId(slot, "prefetched view slot"),
        Object.freeze({
          items: data.items,
          result_sha256: sha256Hex(canonicalizeJcs({ items: data.items, pagination: { has_more: false, next_cursor: null } })),
          view_id: viewIds?.[slot] ?? slot,
          params: Object.freeze({}),
        }),
      ]),
    ),
  );
}

export function assertViewRowLimitCore(
  rawLimit: unknown,
  code: typeof DiagCode.E_VERIFY_SCENARIO | typeof DiagCode.E_CONTRACT_VIOLATION,
  remedy: string,
  culprit: "cell" | "caller",
): number {
  if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > FROZEN_LIMITS.MAX_VIEW_ROWS)
    throw createCapcliError({
      code,
      remedy,
      culprit,
      ...(typeof rawLimit === "number" ? { measured: rawLimit } : {}),
      ceiling: FROZEN_LIMITS.MAX_VIEW_ROWS,
    });
  return rawLimit;
}

export function serverHealthFlagsCore(health: {
  readonly quarantined_count?: number | undefined;
  readonly degraded?: boolean | undefined;
}): {
  readonly quarantined: number;
  readonly degraded: boolean;
} {
  const quarantined = health.quarantined_count ?? 0;
  return { quarantined, degraded: health.degraded === true || quarantined > 0 };
}

export type ServerHealthLiveFields = Omit<ServerHealthLive, "ok" | "degraded" | "rebuilding">;

export interface ServerHealthFlags {
  readonly rebuilding: boolean;
  readonly down?: boolean | undefined;
  readonly degraded: boolean;
  readonly rebuilding_ok?: boolean | undefined;
}

export function deriveServerHealthCore(live: ServerHealthLiveFields, flags: ServerHealthFlags): ServerHealth {
  if (flags.rebuilding)
    return { ...live, status: "rebuilding", ok: flags.rebuilding_ok ?? false, degraded: flags.degraded, rebuilding: true };
  if (flags.down === true)
    return { ...live, status: "down", ok: false, ...(flags.degraded ? { degraded: true as const } : {}), rebuilding: false };
  if (flags.degraded) return { ...live, status: "degraded", ok: true, degraded: true, rebuilding: false };
  return { ...live, status: "up", ok: true, degraded: false, rebuilding: false };
}

export function projectServerHealthCore(id: string, health: ServerHealth, commitSeq: number): ServerProjection {
  const { quarantined, degraded } = serverHealthFlagsCore(health);
  return {
    id,
    status: health.status === "up" && degraded ? "degraded" : health.status,
    lag_commit_seq: Math.max(0, commitSeq - health.high_water_commit_seq),
    quarantined_count: quarantined,
    degraded,
    ...(health.status === "down" && health.last_exit_code !== undefined ? { last_exit_code: health.last_exit_code } : {}),
    ...(health.status === "down" && health.last_crash_at !== undefined ? { last_crash_at: health.last_crash_at } : {}),
  };
}

const sqlIdentStart = (ch: string): boolean => /[a-zA-Z_]/.test(ch);
const sqlIdentPart = (ch: string): boolean => /[a-zA-Z0-9_]/.test(ch);

const skipQuoted = (sql: string, start: number): number => {
  let j = start + 1;
  while (j < sql.length) {
    if (sql[j] === "'") {
      if (sql[j + 1] !== "'") return j + 1;
      j += 2;
    } else j += 1;
  }
  return sql.length;
};

const skipComment = (sql: string, start: number): number | null => {
  if (sql[start] === "-" && sql[start + 1] === "-") {
    const eol = sql.indexOf("\n", start);
    return eol === -1 ? sql.length : eol;
  }
  if (sql[start] === "/" && sql[start + 1] === "*") {
    const end = sql.indexOf("*/", start + 2);
    return end === -1 ? sql.length : end + 2;
  }
  return null;
};

const scanSql = (sql: string, onParam: (lowerName: string) => string, strip: boolean): string => {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const commentEnd = skipComment(sql, i);
    if (ch === "'") {
      const end = skipQuoted(sql, i);
      out += strip ? "''" : sql.slice(i, end);
      i = end;
    } else if (commentEnd !== null) {
      if (!strip) out += sql.slice(i, commentEnd);
      i = commentEnd;
    } else if (ch === ":" && sqlIdentStart(sql[i + 1] ?? "")) {
      let j = i + 2;
      while (j < sql.length && sqlIdentPart(sql[j] ?? "")) j += 1;
      out += onParam(sql.slice(i + 1, j).toLowerCase());
      i = j;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
};

export function stripSqlLiteralsAndComments(sql: string): string {
  return scanSql(sql, (name) => `:${name}`, true);
}

export function rewriteSqlParams(sql: string, replace: (lowerName: string) => string): string {
  return scanSql(sql, replace, false);
}
