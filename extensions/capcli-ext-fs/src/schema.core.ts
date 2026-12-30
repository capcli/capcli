import {
  assertClosedKeys,
  decodeSchemaNodeCore,
  fromEntries,
  isArrayOf,
  isJcsObject,
  optBool,
  reqBool,
  reqEnum,
  reqInt,
  reqNonEmptyStr,
  reqObj,
  reqObjArr,
  reqObjValue,
  reqStrArr,
  viewColCore,
} from "@capcli/protocol";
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
import { prefixedDecodeOpts } from "./transport.core.js";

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

const opts = prefixedDecodeOpts("bundle.schema decode failed");
const fail = (message: string): never => opts("$").fail(message);

const SNAKE_NAME = /^[a-z][a-z0-9_]*$/;
const FORBIDDEN_NAMES: readonly string[] = Object.freeze(["__proto__", "constructor", "prototype", "con", "prn", "aux", "nul"]);

export const isSnakeName = (name: string): boolean => SNAKE_NAME.test(name) && !FORBIDDEN_NAMES.includes(name);

const reqSnakeName = (name: string, path: string): string =>
  isSnakeName(name) ? name : fail(`${path} name ${JSON.stringify(name)} must be snake_case and not a reserved name`);

const nullRecord = <Value>(): Record<string, Value> => fromEntries<Value>([]);

const scalarOf = (value: unknown, label: string): string | number | boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : fail(`${label} must be a scalar`);

const metaMap = (value: JcsObject, key: string, path: string): SchemaMetaMap => {
  const record = reqObj(value, key, opts(path));
  const out = nullRecord<string | number | boolean>();
  for (const [entryKey, item] of Object.entries(record)) {
    if (FORBIDDEN_NAMES.includes(entryKey)) fail(`${path}.${entryKey} is a reserved name`);
    out[entryKey] = scalarOf(item, `${path}.${entryKey}`);
  }
  return out;
};

const schemaNode = (value: unknown, path: string): SchemaNode => {
  if (!isJcsObject(value)) return fail(`${path} must be a schema node object`);
  return decodeSchemaNodeCore(value, path, (remedy) => fail(`${path}: ${remedy}`), 0);
};

const concurrency = (value: unknown, path: string): CellConcurrency => {
  const record = reqObjValue(value, path, { fail });
  const mode = reqEnum(record, "mode", ["stateless", "singleton", "partitioned"], opts(`${path}.mode`));
  if (mode !== "partitioned") {
    assertClosedKeys(record, ["mode"], path, { fail });
    return { mode };
  }
  assertClosedKeys(record, ["mode", "partition_by"], path, { fail });
  return { mode, partition_by: reqNonEmptyStr(record, "partition_by", opts(`${path}.partition_by`)) };
};

const fieldClasses = (record: JcsObject, path: string): Readonly<Record<string, RegistryFieldClass>> => {
  const classesRecord = reqObj(record, "field_classes", opts(path));
  const out = nullRecord<RegistryFieldClass>();
  for (const key of Object.keys(classesRecord)) {
    for (const segment of key.split(".")) reqSnakeName(segment, `${path}.${key}`);
    out[key] = reqEnum(classesRecord, key, FIELD_CLASSES, opts(`${path}.${key}`));
  }
  return out;
};

const transitionPair = (value: unknown, path: string): TransitionPair => {
  if (!isArrayOf<unknown>(value) || value.length !== 2) return fail(`${path} must be a pair`);
  const [from, to] = value;
  if (typeof from !== "string" || from.length === 0 || typeof to !== "string" || to.length === 0)
    return fail(`${path} must be a pair of non-empty strings`);
  return [from, to];
};

const optArray = <Item>(
  record: JcsObject,
  key: string,
  path: string,
  item: (value: unknown, path: string) => Item,
): readonly Item[] | undefined => {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!isArrayOf<unknown>(value)) return fail(`${path} must be an array`);
  return value.map((entry, index) => item(entry, `${path}[${index}]`));
};

const transitionsOf = (record: JcsObject, path: string): readonly TransitionPair[] | undefined =>
  optArray(record, "transitions", path, transitionPair);

const messageSchema = (value: unknown, path: string): BundleMessageSchema => {
  const record = reqObjValue(value, path, { fail });
  assertClosedKeys(record, ["require_clean", "require_right", "transitions", "schema"], path, { fail });
  const transitions = transitionsOf(record, `${path}.transitions`);
  const requireRight = record["require_right"];
  return {
    require_clean: reqBool(record, "require_clean", opts(`${path}.require_clean`)),
    ...(requireRight !== undefined ? { require_right: reqNonEmptyStr(record, "require_right", opts(`${path}.require_right`)) } : {}),
    ...(transitions !== undefined ? { transitions } : {}),
    schema: schemaNode(record["schema"], `${path}.schema`),
  };
};

const cellSchema = (value: unknown, path: string): BundleCellSchema => {
  const record = reqObjValue(value, path, { fail });
  assertClosedKeys(record, ["schema_ver", "concurrency", "state_schema", "meta", "retired", "field_classes", "messages"], path, { fail });
  const messagesRecord = reqObj(record, "messages", opts(`${path}.messages`));
  const messages = nullRecord<BundleMessageSchema>();
  for (const [key, item] of Object.entries(messagesRecord)) {
    reqSnakeName(key, `${path}.messages`);
    messages[key] = messageSchema(item, `${path}.messages.${key}`);
  }
  return {
    schema_ver: reqInt(record, "schema_ver", { ...opts(`${path}.schema_ver`), min: 0 }),
    concurrency: concurrency(record["concurrency"], `${path}.concurrency`),
    state_schema: record["state_schema"] === null ? null : schemaNode(record["state_schema"], `${path}.state_schema`),
    ...(record["meta"] !== undefined ? { meta: metaMap(record, "meta", `${path}.meta`) } : {}),
    retired: reqBool(record, "retired", opts(`${path}.retired`)),
    field_classes: fieldClasses(record, `${path}.field_classes`),
    messages,
  };
};

const columnValues = (record: JcsObject, path: string): readonly (string | number | boolean)[] | undefined =>
  optArray(record, "values", path, scalarOf);

const viewColumn = (value: JcsObject, path: string): RegistryViewColumn => {
  assertClosedKeys(value, ["name", "type", "field_class", "nullable", "values"], path, { fail });
  return viewColCore(
    reqNonEmptyStr(value, "name", opts(`${path}.name`)),
    reqEnum(value, "type", COLUMN_TYPES, opts(`${path}.type`)),
    reqEnum(value, "field_class", FIELD_CLASSES, opts(`${path}.field_class`)),
    { nullable: optBool(value, "nullable", opts(`${path}.nullable`)), values: columnValues(value, `${path}.values`) },
  );
};

const viewSchema = (value: unknown, path: string): BundleViewSchema => {
  const record = reqObjValue(value, path, { fail });
  assertClosedKeys(record, ["key_col", "key_cell", "optional_params", "columns"], path, { fail });
  const keyCell = record["key_cell"];
  const optionalParams = reqStrArr(record, "optional_params", opts(`${path}.optional_params`));
  const seenParams = new Set<string>();
  for (const param of optionalParams) {
    reqSnakeName(param, `${path}.optional_params`);
    if (seenParams.has(param)) fail(`${path}.optional_params duplicates ${JSON.stringify(param)}`);
    seenParams.add(param);
  }
  const columns = reqObjArr(record, "columns", opts(`${path}.columns`)).map((column, index) =>
    viewColumn(column, `${path}.columns[${index}]`),
  );
  const seenColumns = new Set<string>();
  for (const column of columns) {
    reqSnakeName(column.name, `${path}.columns`);
    if (seenColumns.has(column.name)) fail(`${path}.columns duplicates ${JSON.stringify(column.name)}`);
    seenColumns.add(column.name);
  }
  return {
    key_col: reqSnakeName(reqNonEmptyStr(record, "key_col", opts(`${path}.key_col`)), `${path}.key_col`),
    ...(keyCell !== undefined
      ? { key_cell: reqSnakeName(reqNonEmptyStr(record, "key_cell", opts(`${path}.key_cell`)), `${path}.key_cell`) }
      : {}),
    optional_params: optionalParams,
    columns,
  };
};

export function decodeBundleSchema(value: unknown): BundleSchema {
  const record = reqObjValue(value, "$", { fail });
  assertClosedKeys(record, ["bundle_sha256", "cells", "views"], "$", { fail });
  const sha = record["bundle_sha256"];
  if (sha !== null && typeof sha !== "string") return fail("$.bundle_sha256 must be a string or null");
  const cellsRecord = reqObj(record, "cells", opts("$.cells"));
  const cells = nullRecord<BundleCellSchema>();
  const rootEntries: readonly (readonly [string, string])[] = [
    ...Object.keys(cellsRecord).map((key): readonly [string, string] => [key, "$.cells"]),
    ...Object.keys(reqObj(record, "views", opts("$.views"))).map((key): readonly [string, string] => [`${key}.toon`, "$.views"]),
  ];
  const foldedSeen: string[] = [".last_error"];
  for (const [entry, path] of rootEntries) {
    const folded = entry.toLowerCase();
    if (foldedSeen.includes(folded)) fail(`${path} entry ${JSON.stringify(entry)} collides with another root entry`);
    foldedSeen.push(folded);
  }
  for (const [key, item] of Object.entries(cellsRecord)) {
    reqSnakeName(key, "$.cells");
    cells[key] = cellSchema(item, `$.cells.${key}`);
  }
  const viewsRecord = reqObj(record, "views", opts("$.views"));
  const views = nullRecord<BundleViewSchema>();
  for (const [key, item] of Object.entries(viewsRecord)) {
    reqSnakeName(key, "$.views");
    views[key] = viewSchema(item, `$.views.${key}`);
  }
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
  const out = nullRecord<JcsValue>();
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
  const out = nullRecord<JcsValue>();
  for (const column of columns) {
    if (!isPickFieldClass(column.field_class)) continue;
    const value = row[column.name];
    if (value !== undefined) out[column.name] = value;
  }
  return out;
}
