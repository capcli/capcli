import {
  DiagCode,
  type Diagnostic,
  type ExternalViewSpec,
  type JcsValue,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryJson,
  type SchemaNode,
  canonicalizeJcs,
  cmpLex,
  createDiagnostic,
  hasOwn,
  objectEntries,
  schemaAtPath,
} from "@capcli/protocol";
import { type PrefetchMapCore, prefetchSlotsCore } from "./modules.core.js";

const isCellEdge = (edge: string): boolean => !edge.startsWith("io.") && !edge.startsWith("topic.");

export const graphDiagCore = (code: typeof DiagCode.E_VERIFY_COMPILE | typeof DiagCode.E_VERIFY_VIEW, msg: string): Diagnostic =>
  createDiagnostic({ code, remedy: msg, culprit: "cell" });

const SCHEMA_SHAPE_MAP: Readonly<Record<SchemaNode["kind"], (node: SchemaNode) => JcsValue>> = {
  primitive: (n) => (n.kind === "primitive" ? ["p", n.primitive] : null),
  enum: (n) => (n.kind === "enum" ? ["e", [...n.values].sort((a, b) => cmpLex(String(a), String(b)))] : null),
  literal: (n) => (n.kind === "literal" ? ["l", n.value] : null),
  array: (n) => (n.kind === "array" ? ["a", schemaShape(n.items)] : null),
  object: (n) =>
    n.kind === "object"
      ? [
          "o",
          objectEntries(n.properties)
            .sort(([a], [b]) => cmpLex(a, b))
            .map(([k, v]) => [k, schemaShape(v)]),
          [...n.required].sort(cmpLex),
        ]
      : null,
  optional: (n) => (n.kind === "optional" ? ["?", schemaShape(n.inner)] : null),
  nullable: (n) => (n.kind === "nullable" ? ["n", schemaShape(n.inner)] : null),
  io_reply: (n) => (n.kind === "io_reply" ? ["io", n.resource, n.op] : null),
  opaque: (n) => (n.kind === "opaque" ? ["opaque"] : null),
};

const schemaShape = (node: SchemaNode): JcsValue => SCHEMA_SHAPE_MAP[node.kind](node);

const checkPrefetchViews = (registry: RegistryJson, label: string, prefetch: PrefetchMapCore | undefined): readonly Diagnostic[] =>
  prefetchSlotsCore(prefetch).flatMap(({ slot, view_id: p_view_id }) =>
    hasOwn(registry.views, p_view_id)
      ? []
      : [
          createDiagnostic({
            code: DiagCode.E_VERIFY_VIEW,
            remedy:
              registry.external_views !== undefined && hasOwn(registry.external_views, p_view_id)
                ? `cell ${label} prefetch.${slot} references external view ${p_view_id}; Cell.prefetch[] accepts SQL Views only, ExternalViews are banned from prefetch`
                : `cell ${label} prefetch.${slot} references non-workspace view ${p_view_id}`,
            culprit: "cell",
          }),
        ],
  );

const checkExternalViewRegistryCore = (registry: RegistryJson): readonly Diagnostic[] =>
  objectEntries(registry.external_views ?? {}).flatMap(([key, spec]) => [
    ...(key === `${spec.provider}.${spec.view}`
      ? []
      : [
          createDiagnostic({
            code: DiagCode.E_VERIFY_VIEW,
            remedy: `external view registry key ${key} does not match ${spec.provider}.${spec.view}`,
            culprit: "cell",
          }),
        ]),
    ...(hasOwn(registry.views, key)
      ? [
          createDiagnostic({
            code: DiagCode.E_VERIFY_VIEW,
            remedy: `external view ${key} shadows SQL view ${key}; Views and ExternalViews are disjoint`,
            culprit: "cell",
          }),
        ]
      : []),
  ]);

const cellProviderCollisionDiag = (cellId: string, provider: string): Diagnostic =>
  createDiagnostic({
    code: DiagCode.E_VERIFY_VIEW,
    remedy: `cell ${cellId} collides with external view provider ${provider}; cell ids and view provider ids share the bare data-repair namespace and must be disjoint; rename the cell or the provider`,
    culprit: "cell",
  });

const checkCellProviderCollisionsCore = (registry: RegistryJson): readonly Diagnostic[] => {
  const providers = new Set(objectEntries(registry.external_views ?? {}).map(([, spec]) => spec.provider));
  return Object.keys(registry.cells)
    .filter((cellId) => providers.has(cellId))
    .map((cellId) => cellProviderCollisionDiag(cellId, cellId));
};

export const checkRefReachabilityCore = (registry: RegistryJson, sliced = false): readonly Diagnostic[] => [
  ...checkExternalViewRegistryCore(registry),
  ...checkCellProviderCollisionsCore(registry),
  ...objectEntries(registry.cells).flatMap(([cid, cell]) => [
    ...(sliced
      ? []
      : cell.refs
          .filter((r) => !hasOwn(registry.cells, r.target_cell))
          .map((r) =>
            createDiagnostic({
              code: DiagCode.E_VERIFY_SCENARIO,
              remedy: `cell ${cid} ref targets unknown cell ${r.target_cell}`,
              culprit: "cell",
            }),
          )),
    ...(sliced
      ? []
      : cell.outbound_edges
          .filter((edge) => isCellEdge(edge) && !hasOwn(registry.cells, edge))
          .map((edge) =>
            createDiagnostic({
              code: DiagCode.E_VERIFY_SCENARIO,
              remedy: `cell ${cid} outbound edge targets unknown cell ${edge}`,
              culprit: "cell",
            }),
          )),
    ...checkPrefetchViews(registry, cid, cell.prefetch),
    ...objectEntries(cell.messages).flatMap(([msg, spec]) => checkPrefetchViews(registry, `${cid}.${msg}`, spec.prefetch)),
  ]),
  ...objectEntries(registry.views).flatMap(([vid, view]) =>
    view.key_cell !== undefined && !hasOwn(registry.cells, view.key_cell)
      ? [
          createDiagnostic({
            code: DiagCode.E_VERIFY_VIEW,
            remedy: `view ${vid} key_cell references unknown cell ${view.key_cell}`,
            culprit: "cell",
          }),
        ]
      : [],
  ),
];

export function detectNearDuplicateCellsCore(registry: RegistryJson): readonly Diagnostic[] {
  const seen = new Map<string, readonly [string, RegistryCellEntry]>();
  const diags: Diagnostic[] = [];
  const active = objectEntries(registry.cells)
    .filter(([, cell]) => !cell.retired && Object.keys(cell.messages).length > 0)
    .sort(([a], [b]) => cmpLex(a, b));
  for (const [id, cell] of active) {
    const fp = canonicalizeJcs({
      msgs: Object.keys(cell.messages).sort(cmpLex),
      state: cell.state_schema === null ? null : schemaShape(cell.state_schema),
    });
    const prev = seen.get(fp);
    if (prev !== undefined && prev[1].supersedes !== id && cell.supersedes !== prev[0]) {
      diags.push(
        createDiagnostic({
          code: DiagCode.E_VERIFY_SCENARIO,
          remedy: `cell ${id} duplicates ${prev[0]} without supersedes`,
          culprit: "cell",
        }),
      );
      continue;
    }
    seen.set(fp, [id, cell]);
  }
  return diags;
}

export const goldenFixtureMapCore = (reg: RegistryJson): ReadonlyMap<string, RegistryFixtureEntry> =>
  new Map(
    objectEntries(reg.cells).flatMap(([cid, cell]) =>
      cell.fixtures.filter((f) => f.golden).map((f): readonly [string, RegistryFixtureEntry] => [`${cid}.${f.name}`, f]),
    ),
  );

const viewParamNames = (registry: RegistryJson, viewId: string): readonly string[] => {
  const view = registry.views[viewId];
  if (view === undefined) return [];
  return view.params !== undefined ? view.params.map((p) => p.name) : view.optional_params;
};

const checkPrefetchBinding = (input: {
  readonly registry: RegistryJson;
  readonly cid: string;
  readonly cell: RegistryCellEntry;
  readonly label: string;
  readonly slot: string;
  readonly spec: {
    readonly view_id: string;
    readonly params?: Readonly<Record<string, { readonly source: string; readonly path?: string }>> | undefined;
  };
  readonly payloadSchema: SchemaNode | null;
}): readonly Diagnostic[] => {
  const { registry, cid, cell, label, slot, spec, payloadSchema } = input;
  const view = registry.views[spec.view_id];
  if (view === undefined) return [];
  const declared = viewParamNames(registry, spec.view_id);
  const bound = Object.keys(spec.params ?? {});
  const where = `${label} prefetch.${slot} -> view ${spec.view_id}`;
  const diags: Diagnostic[] = [
    ...bound
      .filter((k) => !declared.includes(k))
      .map((k) =>
        graphDiagCore(DiagCode.E_VERIFY_VIEW, `${where}: param ${k} is not a view param (declared: ${declared.join(",") || "none"})`),
      ),
    ...declared
      .filter((k) => !bound.includes(k))
      .map((k) =>
        graphDiagCore(DiagCode.E_VERIFY_VIEW, `${where}: view param ${k} is unbound; unbound params must not silently widen the view`),
      ),
  ];
  for (const [key, binding] of objectEntries(spec.params ?? {})) {
    if (binding.source === "const" || binding.path === undefined) continue;
    const root = binding.source === "payload" ? payloadSchema : cell.state_schema;
    if (root !== null && schemaAtPath(root, binding.path) === null) {
      diags.push(
        graphDiagCore(
          DiagCode.E_VERIFY_VIEW,
          `${where}: param ${key} path ${binding.source}.${binding.path} not in ${binding.source} schema of ${cid}`,
        ),
      );
    }
  }
  return diags;
};

export const checkPrefetchParamsCore = (registry: RegistryJson): readonly Diagnostic[] =>
  objectEntries(registry.cells).flatMap(([cid, cell]) => [
    ...objectEntries(cell.prefetch ?? {}).flatMap(([slot, spec]) =>
      checkPrefetchBinding({ registry, cid, cell, label: cid, slot, spec, payloadSchema: null }),
    ),
    ...objectEntries(cell.messages).flatMap(([msg, spec]) =>
      objectEntries(spec.prefetch ?? {}).flatMap(([slot, binding]) =>
        checkPrefetchBinding({ registry, cid, cell, label: `${cid}.${msg}`, slot, spec: binding, payloadSchema: spec.schema }),
      ),
    ),
  ]);

export const checkExternalViewProvidersCore = (
  externalViews: Readonly<Record<string, ExternalViewSpec>>,
  viewProviders: readonly string[] | undefined,
  cellIds: readonly string[],
): readonly Diagnostic[] => [
  ...objectEntries(externalViews).flatMap(([, spec]) =>
    viewProviders?.includes(spec.provider) === true
      ? []
      : [
          createDiagnostic({
            code: DiagCode.E_VERIFY_VIEW,
            remedy: `external view ${spec.provider}.${spec.view} provider ${spec.provider} is not listed in system.manifest.view_providers[]`,
            culprit: "cell",
          }),
        ],
  ),
  ...cellIds.filter((cellId) => viewProviders?.includes(cellId) === true).map((cellId) => cellProviderCollisionDiag(cellId, cellId)),
];
