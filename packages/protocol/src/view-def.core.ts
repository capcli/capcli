import { assertClosedKeys, optBool, optField, optStr, reqBool, reqNonEmptyStr, reqStr, reqStrArr } from "./decode.core.js";
import { contractFail } from "./diagnostics.core.js";
import { decodeModuleFieldsCore } from "./module.core.js";
import { isArrayOf, isJcsObject, pickOneOf } from "./object.core.js";
import type {
  RegistryColumnType,
  RegistryFieldClass,
  RegistryViewColumn,
  RegistryViewParam,
  ResolvedViewSpec,
  ViewColOpts,
} from "./system.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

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
  const strOpts = (key: string) => (labelled ? { label: `view def ${key}`, nonEmpty: true } : {});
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
      "module",
      "visibility",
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
    ...decodeModuleFieldsCore(raw, id, "view def"),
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
