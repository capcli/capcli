import {
  type BundleCellSchema,
  type BundleMessageSchema,
  type BundleSchema,
  type BundleViewSchema,
  type JcsObject,
  type RegistryCellEntry,
  type RegistryFieldClass,
  type RegistryJson,
  type SchemaNode,
  assertClosedKeys,
  classifySchemaField,
  contractFail,
  fromEntries,
  objectEntries,
  objectSchemaPropertiesCore,
  optStrArr,
  partitionByOfCore,
  unwrapSchemaMeta,
} from "@capcli/protocol";

interface BundleSchemaFilters {
  readonly cellTypes?: readonly string[] | undefined;
  readonly views?: readonly string[] | undefined;
}

export function parseBundleSchemaPayloadCore(payload: JcsObject): BundleSchemaFilters {
  assertClosedKeys(payload, ["cell_types", "views"], "bundle.schema payload");
  const cellTypes = optStrArr(payload, "cell_types", { label: "bundle.schema payload cell_types" });
  const views = optStrArr(payload, "views", { label: "bundle.schema payload views" });
  if (cellTypes?.some((item) => item.length === 0)) contractFail("bundle.schema payload cell_types must be an array of non-empty strings");
  if (views?.some((item) => item.length === 0)) contractFail("bundle.schema payload views must be an array of non-empty strings");
  return {
    ...(cellTypes !== undefined ? { cellTypes } : {}),
    ...(views !== undefined ? { views } : {}),
  };
}

const walkFields = (
  properties: Readonly<Record<string, SchemaNode>>,
  prefix: string,
  partitionBy: string | null,
  ancestorSecret: boolean,
): readonly (readonly [string, RegistryFieldClass])[] =>
  objectEntries(properties).flatMap(([name, child]): readonly (readonly [string, RegistryFieldClass])[] => {
    const path = prefix.length === 0 ? name : `${prefix}.${name}`;
    const fieldClass = classifySchemaField(child, {
      is_key: prefix.length === 0 && partitionBy !== null && name === partitionBy,
      ancestor_secret: ancestorSecret,
    });
    const node = unwrapSchemaMeta(child).node;
    const nested = node.kind === "object" ? walkFields(node.properties, path, partitionBy, ancestorSecret || fieldClass === "secret") : [];
    return [[path, fieldClass], ...nested];
  });

const fieldClassesOf = (cell: RegistryCellEntry): Readonly<Record<string, RegistryFieldClass>> => {
  const properties = objectSchemaPropertiesCore(cell.state_schema);
  if (properties === null) return {};
  return fromEntries(walkFields(properties, "", partitionByOfCore(cell.concurrency), false));
};

const projectCell = (cell: RegistryCellEntry): BundleCellSchema => ({
  schema_ver: cell.schema_ver,
  concurrency: cell.concurrency,
  state_schema: cell.state_schema,
  ...(cell.meta !== undefined ? { meta: cell.meta } : {}),
  ...(cell.module !== undefined ? { module: cell.module } : {}),
  ...(cell.visibility !== undefined ? { visibility: cell.visibility } : {}),
  retired: cell.retired ?? false,
  field_classes: fieldClassesOf(cell),
  messages: fromEntries(
    objectEntries(cell.messages).map(([msgName, msg]): readonly [string, BundleMessageSchema] => {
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
}): BundleSchema {
  const { registry, bundleSha256, scopeKey, filters, matchRight } = input;
  if (registry === null || bundleSha256 === null) return { bundle_sha256: null, cells: {}, views: {} };
  const allCells = matchRight("view:journal");
  const cells = fromEntries(
    objectEntries(registry.cells).flatMap(([cellId, cell]): readonly (readonly [string, BundleCellSchema])[] => {
      if (filters.cellTypes !== undefined && !filters.cellTypes.includes(cellId)) return [];
      const visible = allCells || objectEntries(cell.messages).some(([msgName]) => matchRight(`emit:${cellId}.${msgName}`));
      return visible ? [[cellId, projectCell(cell)]] : [];
    }),
  );
  const views = fromEntries(
    objectEntries(registry.views).flatMap(([viewId, view]): readonly (readonly [string, BundleViewSchema])[] => {
      if (filters.views !== undefined && !filters.views.includes(viewId)) return [];
      if (view.root_only && scopeKey !== "*") return [];
      if (!matchRight(`view:${viewId}`)) return [];
      return [
        [
          viewId,
          {
            key_col: view.key_col,
            ...(view.key_cell !== undefined ? { key_cell: view.key_cell } : {}),
            ...(view.module !== undefined ? { module: view.module } : {}),
            ...(view.visibility !== undefined ? { visibility: view.visibility } : {}),
            optional_params: view.optional_params,
            columns: view.columns,
          },
        ],
      ];
    }),
  );
  return { bundle_sha256: bundleSha256, cells, views };
}
