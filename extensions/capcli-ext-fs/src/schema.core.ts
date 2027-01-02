import {
  assertClosedKeys,
  classifySchemaField,
  decodeSchemaNodeCore,
  hasOwn,
  isArrayOf,
  isJcsObject,
  isModuleIdCore,
  isModuleIdQualifiedCore,
  objectSchemaPropertiesCore,
  optBool,
  partitionByOfCore,
  reqBool,
  reqEnum,
  reqInt,
  reqNonEmptyStr,
  reqObj,
  reqObjArr,
  reqObjValue,
  reqStrArr,
  unwrapSchemaMeta,
  viewColCore,
} from "@capcli/protocol";
import type {
  BundleCellSchema,
  BundleMessageSchema,
  BundleSchema,
  BundleViewSchema,
  CellConcurrency,
  JcsObject,
  JcsValue,
  ModuleFields,
  RegistryColumnType,
  RegistryFieldClass,
  RegistryViewColumn,
  SchemaMetaMap,
  SchemaNode,
  TransitionPair,
} from "@capcli/protocol";
import { prefixedDecodeOpts } from "./transport.core.js";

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

const moduleFieldsOf = (record: JcsObject, entityName: string, path: string): ModuleFields => {
  const hasModule = record["module"] !== undefined;
  const hasVisibility = record["visibility"] !== undefined;
  if (!hasModule && !hasVisibility) return {};
  if (hasModule !== hasVisibility) return fail(`${path} module and visibility stamps must be supplied together`);
  const module = reqNonEmptyStr(record, "module", opts(`${path}.module`));
  const visibility = reqEnum(record, "visibility", ["public", "private"], opts(`${path}.visibility`));
  if (!isSnakeName(module) || module.includes("__")) return fail(`${path}.module ${JSON.stringify(module)} must be a snake_case module id`);
  if (!entityName.startsWith(`${module}__`))
    return fail(`${path} module stamp ${JSON.stringify(module)} does not prefix entity name ${JSON.stringify(entityName)}`);
  return { module, visibility };
};

const FORBIDDEN_META_NAMES: readonly string[] = Object.freeze(["__proto__", "constructor", "prototype", "con", "prn", "aux", "nul"]);

export const isSnakeName = (name: string): boolean => isModuleIdCore(name) || isModuleIdQualifiedCore(name);

const reqSnakeName = (name: string, path: string): string =>
  isSnakeName(name) ? name : fail(`${path} name ${JSON.stringify(name)} must be snake_case and not a reserved name`);

const nullRecord = <Value>(): Record<string, Value> => {
  const out: Record<string, Value> = {};
  Reflect.setPrototypeOf(out, null);
  return out;
};

const scalarOf = (value: unknown, label: string): string | number | boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : fail(`${label} must be a scalar`);

const metaMap = (value: JcsObject, key: string, path: string): SchemaMetaMap => {
  const record = reqObj(value, key, opts(path));
  const out = nullRecord<string | number | boolean>();
  for (const [entryKey, item] of Object.entries(record)) {
    if (FORBIDDEN_META_NAMES.includes(entryKey)) fail(`${path}.${entryKey} is a reserved name`);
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
  const rawRequireRight = record["require_right"];
  return {
    require_clean: reqBool(record, "require_clean", opts(`${path}.require_clean`)),
    ...(rawRequireRight !== undefined ? { require_right: reqNonEmptyStr(record, "require_right", opts(`${path}.require_right`)) } : {}),
    ...(transitions !== undefined ? { transitions } : {}),
    schema: schemaNode(record["schema"], `${path}.schema`),
  };
};

const cellSchema = (value: unknown, path: string, cellType: string): BundleCellSchema => {
  const record = reqObjValue(value, path, { fail });
  assertClosedKeys(
    record,
    ["schema_ver", "concurrency", "state_schema", "meta", "retired", "field_classes", "messages", "module", "visibility"],
    path,
    { fail },
  );
  const moduleFields = moduleFieldsOf(record, cellType, path);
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
    ...moduleFields,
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

const viewSchema = (value: unknown, path: string, viewId: string): BundleViewSchema => {
  const record = reqObjValue(value, path, { fail });
  assertClosedKeys(record, ["key_col", "key_cell", "optional_params", "columns", "module", "visibility"], path, { fail });
  const moduleFields = moduleFieldsOf(record, viewId, path);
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
    ...moduleFields,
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
    cells[key] = cellSchema(item, `$.cells.${key}`, key);
  }
  const viewsRecord = reqObj(record, "views", opts("$.views"));
  const views = nullRecord<BundleViewSchema>();
  for (const [key, item] of Object.entries(viewsRecord)) {
    reqSnakeName(key, "$.views");
    views[key] = viewSchema(item, `$.views.${key}`, key);
  }
  return { bundle_sha256: sha, cells, views };
}

function projectNodeValue(node: SchemaNode, value: JcsValue): JcsValue {
  const unwrapped = unwrapSchemaMeta(node).node;
  if (unwrapped.kind === "object") {
    if (isJcsObject(value)) return projectObjectFields(unwrapped.properties, value, null, true);
    if (isArrayOf<JcsValue>(value))
      return value.map((item) => (isJcsObject(item) ? projectObjectFields(unwrapped.properties, item, null, true) : item));
    return value;
  }
  if (unwrapped.kind === "array" && isArrayOf<JcsValue>(value)) {
    const items: JcsValue[] = [];
    for (const item of value) {
      if (isStripFieldClass(classifySchemaField(unwrapped.items))) continue;
      items.push(projectNodeValue(unwrapped.items, item));
    }
    return items;
  }
  return value;
}

function projectObjectFields(
  properties: Readonly<Record<string, SchemaNode>>,
  value: JcsObject,
  partitionBy: string | null,
  ancestorPick: boolean,
): JcsObject {
  const out = nullRecord<JcsValue>();
  for (const [key, child] of Object.entries(value)) {
    const node = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (node === undefined) {
      if (ancestorPick) out[key] = child;
      continue;
    }
    if (isStripFieldClass(classifySchemaField(node, { is_key: partitionBy !== null && key === partitionBy }))) continue;
    out[key] = projectNodeValue(node, child);
  }
  return out;
}

export function projectDoc(cell: BundleCellSchema, doc: JcsValue): JcsValue {
  if (!isJcsObject(doc)) return doc;
  const properties = objectSchemaPropertiesCore(cell.state_schema);
  if (properties === null) return {};
  return projectObjectFields(properties, doc, partitionByOfCore(cell.concurrency), false);
}

export function projectViewRow(columns: readonly RegistryViewColumn[], row: JcsObject): JcsObject {
  const out = nullRecord<JcsValue>();
  for (const column of columns) {
    if (!isPickFieldClass(column.field_class)) continue;
    const value = hasOwn(row, column.name) ? row[column.name] : undefined;
    if (value !== undefined) out[column.name] = value;
  }
  return out;
}
