import {
  classifySchemaField,
  decodeSchemaNodeCore,
  decodeStruct,
  hasOwn,
  isArrayOf,
  isJcsObject,
  isModuleIdCore,
  isModuleIdQualifiedCore,
  objectSchemaPropertiesCore,
  partitionByOfCore,
  pickOneOf,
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
const CONCURRENCY_MODES: readonly CellConcurrency["mode"][] = ["stateless", "singleton", "partitioned"];

export const isPickFieldClass = (fieldClass: RegistryFieldClass | undefined): boolean =>
  fieldClass !== undefined && PICK_FIELD_CLASSES.includes(fieldClass);

export const isStripFieldClass = (fieldClass: RegistryFieldClass | undefined): boolean =>
  fieldClass !== undefined && STRIP_FIELD_CLASSES.includes(fieldClass);

const opts = prefixedDecodeOpts("bundle.schema decode failed");
const fail = (message: string): never => opts("$").fail(message);

export const isSnakeName = (name: string): boolean => isModuleIdCore(name) || isModuleIdQualifiedCore(name);

const reqSnakeName = (name: string, path: string): string =>
  isSnakeName(name) ? name : fail(`${path} name ${JSON.stringify(name)} must be snake_case and not a reserved name`);

const nullRecord = <Value>(): Record<string, Value> => {
  const out: Record<string, Value> = {};
  Reflect.setPrototypeOf(out, null);
  return out;
};

const FORBIDDEN_META_NAMES: readonly string[] = Object.freeze(["__proto__", "constructor", "prototype", "con", "prn", "aux", "nul"]);

const scalarOf = (value: unknown, label: string): string | number | boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : fail(`${label} must be a scalar`);

const metaMap = (value: unknown, path: string): SchemaMetaMap => {
  if (!isJcsObject(value)) return fail(`${path} must be a plain object`);
  const out = nullRecord<string | number | boolean>();
  for (const [entryKey, item] of Object.entries(value)) {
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
  const spec = decodeStruct(
    value,
    {
      mode: { kind: "enum", values: CONCURRENCY_MODES, label: `${path}.mode` },
      partition_by: { kind: "string", optional: true, non_empty: true, label: `${path}.partition_by` },
    },
    { label: path, fail },
  );
  if (spec.mode !== "partitioned") {
    if (spec.partition_by !== undefined) return fail(`unknown ${path} key "partition_by"; closed schema allows only: mode`);
    return { mode: spec.mode };
  }
  if (spec.partition_by === undefined) return fail(`${path}.partition_by must be a non-empty string`);
  return { mode: spec.mode, partition_by: spec.partition_by };
};

const fieldClasses = (value: unknown, path: string): Readonly<Record<string, RegistryFieldClass>> => {
  if (!isJcsObject(value)) return fail(`${path} must be a plain object`);
  const out = nullRecord<RegistryFieldClass>();
  for (const key of Object.keys(value)) {
    for (const segment of key.split(".")) reqSnakeName(segment, `${path}.${key}`);
    const raw = value[key];
    const hit = typeof raw === "string" ? pickOneOf(FIELD_CLASSES, raw) : undefined;
    if (hit === undefined) return fail(`${path}.${key} must be one of: ${FIELD_CLASSES.join(", ")}`);
    out[key] = hit;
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

const optArray = <Item>(value: unknown, path: string, item: (value: unknown, path: string) => Item): readonly Item[] | undefined => {
  if (value === undefined) return undefined;
  if (!isArrayOf<unknown>(value)) return fail(`${path} must be an array`);
  return value.map((entry, index) => item(entry, `${path}[${index}]`));
};

const messageSchema = (value: unknown, path: string): BundleMessageSchema => {
  const spec = decodeStruct(
    value,
    {
      require_clean: { kind: "boolean", label: `${path}.require_clean` },
      require_right: { kind: "string", optional: true, non_empty: true, label: `${path}.require_right` },
      transitions: {
        kind: "custom",
        optional: true,
        decode: (raw) => optArray(raw, `${path}.transitions`, transitionPair),
      },
      schema: {
        kind: "custom",
        required_message: `${path}.schema must be a schema node object`,
        decode: (raw) => schemaNode(raw, `${path}.schema`),
      },
    },
    { label: path, fail },
  );
  return {
    require_clean: spec.require_clean,
    ...(spec.require_right !== undefined ? { require_right: spec.require_right } : {}),
    ...(spec.transitions !== undefined ? { transitions: spec.transitions } : {}),
    schema: spec.schema,
  };
};

const recordOf = <Value>(
  value: unknown,
  path: string,
  decodeEntry: (item: unknown, path: string, key: string) => Value,
): Record<string, Value> => {
  if (!isJcsObject(value)) return fail(`${path} must be a plain object`);
  const out = nullRecord<Value>();
  for (const [key, item] of Object.entries(value)) {
    reqSnakeName(key, path);
    out[key] = decodeEntry(item, `${path}.${key}`, key);
  }
  return out;
};

const cellSchema = (value: unknown, path: string): BundleCellSchema => {
  const spec = decodeStruct(
    value,
    {
      schema_ver: { kind: "int", min: 0, label: `${path}.schema_ver` },
      concurrency: {
        kind: "custom",
        required_message: `${path}.concurrency must be an object`,
        decode: (raw) => concurrency(raw, `${path}.concurrency`),
      },
      state_schema: {
        kind: "custom",
        nullable: true,
        required_message: `${path}.state_schema must be a schema node object`,
        decode: (raw) => schemaNode(raw, `${path}.state_schema`),
      },
      meta: { kind: "custom", optional: true, decode: (raw) => metaMap(raw, `${path}.meta`) },
      retired: { kind: "boolean", label: `${path}.retired` },
      field_classes: {
        kind: "custom",
        required_message: `${path}.field_classes must be a plain object`,
        decode: (raw) => fieldClasses(raw, `${path}.field_classes`),
      },
      messages: {
        kind: "custom",
        required_message: `${path}.messages must be a plain object`,
        decode: (raw) => recordOf(raw, `${path}.messages`, messageSchema),
      },
    },
    { label: path, fail },
  );
  return {
    schema_ver: spec.schema_ver,
    concurrency: spec.concurrency,
    state_schema: spec.state_schema,
    ...(spec.meta !== undefined ? { meta: spec.meta } : {}),
    retired: spec.retired,
    field_classes: spec.field_classes,
    messages: spec.messages,
  };
};

const viewColumn = (value: unknown, path: string): RegistryViewColumn => {
  const spec = decodeStruct(
    value,
    {
      name: { kind: "string", non_empty: true, label: `${path}.name` },
      type: { kind: "enum", values: COLUMN_TYPES, label: `${path}.type` },
      field_class: { kind: "enum", values: FIELD_CLASSES, label: `${path}.field_class` },
      nullable: { kind: "boolean", optional: true, label: `${path}.nullable` },
      values: {
        kind: "custom",
        optional: true,
        decode: (raw) => optArray(raw, `${path}.values`, scalarOf),
      },
    },
    { label: path, fail },
  );
  return viewColCore(spec.name, spec.type, spec.field_class, { nullable: spec.nullable, values: spec.values });
};

const viewSchema = (value: unknown, path: string): BundleViewSchema => {
  const spec = decodeStruct(
    value,
    {
      key_col: { kind: "string", non_empty: true, label: `${path}.key_col` },
      key_cell: { kind: "string", optional: true, non_empty: true, label: `${path}.key_cell` },
      optional_params: { kind: "array", items: { kind: "string" }, label: `${path}.optional_params` },
      columns: {
        kind: "array",
        label: `${path}.columns`,
        items: { kind: "custom", decode: (raw, label) => viewColumn(raw, label) },
      },
    },
    { label: path, fail },
  );
  const seenParams = new Set<string>();
  for (const param of spec.optional_params) {
    reqSnakeName(param, `${path}.optional_params`);
    if (seenParams.has(param)) fail(`${path}.optional_params duplicates ${JSON.stringify(param)}`);
    seenParams.add(param);
  }
  const seenColumns = new Set<string>();
  for (const column of spec.columns) {
    reqSnakeName(column.name, `${path}.columns`);
    if (seenColumns.has(column.name)) fail(`${path}.columns duplicates ${JSON.stringify(column.name)}`);
    seenColumns.add(column.name);
  }
  return {
    key_col: reqSnakeName(spec.key_col, `${path}.key_col`),
    ...(spec.key_cell !== undefined ? { key_cell: reqSnakeName(spec.key_cell, `${path}.key_cell`) } : {}),
    optional_params: spec.optional_params,
    columns: spec.columns,
  };
};

export function decodeBundleSchema(value: unknown): BundleSchema {
  const spec = decodeStruct(
    value,
    {
      bundle_sha256: {
        kind: "custom",
        nullable: true,
        required_message: "$.bundle_sha256 must be a string or null",
        decode: (raw) => (typeof raw === "string" ? raw : fail("$.bundle_sha256 must be a string or null")),
      },
      cells: { kind: "object", label: "$.cells" },
      views: { kind: "object", label: "$.views" },
    },
    { label: "$", fail },
  );
  const rootEntries: readonly (readonly [string, string])[] = [
    ...Object.keys(spec.cells).map((key): readonly [string, string] => [key, "$.cells"]),
    ...Object.keys(spec.views).map((key): readonly [string, string] => [`${key}.toon`, "$.views"]),
  ];
  const foldedSeen: string[] = [".last_error"];
  for (const [entry, path] of rootEntries) {
    const folded = entry.toLowerCase();
    if (foldedSeen.includes(folded)) fail(`${path} entry ${JSON.stringify(entry)} collides with another root entry`);
    foldedSeen.push(folded);
  }
  return {
    bundle_sha256: spec.bundle_sha256,
    cells: recordOf(spec.cells, "$.cells", cellSchema),
    views: recordOf(spec.views, "$.views", viewSchema),
  };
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
