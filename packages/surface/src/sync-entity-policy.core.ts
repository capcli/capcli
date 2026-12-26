import {
  DiagCode,
  type ExternalViewSpec,
  type RegistryColumnType,
  type RegistryJson,
  type RegistryViewColumn,
  type RegistryViewEntry,
  type SchemaNode,
  createCapcliError,
  createNoActiveBundleError,
  objectEntries,
} from "@capcli/protocol";
import type { EntityPolicyConfig, EntityRecord } from "@dyffr/contracts";
import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core.js";

function extractRegistryViewEntryCore(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
  if (registry === null) throw createNoActiveBundleError(`view ${viewId}`);
  const entry = registry.views[viewId];
  if (entry === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown view ${viewId}` });
  return entry;
}
export function compileEntityPolicyConfigCore(entry: RegistryViewEntry): EntityPolicyConfig<EntityRecord> {
  const parts = partitionColumns(entry);
  return {
    key: entry.key_col,
    identity: parts.identity,
    volatile: parts.volatile,
    secret: parts.secret,
    noise: parts.noise,
    knownPaths: parts.knownPaths,
  };
}
function partitionColumns(entry: RegistryViewEntry): {
  readonly identity: readonly string[];
  readonly volatile: readonly string[];
  readonly secret: readonly string[];
  readonly noise: readonly string[];
  readonly knownPaths: readonly string[];
} {
  const identity: string[] = [];
  const volatile: string[] = [];
  const secret: string[] = [];
  const noise: string[] = [];
  const knownPaths: string[] = [];
  for (const col of entry.columns) {
    knownPaths.push(col.name);
    switch (col.field_class) {
      case "identity":
        identity.push(col.name);
        break;
      case "volatile":
        volatile.push(col.name);
        break;
      case "secret":
        secret.push(col.name);
        break;
      case "noise":
        noise.push(col.name);
        break;
    }
  }
  return { identity, volatile, secret, noise, knownPaths };
}
export function scalarFenceColsCore(entry: RegistryViewEntry): readonly string[] {
  const jsonCols = new Set(entry.columns.filter((col) => col.type === "json").map((col) => col.name));
  return entry.fence_cols.filter((col) => !jsonCols.has(col));
}
export function mergeFenceFieldsCore(fields: readonly string[] | undefined, entry: RegistryViewEntry): readonly string[] | undefined {
  if (fields === undefined) return fields;
  const merged = new Set(fields);
  for (const col of scalarFenceColsCore(entry)) merged.add(col);
  return [...merged];
}

export function resolveRegisteredViewEntryCore(registry: RegistryJson | null, viewId: string): RegistryViewEntry {
  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registry, viewId);
}

/** `<provider>.<view>` external target; null for plain SQL view ids. */
export function parseExternalViewTargetCore(target: string): { readonly provider: string; readonly view: string } | null {
  const match = /^([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)$/.exec(target);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  return { provider: match[1], view: match[2] };
}

export function resolveExternalViewSpecCore(registry: RegistryJson | null, target: string): ExternalViewSpec {
  if (registry === null) throw createNoActiveBundleError(`view ${target}`);
  const spec = registry.external_views?.[target];
  if (spec === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown external view ${target}; declare contracts/views/*.ts and run capcli verify`,
      culprit: "caller",
    });
  return spec;
}

const columnTypeOf = (node: SchemaNode): RegistryColumnType => {
  switch (node.kind) {
    case "primitive":
      return node.primitive === "int" || node.primitive === "number" || node.primitive === "boolean" ? node.primitive : "string";
    case "enum":
    case "literal":
      return typeof node.kind === "string" && node.kind === "literal" && typeof node.value === "number" ? "number" : "string";
    case "optional":
    case "nullable":
      return columnTypeOf(node.inner);
    default:
      return "json";
  }
};

const fieldClassOf = (node: SchemaNode, isKey: boolean): RegistryViewColumn["field_class"] => {
  if (isKey) return "key";
  if (node.meta.secret === true) return "secret";
  if (node.meta.volatile === true) return "volatile";
  if (node.meta.noise === true) return "noise";
  return "identity";
};

/** Synthesize the dyffr entity-policy entry for an ExternalView row schema. */
export function externalViewEntryCore(spec: ExternalViewSpec): RegistryViewEntry {
  const rowProps = spec.row.kind === "object" ? spec.row.properties : {};
  const names = Object.keys(rowProps);
  const keyCol = names.includes("id") ? "id" : (names[0] ?? "id");
  const columns: RegistryViewColumn[] = objectEntries(rowProps).map(([name, node]) => ({
    name,
    type: columnTypeOf(node),
    field_class: fieldClassOf(node, name === keyCol),
    ...(node.kind === "nullable" ? { nullable: true } : {}),
  }));
  const paramProps = spec.params.kind === "object" ? spec.params.properties : {};
  const required = spec.params.kind === "object" ? spec.params.required : [];
  return {
    key_col: keyCol,
    optional_params: Object.keys(paramProps).filter((name) => !required.includes(name)),
    params: objectEntries(paramProps).map(([name, node]) => ({
      name,
      type: columnTypeOf(node),
      optional: !required.includes(name),
    })),
    fence_cols: [],
    columns: columns.length > 0 ? columns : [{ name: keyCol, type: "string", field_class: "key" }],
  };
}
