import { assertClosedKeys, optBool, optField, optStr, reqBool, reqNonEmptyStr, reqStr, reqStrArr } from "./decode.core.js";
import { contractFail } from "./diagnostics.core.js";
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

const COLUMN_TYPES: readonly RegistryColumnType[] = ["string", "int", "number", "boolean", "json"];
const FIELD_CLASSES: readonly RegistryFieldClass[] = ["key", "identity", "semantic", "volatile", "secret", "noise"];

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

const scalarValuesOf = (value: JcsValue): readonly (string | number | boolean)[] => {
  if (!isArrayOf(value)) return failDef("column values must be an array");
  return value.map((entry) => {
    if (typeof entry === "string" || typeof entry === "boolean") return entry;
    if (typeof entry === "number" && Number.isFinite(entry) && !Object.is(entry, -0)) return entry;
    return failDef("column values must be string, finite number, or boolean");
  });
};

const columnOf = (value: JcsValue): RegistryViewColumn => {
  if (!isJcsObject(value)) return failDef("column must be an object");
  assertClosedKeys(value, ["name", "type", "field_class", "nullable", "values"], "view def column");
  const type = typeof value["type"] === "string" ? pickOneOf(COLUMN_TYPES, value["type"]) : undefined;
  const fieldClass = typeof value["field_class"] === "string" ? pickOneOf(FIELD_CLASSES, value["field_class"]) : undefined;
  if (type === undefined) return failDef("column type is invalid");
  if (fieldClass === undefined) return failDef("column field_class is invalid");
  const nullable = optBool(value, "nullable", { label: "view def column nullable" });
  const values = value["values"] === undefined ? undefined : scalarValuesOf(value["values"]);
  return viewColCore(reqNonEmptyStr(value, "name", { label: "view def column name" }), type, fieldClass, { nullable, values });
};

const paramOf = (value: JcsValue): RegistryViewParam => {
  if (!isJcsObject(value)) return failDef("param must be an object");
  assertClosedKeys(value, ["name", "type", "optional"], "view def param");
  const type = typeof value["type"] === "string" ? pickOneOf(COLUMN_TYPES, value["type"]) : undefined;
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
  return {
    id: reqNonEmptyStr(raw, "id", { label: "view def id" }),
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
