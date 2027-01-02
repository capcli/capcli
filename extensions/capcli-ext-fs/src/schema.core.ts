import {
  classifySchemaField,
  decodeBundleSchema,
  fromEntries,
  hasOwn,
  isArrayOf,
  isJcsObject,
  objectSchemaPropertiesCore,
  partitionByOfCore,
  unwrapSchemaMeta,
} from "@capcli/protocol";
import type {
  BundleCellSchema,
  BundleSchema,
  JcsObject,
  JcsValue,
  RegistryFieldClass,
  RegistryViewColumn,
  SchemaNode,
} from "@capcli/protocol";
import { failDiag } from "./transport.core.js";

const PICK_FIELD_CLASSES: readonly RegistryFieldClass[] = ["key", "identity", "semantic"];
const STRIP_FIELD_CLASSES: readonly RegistryFieldClass[] = ["secret", "noise", "volatile"];

export const isPickFieldClass = (fieldClass: RegistryFieldClass | undefined): boolean =>
  fieldClass !== undefined && PICK_FIELD_CLASSES.includes(fieldClass);

export const isStripFieldClass = (fieldClass: RegistryFieldClass | undefined): boolean =>
  fieldClass !== undefined && STRIP_FIELD_CLASSES.includes(fieldClass);

export function decodeBundleSchemaFs(value: unknown): BundleSchema {
  return decodeBundleSchema(value, { fail: (message) => failDiag(`bundle.schema decode failed: ${message}`) });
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
  const entries: (readonly [string, JcsValue])[] = [];
  for (const [key, child] of Object.entries(value)) {
    const node = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (node === undefined) {
      if (ancestorPick) entries.push([key, child]);
      continue;
    }
    if (isStripFieldClass(classifySchemaField(node, { is_key: partitionBy !== null && key === partitionBy }))) continue;
    entries.push([key, projectNodeValue(node, child)]);
  }
  return fromEntries(entries);
}

export function projectDoc(cell: BundleCellSchema, doc: JcsValue): JcsValue {
  if (!isJcsObject(doc)) return doc;
  const properties = objectSchemaPropertiesCore(cell.state_schema);
  if (properties === null) return {};
  return projectObjectFields(properties, doc, partitionByOfCore(cell.concurrency), false);
}

export function projectViewRow(columns: readonly RegistryViewColumn[], row: JcsObject): JcsObject {
  const entries: (readonly [string, JcsValue])[] = [];
  for (const column of columns) {
    if (!isPickFieldClass(column.field_class)) continue;
    const value = hasOwn(row, column.name) ? row[column.name] : undefined;
    if (value !== undefined) entries.push([column.name, value]);
  }
  return fromEntries(entries);
}
