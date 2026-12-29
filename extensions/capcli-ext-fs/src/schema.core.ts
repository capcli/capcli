import { decodeSchemaNodeCore, isArrayOf, isJcsObject } from "@capcli/protocol";
import type {
  CellConcurrency,
  CellManifest,
  CellMessageManifest,
  JcsObject,
  JcsValue,
  RegistryColumnType,
  RegistryFieldClass,
  RegistryViewColumn,
  SchemaMetaMap,
  SchemaNode,
  TransitionPair,
  ViewSpec,
} from "@capcli/protocol";
import { makeDecoder } from "./decode.core.js";

export type BundleMessageSchema = Omit<CellMessageManifest, "prefetch">;

export type BundleCellSchema = Pick<CellManifest, "schema_ver" | "concurrency" | "state_schema" | "meta" | "retired"> & {
  readonly field_classes: Readonly<Record<string, RegistryFieldClass>>;
  readonly messages: Readonly<Record<string, BundleMessageSchema>>;
};

export type BundleViewSchema = Pick<ViewSpec, "key_col" | "key_cell" | "optional_params" | "columns">;

export interface BundleSchema {
  readonly bundle_sha256: string | null;
  readonly cells: Readonly<Record<string, BundleCellSchema>>;
  readonly views: Readonly<Record<string, BundleViewSchema>>;
}

const FIELD_CLASSES: readonly RegistryFieldClass[] = ["key", "identity", "semantic", "volatile", "secret", "noise"];
const COLUMN_TYPES: readonly RegistryColumnType[] = ["string", "int", "number", "boolean", "json"];
const PICK_FIELD_CLASSES: readonly RegistryFieldClass[] = ["key", "identity", "semantic"];
const STRIP_FIELD_CLASSES: readonly RegistryFieldClass[] = ["secret", "noise", "volatile"];

export const isPickFieldClass = (fieldClass: RegistryFieldClass | undefined): boolean =>
  fieldClass !== undefined && PICK_FIELD_CLASSES.includes(fieldClass);

export const isStripFieldClass = (fieldClass: RegistryFieldClass | undefined): boolean =>
  fieldClass !== undefined && STRIP_FIELD_CLASSES.includes(fieldClass);

const { arrayOf, closedKeys, fail, optArrayOf, pickOf, reqBool, reqInt, reqRecord, reqScalar, reqString } = makeDecoder(
  (path, detail) => `bundle.schema decode failed at ${path}: ${detail}`,
);

const stringArray = (value: unknown, path: string): readonly string[] => arrayOf(value, path, reqString);

const metaMap = (value: unknown, path: string): SchemaMetaMap => {
  const record = reqRecord(value, path);
  const out: Record<string, string | number | boolean> = {};
  for (const [key, item] of Object.entries(record)) out[key] = reqScalar(item, `${path}.${key}`);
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

const fieldClassOf = (value: unknown, path: string): RegistryFieldClass => pickOf(FIELD_CLASSES, value, path, "unknown field class");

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

const transitionsOf = (value: unknown, path: string): readonly TransitionPair[] | undefined => optArrayOf(value, path, transitionPair);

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

const columnTypeOf = (value: unknown, path: string): RegistryColumnType => pickOf(COLUMN_TYPES, value, path, "unknown column type");

const columnValues = (value: unknown, path: string): readonly (string | number | boolean)[] | undefined =>
  optArrayOf(value, path, reqScalar);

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
  return {
    key_col: reqString(record["key_col"], `${path}.key_col`),
    ...(record["key_cell"] !== undefined ? { key_cell: reqString(record["key_cell"], `${path}.key_cell`) } : {}),
    optional_params: stringArray(record["optional_params"], `${path}.optional_params`),
    columns: arrayOf(record["columns"], `${path}.columns`, viewColumn),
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

type FieldClasses = Readonly<Record<string, RegistryFieldClass>>;

const hasStripAncestor = (classes: FieldClasses, ancestorPath: string, candidate: string): boolean => {
  const parts = candidate.split(".");
  const ancestorParts = ancestorPath.length === 0 ? [] : ancestorPath.split(".");
  for (let length = ancestorParts.length + 1; length < parts.length; length += 1)
    if (isStripFieldClass(classes[parts.slice(0, length).join(".")])) return true;
  return false;
};

const hasKeptDescendant = (classes: FieldClasses, childPath: string): boolean =>
  Object.keys(classes).some(
    (candidate) =>
      candidate.startsWith(`${childPath}.`) && isPickFieldClass(classes[candidate]) && !hasStripAncestor(classes, childPath, candidate),
  );

function projectArray(classes: FieldClasses, path: string, value: readonly JcsValue[], ancestorPick: boolean): JcsValue {
  const items: JcsValue[] = [];
  for (const item of value) {
    const projected = projectValue(classes, path, item, ancestorPick);
    if (projected !== undefined) items.push(projected);
  }
  return items;
}

function projectObject(classes: FieldClasses, path: string, value: JcsObject, ancestorPick: boolean): JcsObject {
  const out: Record<string, JcsValue> = {};
  for (const [key, child] of Object.entries(value)) {
    const childPath = path.length === 0 ? key : `${path}.${key}`;
    const projected = projectValue(classes, childPath, child, ancestorPick);
    if (projected === undefined) continue;
    if (isPickFieldClass(classes[childPath]) || ancestorPick || hasKeptDescendant(classes, childPath)) out[key] = projected;
  }
  return out;
}

function projectValue(classes: FieldClasses, path: string, value: JcsValue, ancestorPick: boolean): JcsValue | undefined {
  const fieldClass = path.length === 0 ? undefined : classes[path];
  if (isStripFieldClass(fieldClass)) return undefined;
  const pick = ancestorPick || isPickFieldClass(fieldClass);
  if (isArrayOf<JcsValue>(value)) return projectArray(classes, path, value, pick);
  if (isJcsObject(value)) return projectObject(classes, path, value, pick);
  return value;
}

export function projectDoc(classes: FieldClasses, doc: JcsValue): JcsValue {
  if (!isJcsObject(doc)) return doc;
  return projectValue(classes, "", doc, false) ?? {};
}

export function projectViewRow(columns: readonly RegistryViewColumn[], row: JcsObject): JcsObject {
  const out: Record<string, JcsValue> = {};
  for (const column of columns) {
    if (!isPickFieldClass(column.field_class)) continue;
    const value = row[column.name];
    if (value !== undefined) out[column.name] = value;
  }
  return out;
}
