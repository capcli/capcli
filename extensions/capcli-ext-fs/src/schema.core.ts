import { DiagCode, decodeSchemaNodeCore, isArrayOf, isJcsArray, isJcsObject, pickOneOf } from "@capcli/protocol";
import type {
  CellConcurrency,
  CellManifest,
  CellMessageManifest,
  JcsObject,
  JcsValue,
  RegistryColumnType,
  RegistryFieldClass,
  RegistryViewColumn,
  RegistryViewEntry,
  SchemaMetaMap,
  SchemaNode,
  TransitionPair,
} from "@capcli/protocol";
import { FsTransportError, asTransportError } from "./transport.core.js";
import type { RpcInvoker } from "./transport.types.js";

export type BundleMessageSchema = Omit<CellMessageManifest, "prefetch">;

export type BundleCellSchema = Pick<CellManifest, "schema_ver" | "concurrency" | "state_schema" | "meta" | "retired"> & {
  readonly field_classes: Readonly<Record<string, RegistryFieldClass>>;
  readonly messages: Readonly<Record<string, BundleMessageSchema>>;
};

export type BundleViewSchema = Pick<RegistryViewEntry, "key_col" | "key_cell" | "optional_params" | "columns">;

export interface BundleSchema {
  readonly bundle_sha256: string | null;
  readonly cells: Readonly<Record<string, BundleCellSchema>>;
  readonly views: Readonly<Record<string, BundleViewSchema>>;
}

const FIELD_CLASSES: readonly RegistryFieldClass[] = ["key", "identity", "semantic", "volatile", "secret", "noise"];
const COLUMN_TYPES: readonly RegistryColumnType[] = ["string", "int", "number", "boolean", "json"];
const PICK_CLASSES: readonly RegistryFieldClass[] = ["key", "identity", "semantic"];
const STRIP_CLASSES: readonly RegistryFieldClass[] = ["secret", "noise", "volatile"];

function fail(path: string, detail: string): never {
  throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, `bundle.schema decode failed at ${path}: ${detail}`);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !isArrayOf<unknown>(value);

const closedKeys = (value: Record<string, unknown>, allowed: readonly string[], path: string): void => {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(path, `unknown key ${JSON.stringify(key)}`);
};

const reqRecord = (value: unknown, path: string): Record<string, unknown> => (isRecord(value) ? value : fail(path, "expected object"));

const reqString = (value: unknown, path: string): string =>
  typeof value === "string" && value.length > 0 ? value : fail(path, "expected non-empty string");

const reqBool = (value: unknown, path: string): boolean => (typeof value === "boolean" ? value : fail(path, "expected boolean"));

const reqInt = (value: unknown, path: string): number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fail(path, "expected non-negative integer");

const stringArray = (value: unknown, path: string): readonly string[] => {
  if (!isArrayOf<unknown>(value)) return fail(path, "expected array");
  return value.map((item, index) => reqString(item, `${path}[${index}]`));
};

const metaMap = (value: unknown, path: string): SchemaMetaMap => {
  const record = reqRecord(value, path);
  const out: Record<string, string | number | boolean> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean")
      return fail(`${path}.${key}`, "expected string, number, or boolean");
    out[key] = item;
  }
  return out;
};

const schemaNode = (value: unknown, path: string): SchemaNode => {
  if (!isJcsObject(value)) return fail(path, "expected schema node object");
  return decodeSchemaNodeCore(value, path, (remedy) => fail(path, remedy), 0, { strictClosedObjects: true });
};

const concurrency = (value: unknown, path: string): CellConcurrency => {
  const record = reqRecord(value, path);
  const mode = record["mode"];
  if (mode === "stateless" || mode === "singleton") {
    closedKeys(record, ["mode"], path);
    return { mode };
  }
  if (mode === "partitioned") {
    closedKeys(record, ["mode", "partition_by"], path);
    return { mode, partition_by: reqString(record["partition_by"], `${path}.partition_by`) };
  }
  return fail(`${path}.mode`, "unknown concurrency mode");
};

const fieldClassOf = (value: unknown, path: string): RegistryFieldClass => {
  const fieldClass = typeof value === "string" ? pickOneOf(FIELD_CLASSES, value) : undefined;
  return fieldClass ?? fail(path, "unknown field class");
};

const fieldClasses = (value: unknown, path: string): Readonly<Record<string, RegistryFieldClass>> => {
  const record = reqRecord(value, path);
  const out: Record<string, RegistryFieldClass> = {};
  for (const [key, item] of Object.entries(record)) out[key] = fieldClassOf(item, `${path}.${key}`);
  return out;
};

const transitionPair = (value: unknown, path: string): TransitionPair => {
  if (!isArrayOf<unknown>(value) || value.length !== 2) return fail(path, "expected pair");
  return [reqString(value[0], `${path}[0]`), reqString(value[1], `${path}[1]`)];
};

const transitionsOf = (value: unknown, path: string): readonly TransitionPair[] | undefined => {
  if (value === undefined) return undefined;
  if (!isArrayOf<unknown>(value)) return fail(path, "expected array");
  return value.map((pair, index) => transitionPair(pair, `${path}[${index}]`));
};

const messageSchema = (value: unknown, path: string): BundleMessageSchema => {
  const record = reqRecord(value, path);
  closedKeys(record, ["require_clean", "require_right", "transitions", "schema"], path);
  const transitions = transitionsOf(record["transitions"], `${path}.transitions`);
  return {
    require_clean: reqBool(record["require_clean"], `${path}.require_clean`),
    ...(record["require_right"] !== undefined ? { require_right: reqString(record["require_right"], `${path}.require_right`) } : {}),
    ...(transitions !== undefined ? { transitions } : {}),
    schema: schemaNode(record["schema"], `${path}.schema`),
  };
};

const cellSchema = (value: unknown, path: string): BundleCellSchema => {
  const record = reqRecord(value, path);
  closedKeys(record, ["schema_ver", "concurrency", "state_schema", "meta", "retired", "field_classes", "messages"], path);
  const messagesRecord = reqRecord(record["messages"], `${path}.messages`);
  const messages: Record<string, BundleMessageSchema> = {};
  for (const [key, item] of Object.entries(messagesRecord)) messages[key] = messageSchema(item, `${path}.messages.${key}`);
  return {
    schema_ver: reqInt(record["schema_ver"], `${path}.schema_ver`),
    concurrency: concurrency(record["concurrency"], `${path}.concurrency`),
    state_schema: record["state_schema"] === null ? null : schemaNode(record["state_schema"], `${path}.state_schema`),
    ...(record["meta"] !== undefined ? { meta: metaMap(record["meta"], `${path}.meta`) } : {}),
    retired: reqBool(record["retired"], `${path}.retired`),
    field_classes: fieldClasses(record["field_classes"], `${path}.field_classes`),
    messages,
  };
};

const columnTypeOf = (value: unknown, path: string): RegistryColumnType => {
  const type = typeof value === "string" ? pickOneOf(COLUMN_TYPES, value) : undefined;
  return type ?? fail(path, "unknown column type");
};

const scalarValue = (value: unknown, path: string): string | number | boolean => {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  return fail(path, "expected string, number, or boolean");
};

const columnValues = (value: unknown, path: string): readonly (string | number | boolean)[] | undefined => {
  if (value === undefined) return undefined;
  if (!isArrayOf<unknown>(value)) return fail(path, "expected array");
  return value.map((item, index) => scalarValue(item, `${path}[${index}]`));
};

const viewColumn = (value: unknown, path: string): RegistryViewColumn => {
  const record = reqRecord(value, path);
  closedKeys(record, ["name", "type", "field_class", "nullable", "values"], path);
  const type = columnTypeOf(record["type"], `${path}.type`);
  const fieldClass = fieldClassOf(record["field_class"], `${path}.field_class`);
  const values = columnValues(record["values"], `${path}.values`);
  return {
    name: reqString(record["name"], `${path}.name`),
    type,
    field_class: fieldClass,
    ...(record["nullable"] !== undefined ? { nullable: reqBool(record["nullable"], `${path}.nullable`) } : {}),
    ...(values !== undefined ? { values } : {}),
  };
};

const viewSchema = (value: unknown, path: string): BundleViewSchema => {
  const record = reqRecord(value, path);
  closedKeys(record, ["key_col", "key_cell", "optional_params", "columns"], path);
  const columnsRaw = record["columns"];
  if (!isArrayOf<unknown>(columnsRaw)) return fail(`${path}.columns`, "expected array");
  return {
    key_col: reqString(record["key_col"], `${path}.key_col`),
    ...(record["key_cell"] !== undefined ? { key_cell: reqString(record["key_cell"], `${path}.key_cell`) } : {}),
    optional_params: stringArray(record["optional_params"], `${path}.optional_params`),
    columns: columnsRaw.map((item, index) => viewColumn(item, `${path}.columns[${index}]`)),
  };
};

export function decodeBundleSchema(value: unknown): BundleSchema {
  const record = reqRecord(value, "$");
  closedKeys(record, ["bundle_sha256", "cells", "views"], "$");
  const sha = record["bundle_sha256"];
  if (sha !== null && typeof sha !== "string") return fail("$.bundle_sha256", "expected string or null");
  const cellsRecord = reqRecord(record["cells"], "$.cells");
  const cells: Record<string, BundleCellSchema> = {};
  for (const [key, item] of Object.entries(cellsRecord)) cells[key] = cellSchema(item, `$.cells.${key}`);
  const viewsRecord = reqRecord(record["views"], "$.views");
  const views: Record<string, BundleViewSchema> = {};
  for (const [key, item] of Object.entries(viewsRecord)) views[key] = viewSchema(item, `$.views.${key}`);
  return { bundle_sha256: sha, cells, views };
}

export async function fetchBundleSchema(
  invoker: RpcInvoker,
  filters: { readonly cellTypes?: readonly string[]; readonly views?: readonly string[] } = {},
): Promise<BundleSchema> {
  const payload: JcsObject = {
    ...(filters.cellTypes !== undefined ? { cell_types: [...filters.cellTypes] } : {}),
    ...(filters.views !== undefined ? { views: [...filters.views] } : {}),
  };
  let raw: unknown;
  try {
    raw = await invoker.invoke("bundle.schema", payload);
  } catch (error) {
    throw asTransportError(error);
  }
  return decodeBundleSchema(raw);
}

const isPickClass = (fieldClass: RegistryFieldClass | undefined): boolean => fieldClass !== undefined && PICK_CLASSES.includes(fieldClass);

const isStripClass = (fieldClass: RegistryFieldClass | undefined): boolean =>
  fieldClass !== undefined && STRIP_CLASSES.includes(fieldClass);

const stripLeafNames = (classes: Readonly<Record<string, RegistryFieldClass>>): ReadonlySet<string> => {
  const names = new Set<string>();
  for (const [path, fieldClass] of Object.entries(classes))
    if (STRIP_CLASSES.includes(fieldClass)) names.add(path.slice(path.lastIndexOf(".") + 1));
  return names;
};

type FieldClasses = Readonly<Record<string, RegistryFieldClass>>;

const hasKeptDescendant = (classes: FieldClasses, childPath: string): boolean =>
  Object.keys(classes).some((candidate) => candidate.startsWith(`${childPath}.`) && isPickClass(classes[candidate]));

function keepChild(
  classes: FieldClasses,
  stripLeaves: ReadonlySet<string>,
  path: string,
  key: string,
  childPath: string,
  childClass: RegistryFieldClass | undefined,
): boolean {
  if (isPickClass(childClass)) return true;
  if (childClass !== undefined) return false;
  if (hasKeptDescendant(classes, childPath)) return true;
  return path.length > 0 && isPickClass(classes[path]) && !stripLeaves.has(key);
}

function projectArray(classes: FieldClasses, stripLeaves: ReadonlySet<string>, path: string, value: readonly JcsValue[]): JcsValue {
  const items: JcsValue[] = [];
  for (const item of value) {
    const projected = projectValue(classes, stripLeaves, path, item);
    if (projected !== undefined) items.push(projected);
  }
  return items;
}

function projectObject(classes: FieldClasses, stripLeaves: ReadonlySet<string>, path: string, value: JcsObject): JcsObject {
  const out: Record<string, JcsValue> = {};
  for (const [key, child] of Object.entries(value)) {
    const childPath = path.length === 0 ? key : `${path}.${key}`;
    const childClass = classes[childPath];
    if (childClass === undefined && stripLeaves.has(key) && path.length > 0 && classes[path] !== undefined) continue;
    const projected = projectValue(classes, stripLeaves, childPath, child);
    if (projected === undefined) continue;
    if (keepChild(classes, stripLeaves, path, key, childPath, childClass)) out[key] = projected;
  }
  return out;
}

function projectValue(classes: FieldClasses, stripLeaves: ReadonlySet<string>, path: string, value: JcsValue): JcsValue | undefined {
  if (isStripClass(classes[path])) return undefined;
  if (isJcsArray(value)) return projectArray(classes, stripLeaves, path, value);
  if (isJcsObject(value)) return projectObject(classes, stripLeaves, path, value);
  return value;
}

export function projectDoc(classes: FieldClasses, doc: JcsValue): JcsValue {
  if (!isJcsObject(doc)) return doc;
  return projectValue(classes, stripLeafNames(classes), "", doc) ?? {};
}

export function projectViewRow(columns: readonly RegistryViewColumn[], row: JcsObject): JcsObject {
  const out: Record<string, JcsValue> = {};
  for (const column of columns) {
    if (!PICK_CLASSES.includes(column.field_class)) continue;
    const value = row[column.name];
    if (value !== undefined) out[column.name] = value;
  }
  return out;
}
