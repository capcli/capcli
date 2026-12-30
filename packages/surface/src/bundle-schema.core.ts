import {
  type JcsObject,
  type RegistryCellEntry,
  type RegistryFieldClass,
  type RegistryJson,
  type RegistryViewColumn,
  type SchemaMetaMap,
  type SchemaNode,
  assertClosedKeys,
  contractFail,
  fromEntries,
  objectEntries,
  optStrArr,
} from "@capcli/protocol";

interface BundleSchemaFilters {
  readonly cellTypes?: readonly string[] | undefined;
  readonly views?: readonly string[] | undefined;
}

interface BundleSchemaProjection {
  readonly bundle_sha256: string | null;
  readonly cells: Readonly<Record<string, BundleSchemaCellProjection>>;
  readonly views: Readonly<Record<string, BundleSchemaViewProjection>>;
}

interface BundleSchemaCellProjection {
  readonly schema_ver: number;
  readonly concurrency: RegistryCellEntry["concurrency"];
  readonly state_schema: SchemaNode | null;
  readonly meta?: SchemaMetaMap | undefined;
  readonly retired: boolean;
  readonly field_classes: Readonly<Record<string, RegistryFieldClass>>;
  readonly messages: Readonly<Record<string, BundleSchemaMessageProjection>>;
}

interface BundleSchemaMessageProjection {
  readonly require_clean: boolean;
  readonly require_right?: string | undefined;
  readonly transitions?: readonly (readonly [string, string])[] | undefined;
  readonly schema: SchemaNode;
}

interface BundleSchemaViewProjection {
  readonly key_col: string;
  readonly key_cell?: string | undefined;
  readonly optional_params: readonly string[];
  readonly columns: readonly RegistryViewColumn[];
}

export function parseBundleSchemaPayloadCore(payload: JcsObject): BundleSchemaFilters {
  assertClosedKeys(payload, ["cell_types", "views"], "bundle.schema payload", { style: "key-suggest" });
  const cellTypes = optStrArr(payload, "cell_types", { label: "bundle.schema payload cell_types" });
  const views = optStrArr(payload, "views", { label: "bundle.schema payload views" });
  if (cellTypes?.some((item) => item.length === 0)) contractFail("bundle.schema payload cell_types must be an array of non-empty strings");
  if (views?.some((item) => item.length === 0)) contractFail("bundle.schema payload views must be an array of non-empty strings");
  return {
    ...(cellTypes !== undefined ? { cellTypes } : {}),
    ...(views !== undefined ? { views } : {}),
  };
}

interface UnwrappedNode {
  readonly node: SchemaNode;
  readonly secret: boolean;
  readonly noise: boolean;
  readonly volatile: boolean;
  readonly ref_cell: string | undefined;
}

const unwrapNode = (node: SchemaNode): UnwrappedNode => {
  let current = node;
  let secret = false;
  let noise = false;
  let volatile = false;
  let ref_cell: string | undefined;
  for (;;) {
    secret = secret || current.meta.secret === true;
    noise = noise || current.meta.noise === true;
    volatile = volatile || current.meta.volatile === true;
    ref_cell = ref_cell ?? current.meta.ref_cell;
    if (current.kind !== "optional" && current.kind !== "nullable") break;
    current = current.inner;
  }
  return { node: current, secret, noise, volatile, ref_cell };
};

const classifyField = (
  unwrapped: UnwrappedNode,
  topLevelName: string | null,
  partitionBy: string | null,
  ancestorSecret: boolean,
): RegistryFieldClass => {
  if (ancestorSecret || unwrapped.secret) return "secret";
  if (unwrapped.noise) return "noise";
  if (unwrapped.volatile) return "volatile";
  if (topLevelName !== null && partitionBy !== null && topLevelName === partitionBy) return "key";
  if (unwrapped.ref_cell !== undefined) return "identity";
  return "semantic";
};

const walkFields = (
  properties: Readonly<Record<string, SchemaNode>>,
  prefix: string,
  partitionBy: string | null,
  ancestorSecret: boolean,
): readonly (readonly [string, RegistryFieldClass])[] =>
  objectEntries(properties).flatMap(([name, child]): readonly (readonly [string, RegistryFieldClass])[] => {
    const path = prefix.length === 0 ? name : `${prefix}.${name}`;
    const unwrapped = unwrapNode(child);
    const fieldClass = classifyField(unwrapped, prefix.length === 0 ? name : null, partitionBy, ancestorSecret);
    const nested =
      unwrapped.node.kind === "object"
        ? walkFields(unwrapped.node.properties, path, partitionBy, ancestorSecret || fieldClass === "secret")
        : [];
    return [[path, fieldClass], ...nested];
  });

const fieldClassesOf = (cell: RegistryCellEntry): Readonly<Record<string, RegistryFieldClass>> => {
  if (cell.state_schema === null) return {};
  const root = unwrapNode(cell.state_schema).node;
  if (root.kind !== "object") return {};
  const partitionBy = cell.concurrency.mode === "partitioned" ? cell.concurrency.partition_by : null;
  return fromEntries(walkFields(root.properties, "", partitionBy, false));
};

const projectCell = (cell: RegistryCellEntry): BundleSchemaCellProjection => ({
  schema_ver: cell.schema_ver,
  concurrency: cell.concurrency,
  state_schema: cell.state_schema,
  ...(cell.meta !== undefined ? { meta: cell.meta } : {}),
  retired: cell.retired ?? false,
  field_classes: fieldClassesOf(cell),
  messages: fromEntries(
    objectEntries(cell.messages).map(([msgName, msg]): readonly [string, BundleSchemaMessageProjection] => {
      const transitions = msg.transitions ?? cell.transitions[msgName];
      return [
        msgName,
        {
          require_clean: msg.require_clean,
          ...(msg.require_right !== undefined ? { require_right: msg.require_right } : {}),
          ...(transitions !== undefined ? { transitions } : {}),
          schema: msg.schema,
        },
      ];
    }),
  ),
});

export function projectBundleSchemaCore(input: {
  readonly registry: RegistryJson | null;
  readonly bundleSha256: string | null;
  readonly scopeKey: string;
  readonly filters: BundleSchemaFilters;
  readonly matchRight: (requiredRight: string) => boolean;
}): BundleSchemaProjection {
  const { registry, bundleSha256, scopeKey, filters, matchRight } = input;
  if (registry === null || bundleSha256 === null) return { bundle_sha256: null, cells: {}, views: {} };
  const allCells = matchRight("view:journal");
  const cells = fromEntries(
    objectEntries(registry.cells).flatMap(([cellId, cell]): readonly (readonly [string, BundleSchemaCellProjection])[] => {
      if (filters.cellTypes !== undefined && !filters.cellTypes.includes(cellId)) return [];
      const visible = allCells || objectEntries(cell.messages).some(([msgName]) => matchRight(`emit:${cellId}.${msgName}`));
      return visible ? [[cellId, projectCell(cell)]] : [];
    }),
  );
  const views = fromEntries(
    objectEntries(registry.views).flatMap(([viewId, view]): readonly (readonly [string, BundleSchemaViewProjection])[] => {
      if (filters.views !== undefined && !filters.views.includes(viewId)) return [];
      if (view.root_only && scopeKey !== "*") return [];
      if (!matchRight(`view:${viewId}`)) return [];
      return [
        [
          viewId,
          {
            key_col: view.key_col,
            ...(view.key_cell !== undefined ? { key_cell: view.key_cell } : {}),
            optional_params: view.optional_params,
            columns: view.columns,
          },
        ],
      ];
    }),
  );
  return { bundle_sha256: bundleSha256, cells, views };
}
