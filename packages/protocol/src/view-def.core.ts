import { isJcsObject, pickOneOf } from "./object.core.js";
import type {
  RegistryColumnType,
  RegistryFieldClass,
  RegistryViewColumn,
  RegistryViewParam,
  ResolvedViewSpec,
  ViewColOpts,
  ViewSpec,
} from "./system.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

const COLUMN_TYPES: readonly RegistryColumnType[] = ["string", "int", "number", "boolean", "json"];
const FIELD_CLASSES: readonly RegistryFieldClass[] = ["key", "identity", "semantic", "volatile", "secret", "noise"];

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

const arrayOf = <T>(value: JcsValue | undefined, decode: (entry: JcsValue) => T | undefined): readonly T[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const entries: readonly JcsValue[] = value;
  const out = entries.map(decode).filter((entry: T | undefined): entry is T => entry !== undefined);
  return out.length === entries.length ? out : undefined;
};

const strArrayOf = (value: JcsValue | undefined): readonly string[] | undefined =>
  arrayOf(value, (entry) => (typeof entry === "string" ? entry : undefined));

const scalarValuesOf = (value: JcsValue | undefined): readonly (string | number | boolean)[] | undefined =>
  arrayOf(value, (entry) => (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean" ? entry : undefined));

interface ColumnScalars {
  readonly name: string;
  readonly type: RegistryColumnType;
  readonly field_class: RegistryFieldClass;
  readonly nullable: boolean | undefined;
}

const columnScalarsOf = (value: JcsObject): ColumnScalars | undefined => {
  const { name, type, field_class, nullable } = value;
  if (typeof name !== "string" || name.length === 0) return undefined;
  const colType = typeof type === "string" ? pickOneOf(COLUMN_TYPES, type) : undefined;
  const fieldClass = typeof field_class === "string" ? pickOneOf(FIELD_CLASSES, field_class) : undefined;
  if (colType === undefined || fieldClass === undefined) return undefined;
  if (nullable !== undefined && typeof nullable !== "boolean") return undefined;
  return { name, type: colType, field_class: fieldClass, nullable };
};

const columnOf = (value: JcsValue): RegistryViewColumn | undefined => {
  if (!isJcsObject(value)) return undefined;
  const scalars = columnScalarsOf(value);
  if (scalars === undefined) return undefined;
  const values = value["values"];
  const scalarValues = values === undefined ? undefined : scalarValuesOf(values);
  if (values !== undefined && scalarValues === undefined) return undefined;
  return viewColCore(scalars.name, scalars.type, scalars.field_class, { nullable: scalars.nullable, values: scalarValues });
};

const paramOf = (value: JcsValue): RegistryViewParam | undefined => {
  if (!isJcsObject(value)) return undefined;
  const { name, type, optional } = value;
  if (typeof name !== "string" || name.length === 0) return undefined;
  const paramType = typeof type === "string" ? pickOneOf(COLUMN_TYPES, type) : undefined;
  if (paramType === undefined) return undefined;
  if (optional !== undefined && typeof optional !== "boolean") return undefined;
  return { name, type: paramType, optional: optional === true };
};

const columnsOf = (value: JcsValue | undefined): readonly RegistryViewColumn[] | undefined => arrayOf(value, columnOf);

const paramsOf = (value: JcsValue | undefined): readonly RegistryViewParam[] | undefined => arrayOf(value, paramOf);

const nonEmptyStr = (value: JcsValue | undefined): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

interface ViewDefScalars {
  readonly id: string;
  readonly sql: string;
  readonly key_col: string;
  readonly key_cell?: string | undefined;
  readonly priority_col?: string | undefined;
  readonly root_only: boolean;
}

const viewDefScalarsOf = (raw: JcsObject): ViewDefScalars | undefined => {
  const id = nonEmptyStr(raw["id"]);
  const sql = nonEmptyStr(raw["sql"]);
  const key_col = nonEmptyStr(raw["key_col"]);
  const { key_cell, priority_col, root_only } = raw;
  if (id === undefined || sql === undefined || key_col === undefined || typeof root_only !== "boolean") return undefined;
  if (key_cell !== undefined && typeof key_cell !== "string") return undefined;
  if (priority_col !== undefined && typeof priority_col !== "string") return undefined;
  return {
    id,
    sql,
    key_col,
    ...(key_cell !== undefined ? { key_cell } : {}),
    ...(priority_col !== undefined ? { priority_col } : {}),
    root_only,
  };
};

type ViewDefCols = Pick<ViewSpec, "optional_params" | "fence_cols" | "volatile_cols" | "secret_cols" | "columns" | "params">;

const viewDefColsOf = (raw: JcsObject): ViewDefCols | undefined => {
  const optional_params = strArrayOf(raw["optional_params"]);
  const fence_cols = strArrayOf(raw["fence_cols"]);
  const volatile_cols = strArrayOf(raw["volatile_cols"]);
  const secret_cols = strArrayOf(raw["secret_cols"]);
  const columns = columnsOf(raw["columns"]);
  const params = raw["params"] === undefined ? undefined : paramsOf(raw["params"]);
  if (!optional_params || !fence_cols || !volatile_cols || !secret_cols || columns === undefined) return undefined;
  if (raw["params"] !== undefined && params === undefined) return undefined;
  return { optional_params, fence_cols, volatile_cols, secret_cols, columns, ...(params !== undefined ? { params } : {}) };
};

export const resolvedViewSpecOfJcsCore = (raw: JcsValue | undefined): ResolvedViewSpec | undefined => {
  if (!isJcsObject(raw)) return undefined;
  const scalars = viewDefScalarsOf(raw);
  const cols = viewDefColsOf(raw);
  if (scalars === undefined || cols === undefined) return undefined;
  return { ...scalars, ...cols };
};
