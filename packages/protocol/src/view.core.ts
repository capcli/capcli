import type { ServerProjection } from "./cli.types.js";
import { FROZEN_LIMITS, TAINT_VALUES, assertEntityId } from "./constants.core.js";
import { NON_EMPTY_STRING_SPEC, OPTIONAL_STRING_SPEC, assertClosedKeys, decodeStruct, optField } from "./decode.core.js";
import { DiagCode, contractFail, createCapcliError } from "./diagnostics.core.js";
import type { ViewEnvelope } from "./engine.types.js";
import { canonicalizeJcs } from "./jcs.core.js";
import type { QueryRouteRequest, QueryRouteResult, ServerHealth, ServerHealthLive } from "./protocol.types.js";
import { fromEntries, isArrayOf, isJcsObject, objectEntries, pickOneOf } from "./record.core.js";
import type {
  RegistryColumnType,
  RegistryFieldClass,
  RegistryViewColumn,
  RegistryViewParam,
  ResolvedViewSpec,
  ViewKeyFields,
  ViewSpec,
} from "./system.types.js";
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

export const normalizeViewKeyFieldsCore = (fields: ViewKeyFields): ViewKeyFields => ({
  key_col: fields.key_col,
  ...optField("key_cell", fields.key_cell),
  ...optField("priority_col", fields.priority_col),
  optional_params: fields.optional_params,
});

export function viewKeyFieldsCore(raw: JcsObject, labelled: boolean): ViewKeyFields {
  const obj = decodeStruct(
    {
      key_col: raw["key_col"],
      key_cell: raw["key_cell"],
      priority_col: raw["priority_col"],
      optional_params: raw["optional_params"],
    },
    {
      key_col: {
        kind: "string",
        non_empty: labelled,
        label: labelled ? "view def key_col" : "key_col",
      },
      key_cell: {
        kind: "string",
        optional: true,
        non_empty: labelled,
        label: labelled ? "view def key_cell" : "key_cell",
      },
      priority_col: {
        kind: "string",
        optional: true,
        non_empty: labelled,
        label: labelled ? "view def priority_col" : "priority_col",
      },
      optional_params: {
        kind: "array",
        items: { kind: "string" },
        label: labelled ? "view def optional_params" : "optional_params",
      },
    },
    { label: "view def" },
  );
  return normalizeViewKeyFieldsCore(obj);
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
  const field_class = typeof value["field_class"] === "string" ? pickOneOf(VIEW_FIELD_CLASSES, value["field_class"]) : undefined;
  if (type === undefined) return failDef("column type is invalid");
  if (field_class === undefined) return failDef("column field_class is invalid");
  const obj = decodeStruct(
    { nullable: value["nullable"], name: value["name"] },
    {
      nullable: { kind: "boolean", optional: true, label: "view def column nullable" },
      name: { kind: "string", non_empty: true, label: "view def column name" },
    },
    { label: "view def column" },
  );
  const values = value["values"] === undefined ? undefined : scalarValuesOf(value["values"]);
  return viewColCore(obj.name, type, field_class, { nullable: obj.nullable, values });
};

const paramOf = (value: JcsValue): RegistryViewParam => {
  if (!isJcsObject(value)) return failDef("param must be an object");
  assertClosedKeys(value, ["name", "type", "optional"], "view def param");
  const type = typeof value["type"] === "string" ? pickOneOf(VIEW_COLUMN_TYPES, value["type"]) : undefined;
  if (type === undefined) return failDef("param type is invalid");
  const obj = decodeStruct(
    { name: value["name"], optional: value["optional"] },
    {
      name: { kind: "string", non_empty: true, label: "view def param name" },
      optional: { kind: "boolean", label: "view def param optional" },
    },
    { label: "view def param" },
  );
  return { name: obj.name, type, optional: obj.optional };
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
  const head = decodeStruct(
    { id: raw["id"], sql: raw["sql"] },
    {
      id: { kind: "string", non_empty: true },
      sql: { kind: "string", non_empty: true },
    },
    { label: "view def" },
  );
  const keyFields = viewKeyFieldsCore(raw, true);
  const params = raw["params"] !== undefined ? objArrOf(raw, "params", paramOf) : undefined;
  const tail = decodeStruct(
    {
      fence_cols: raw["fence_cols"],
      volatile_cols: raw["volatile_cols"],
      secret_cols: raw["secret_cols"],
      root_only: raw["root_only"],
    },
    {
      fence_cols: { kind: "array", items: { kind: "string" } },
      volatile_cols: { kind: "array", items: { kind: "string" } },
      secret_cols: { kind: "array", items: { kind: "string" } },
      root_only: { kind: "boolean" },
    },
    { label: "view def" },
  );
  return {
    id: head.id,
    sql: head.sql,
    ...keyFields,
    ...(params !== undefined ? { params } : {}),
    fence_cols: tail.fence_cols,
    volatile_cols: tail.volatile_cols,
    secret_cols: tail.secret_cols,
    root_only: tail.root_only,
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
  const opts = decodeStruct(
    {
      max_taint: params["max_taint"],
      min_commit_seq: params["min_commit_seq"],
      limit: params["limit"],
      cursor: params["cursor"],
      after_key: params["after_key"],
      cut_key: params["cut_key"],
    },
    {
      max_taint: { kind: "enum", optional: true, values: ["clean", "untrusted"] as const },
      min_commit_seq: { kind: "int", optional: true, min: 0 },
      limit: { kind: "int", optional: true, min: 1 },
      cursor: OPTIONAL_STRING_SPEC,
      after_key: OPTIONAL_STRING_SPEC,
      cut_key: OPTIONAL_STRING_SPEC,
    },
    { label: "query.route" },
  );
  const def = resolvedViewSpecOfJcsCore(params["def"]);
  const head = decodeStruct(
    { provider: params["provider"], view: params["view"], scope_key: params["scope_key"], params: params["params"] },
    {
      provider: NON_EMPTY_STRING_SPEC,
      view: NON_EMPTY_STRING_SPEC,
      scope_key: NON_EMPTY_STRING_SPEC,
      params: { kind: "object" },
    },
    { label: "query.route" },
  );
  return {
    ...head,
    ...optField("max_taint", opts.max_taint),
    ...optField("min_commit_seq", opts.min_commit_seq),
    ...optField("limit", opts.limit),
    ...optField("cursor", opts.cursor),
    ...optField("def", def),
    ...optField("after_key", opts.after_key),
    ...optField("cut_key", opts.cut_key),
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

const ROOT_ONLY_TABLE_RE = /\bpending_applies\b/i;

export const viewSqlIsRootOnlyCore = (sql: string): boolean => ROOT_ONLY_TABLE_RE.test(stripSqlLiteralsAndComments(sql));

export function buildViewDefinition(viewId: string, sql: string, entry: ViewSpec): ResolvedViewSpec {
  if (viewId.length === 0 || sql.length === 0 || entry.key_col.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid view definition ${viewId}`, culprit: "engine" });
  return {
    id: viewId,
    sql,
    key_col: entry.key_col,
    ...(entry.key_cell !== undefined ? { key_cell: entry.key_cell } : {}),
    ...(entry.priority_col !== undefined ? { priority_col: entry.priority_col } : {}),
    optional_params: entry.optional_params,
    ...(entry.params !== undefined ? { params: entry.params } : {}),
    fence_cols: entry.fence_cols,
    volatile_cols: entry.volatile_cols,
    secret_cols: entry.secret_cols,
    root_only: entry.root_only || viewSqlIsRootOnlyCore(sql),
    columns: entry.columns,
  };
}

export function rewriteSqlParams(sql: string, replace: (lowerName: string) => string): string {
  return scanSql(sql, replace, false);
}
