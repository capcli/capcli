import type { ResolvedViewEntry } from "./engine.types.js";
import { isJcsObject, pickOneOf } from "./object.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

const COLUMN_TYPES: readonly string[] = ["string", "int", "number", "boolean", "json"];
const FIELD_CLASSES: readonly string[] = ["key", "identity", "semantic", "volatile", "secret", "noise"];

const strArrayOf = (value: JcsValue | undefined): readonly string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const entries: readonly JcsValue[] = value;
  const out = entries.filter((entry: JcsValue): entry is string => typeof entry === "string");
  return out.length === entries.length ? out : undefined;
};

const scalarValuesOf = (value: JcsValue | undefined): readonly (string | number | boolean)[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const entries: readonly JcsValue[] = value;
  const out = entries.filter(
    (entry: JcsValue): entry is string | number | boolean =>
      typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean",
  );
  return out.length === entries.length ? out : undefined;
};

const columnScalarsOf = (
  value: JcsObject,
): { name: string; type: string; fieldClass: string; nullable: boolean | undefined } | undefined => {
  const { name, type, field_class: fieldClass, nullable } = value;
  if (typeof name !== "string" || name.length === 0) return undefined;
  if (typeof type !== "string" || !COLUMN_TYPES.includes(type)) return undefined;
  if (typeof fieldClass !== "string" || !FIELD_CLASSES.includes(fieldClass)) return undefined;
  if (nullable !== undefined && typeof nullable !== "boolean") return undefined;
  return { name, type, fieldClass, nullable };
};

const columnOf = (value: JcsValue): ResolvedViewEntry["columns"][number] | undefined => {
  if (!isJcsObject(value)) return undefined;
  const scalars = columnScalarsOf(value);
  if (scalars === undefined) return undefined;
  const { name, type, fieldClass, nullable } = scalars;
  const values = value["values"];
  const scalarValues = values === undefined ? undefined : scalarValuesOf(values);
  if (values !== undefined && scalarValues === undefined) return undefined;
  return {
    name,
    type: pickOneOf(["string", "int", "number", "boolean", "json"] as const, type) ?? "string",
    field_class: pickOneOf(["key", "identity", "semantic", "volatile", "secret", "noise"] as const, fieldClass) ?? "semantic",
    ...(nullable !== undefined ? { nullable } : {}),
    ...(scalarValues !== undefined ? { values: scalarValues } : {}),
  };
};

const paramOf = (value: JcsValue): NonNullable<ResolvedViewEntry["params"]>[number] | undefined => {
  if (!isJcsObject(value)) return undefined;
  const { name, type, optional } = value;
  if (typeof name !== "string" || name.length === 0) return undefined;
  if (typeof type !== "string" || !COLUMN_TYPES.includes(type)) return undefined;
  if (optional !== undefined && typeof optional !== "boolean") return undefined;
  return {
    name,
    type: pickOneOf(["string", "int", "number", "boolean", "json"] as const, type) ?? "string",
    optional: optional === true,
  };
};

type ViewColumn = ResolvedViewEntry["columns"][number];
type ViewParam = NonNullable<ResolvedViewEntry["params"]>[number];

const columnsOf = (value: JcsValue | undefined): readonly ViewColumn[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const entries: readonly JcsValue[] = value;
  const out = entries.map(columnOf).filter((entry: ViewColumn | undefined): entry is ViewColumn => entry !== undefined);
  return out.length === entries.length ? out : undefined;
};

const paramsOf = (value: JcsValue | undefined): readonly ViewParam[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const entries: readonly JcsValue[] = value;
  const out = entries.map(paramOf).filter((entry: ViewParam | undefined): entry is ViewParam => entry !== undefined);
  return out.length === entries.length ? out : undefined;
};

interface ViewDefScalars {
  readonly id: string;
  readonly sql: string;
  readonly keyCol: string;
  readonly keyCell?: string | undefined;
  readonly priorityCol?: string | undefined;
  readonly rootOnly: boolean;
}

const nonEmptyStr = (value: JcsValue | undefined): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const viewDefScalarsOf = (raw: JcsObject): ViewDefScalars | undefined => {
  const id = nonEmptyStr(raw["id"]);
  const sql = nonEmptyStr(raw["sql"]);
  const keyCol = nonEmptyStr(raw["keyCol"]);
  const { keyCell, priorityCol, rootOnly } = raw;
  if (id === undefined || sql === undefined || keyCol === undefined || typeof rootOnly !== "boolean") return undefined;
  if (keyCell !== undefined && typeof keyCell !== "string") return undefined;
  if (priorityCol !== undefined && typeof priorityCol !== "string") return undefined;
  return {
    id,
    sql,
    keyCol,
    ...(keyCell !== undefined ? { keyCell } : {}),
    ...(priorityCol !== undefined ? { priorityCol } : {}),
    rootOnly,
  };
};

interface ViewDefCols {
  readonly optionalParams: readonly string[];
  readonly fenceCols: readonly string[];
  readonly volatileCols: readonly string[];
  readonly secretCols: readonly string[];
  readonly columns: readonly ViewColumn[];
  readonly params?: readonly ViewParam[] | undefined;
}

const viewDefStringColsOf = (
  raw: JcsObject,
): Pick<ViewDefCols, "optionalParams" | "fenceCols" | "volatileCols" | "secretCols"> | undefined => {
  const optionalParams = strArrayOf(raw["optionalParams"]);
  const fenceCols = strArrayOf(raw["fenceCols"]);
  const volatileCols = strArrayOf(raw["volatileCols"]);
  const secretCols = strArrayOf(raw["secretCols"]);
  if (!optionalParams || !fenceCols || !volatileCols || !secretCols) return undefined;
  return { optionalParams, fenceCols, volatileCols, secretCols };
};

const viewDefColsOf = (raw: JcsObject): ViewDefCols | undefined => {
  const stringCols = viewDefStringColsOf(raw);
  const columns = columnsOf(raw["columns"]);
  const params = raw["params"] === undefined ? undefined : paramsOf(raw["params"]);
  if (stringCols === undefined || columns === undefined) return undefined;
  if (raw["params"] !== undefined && params === undefined) return undefined;
  return { ...stringCols, columns, ...(params !== undefined ? { params } : {}) };
};

export const resolvedViewEntryOfJcsCore = (raw: JcsValue | undefined): ResolvedViewEntry | undefined => {
  if (!isJcsObject(raw)) return undefined;
  const scalars = viewDefScalarsOf(raw);
  const cols = viewDefColsOf(raw);
  if (scalars === undefined || cols === undefined) return undefined;
  return { ...scalars, ...cols };
};
