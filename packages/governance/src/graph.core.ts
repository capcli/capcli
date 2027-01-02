import {
  AWAITING_APPROVAL_STATUS,
  type CellFixtureTurn,
  DiagCode,
  type Diagnostic,
  type ExternalViewSpec,
  type JcsObject,
  type JcsValue,
  type RegistryCellEntry,
  type RegistryJson,
  type SafeRetireMetrics,
  type SchemaNode,
  type StagedBundleArtifact,
  canonicalizeJcs,
  cmpLex,
  createDiagnostic,
  hasOwn,
  objectEntries,
  objectFields,
  objectValues,
  rankApprovalGateMessage,
  resolveModuleFieldsCore,
  schemaAtPath,
  unwrapSchema,
  validateSchemaNode,
} from "@capcli/protocol";
import { type PrefetchMapCore, diagCore, prefetchSlotsCore } from "./modules.core.js";

const viewDiag = (msg: string): Diagnostic => diagCore(DiagCode.E_VERIFY_VIEW, msg);

const isCellEdge = (edge: string): boolean => !edge.startsWith("io.") && !edge.startsWith("topic.");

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
      : [viewDiag(`external view registry key ${key} does not match ${spec.provider}.${spec.view}`)]),
    ...(hasOwn(registry.views, key)
      ? [viewDiag(`external view ${key} shadows SQL view ${key}; Views and ExternalViews are disjoint`)]
      : []),
  ]);

const cellProviderCollisionDiag = (cellId: string, provider: string): Diagnostic =>
  diagCore(
    DiagCode.E_VERIFY_VIEW,
    `cell ${cellId} collides with external view provider ${provider}; cell ids and view provider ids share the bare data-repair namespace and must be disjoint; rename the cell or the provider`,
  );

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
          .map((r) => diagCore(DiagCode.E_VERIFY_SCENARIO, `cell ${cid} ref targets unknown cell ${r.target_cell}`))),
    ...(sliced
      ? []
      : cell.outbound_edges
          .filter((edge) => isCellEdge(edge) && !hasOwn(registry.cells, edge))
          .map((edge) => diagCore(DiagCode.E_VERIFY_SCENARIO, `cell ${cid} outbound edge targets unknown cell ${edge}`))),
    ...checkPrefetchViews(registry, cid, cell.prefetch),
    ...objectEntries(cell.messages).flatMap(([msg, spec]) => checkPrefetchViews(registry, `${cid}.${msg}`, spec.prefetch)),
  ]),
  ...objectEntries(registry.views).flatMap(([vid, view]) =>
    view.key_cell !== undefined && !hasOwn(registry.cells, view.key_cell)
      ? [viewDiag(`view ${vid} key_cell references unknown cell ${view.key_cell}`)]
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
      diags.push(diagCore(DiagCode.E_VERIFY_SCENARIO, `cell ${id} duplicates ${prev[0]} without supersedes`));
      continue;
    }
    seen.set(fp, [id, cell]);
  }
  return diags;
}

export const goldenFixtureMapCore = (reg: RegistryJson): ReadonlyMap<string, CellFixtureTurn> =>
  new Map(
    objectEntries(reg.cells).flatMap(([cid, cell]) =>
      cell.fixtures.filter((f) => f.golden).map((f): readonly [string, CellFixtureTurn] => [`${cid}.${f.name}`, f]),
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
      .map((k) => viewDiag(`${where}: param ${k} is not a view param (declared: ${declared.join(",") || "none"})`)),
    ...declared
      .filter((k) => !bound.includes(k))
      .map((k) => viewDiag(`${where}: view param ${k} is unbound; unbound params must not silently widen the view`)),
  ];
  for (const [key, binding] of objectEntries(spec.params ?? {})) {
    if (binding.source === "const" || binding.path === undefined) continue;
    const root = binding.source === "payload" ? payloadSchema : cell.state_schema;
    if (root !== null && schemaAtPath(root, binding.path) === null) {
      diags.push(
        diagCore(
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
  external_views: Readonly<Record<string, ExternalViewSpec>>,
  viewProviders: readonly string[] | undefined,
  cellIds: readonly string[],
): readonly Diagnostic[] => [
  ...objectEntries(external_views).flatMap(([, spec]) =>
    viewProviders?.includes(spec.provider) === true
      ? []
      : [
          diagCore(
            DiagCode.E_VERIFY_VIEW,
            `external view ${spec.provider}.${spec.view} provider ${spec.provider} is not listed in system.manifest.view_providers[]`,
          ),
        ],
  ),
  ...cellIds.filter((cellId) => viewProviders?.includes(cellId) === true).map((cellId) => cellProviderCollisionDiag(cellId, cellId)),
];

const isStringSchema = (node: SchemaNode): boolean => {
  const u = unwrapSchema(node);
  if (u.kind === "primitive") return u.primitive === "string";
  if (u.kind === "literal") return typeof u.value === "string";
  return u.kind === "enum" && u.values.every((v) => typeof v === "string");
};

const canParkAtGate = (cell: RegistryCellEntry): boolean => {
  const status = objectFields(cell.state_schema)["status"];
  if (status === undefined) return false;
  const u = unwrapSchema(status);
  return u.kind === "enum" && u.values.includes(AWAITING_APPROVAL_STATUS);
};

const approvalFieldOk = (fieldSchema: SchemaNode, kind: string): boolean => {
  if (kind !== "approve") return isStringSchema(fieldSchema);
  const u = unwrapSchema(fieldSchema);
  return (
    (u.kind === "enum" && u.values.includes("approve")) ||
    (u.kind === "literal" && u.value === "approve") ||
    (u.kind === "primitive" && u.primitive === "string")
  );
};

const checkApprovalSender = (cid: string, cell: RegistryCellEntry): readonly Diagnostic[] => {
  if (!canParkAtGate(cell)) return [];
  const hit = Object.keys(cell.messages)
    .map((name) => {
      const spec = cell.messages[name];
      return {
        name,
        rank: spec === undefined ? -1 : rankApprovalGateMessage(name, spec, cell.transitions[name] ?? spec.transitions ?? []),
      };
    })
    .filter((e) => e.rank >= 0)
    .sort((a, b) => b.rank - a.rank)[0];
  if (hit === undefined) return [];
  const spec = cell.messages[hit.name];
  if (spec === undefined) return [];
  const sender = `permit approve -> ${cid}.${hit.name}`;
  if (spec.schema.kind !== "object")
    return [diagCore(DiagCode.E_VERIFY_COMPILE, `${sender}: approval payload schema must be an object schema`)];
  const partitionBy = cell.concurrency.mode === "partitioned" ? cell.concurrency.partition_by : null;
  const constructible = new Map<string, string>([
    ["gate_id", "string"],
    ["decision", "approve"],
    ...(partitionBy !== null ? [[partitionBy, "string"] as const] : []),
  ]);
  const diags: Diagnostic[] = [];
  for (const field of spec.schema.required) {
    if (!constructible.has(field)) {
      diags.push(
        diagCore(
          DiagCode.E_VERIFY_COMPILE,
          `${sender}: required field ${field} is not constructible by permit approve (constructible: ${[...constructible.keys()].join(",")}); add a default, make it optional, or remove it`,
        ),
      );
    }
  }
  for (const [field, kind] of constructible) {
    const fieldSchema = spec.schema.properties[field];
    if (fieldSchema !== undefined && !approvalFieldOk(fieldSchema, kind)) {
      diags.push(diagCore(DiagCode.E_VERIFY_COMPILE, `${sender}: field ${field} schema does not accept the permit-approve value`));
    }
  }
  return diags;
};

const checkWebhookSenders = (registry: RegistryJson): readonly Diagnostic[] =>
  objectEntries(registry.resources).flatMap(([rid, res]) => {
    const hook = res.webhook;
    if (hook === undefined || hook.payload_map === undefined) return [];
    const [cellId, msgName] = [hook.target.split(".")[0] ?? "", hook.target.split(".").slice(1).join(".")];
    const spec = registry.cells[cellId]?.messages[msgName];
    if (spec === undefined) return [diagCore(DiagCode.E_VERIFY_COMPILE, `webhook ${rid} -> ${hook.target}: unknown target message`)];
    if (spec.schema.kind !== "object") return [];
    const mapped = new Set(Object.keys(hook.payload_map));
    const sender = `webhook ${rid} -> ${hook.target}`;
    return [
      ...spec.schema.required
        .filter((f) => !mapped.has(f))
        .map((f) => diagCore(DiagCode.E_VERIFY_COMPILE, `${sender}: required field ${f} is not in payload_map`)),
      ...[...mapped]
        .filter((f) => !hasOwn(spec.schema.kind === "object" ? spec.schema.properties : {}, f))
        .map((f) => diagCore(DiagCode.E_VERIFY_COMPILE, `${sender}: payload_map field ${f} is not in target schema`)),
    ];
  });

export const checkInternalSendersCore = (registry: RegistryJson): readonly Diagnostic[] => [
  ...objectEntries(registry.cells).flatMap(([cid, cell]) => checkApprovalSender(cid, cell)),
  ...checkWebhookSenders(registry),
];

const rightCovered = (declared: readonly string[], right: string): boolean =>
  declared.some((d) => d === "*" || d === right || ((d.endsWith(".*") || d.endsWith(":*")) && right.startsWith(d.slice(0, -1))));

export const checkRightsVsSendsCore = (
  registry: RegistryJson,
  inferred_rights: Readonly<Record<string, readonly string[]>>,
): readonly Diagnostic[] =>
  objectEntries(inferred_rights).flatMap(([cid, inferred]) => {
    const cell = registry.cells[cid];
    if (cell === undefined) return [];
    const declared = cell.required_rights;
    const literal = inferred.filter((r) => !r.endsWith(":*"));
    const dynamicPrefixes = inferred.filter((r) => r.endsWith(":*")).map((r) => r.slice(0, -1));
    return [
      ...literal
        .filter((r) => !rightCovered(declared, r))
        .map((r) => diagCore(DiagCode.E_VERIFY_COMPILE, `cell ${cid} handler uses right ${r} without declaring it in .rights([...])`)),
      ...declared
        .filter((d) => !literal.some((r) => rightCovered([d], r)) && !dynamicPrefixes.some((p) => d.startsWith(p)))
        .map((d) => diagCore(DiagCode.E_VERIFY_COMPILE, `cell ${cid} declares unused right ${d}; remove it from .rights([...])`)),
      ...(declared.includes("view:*") && !dynamicPrefixes.includes("view:")
        ? [diagCore(DiagCode.E_VERIFY_COMPILE, `cell ${cid} declares wildcard view:*; declare explicit view:<id> rights`)]
        : []),
    ];
  });

const colValueOk = (type: string, value: JcsObject[string]): boolean => {
  if (value === null || type === "json") return true;
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  if (type === "int") return typeof value === "number" && Number.isSafeInteger(value);
  return typeof value === "number" && Number.isFinite(value);
};

interface FixtureCtx {
  readonly registry: RegistryJson;
  readonly cid: string;
  readonly cell: RegistryCellEntry;
  readonly fixture: RegistryCellEntry["fixtures"][number];
}

const checkFixturePrefetched = ({ registry, cid, cell, fixture }: FixtureCtx): readonly Diagnostic[] => {
  const slots = {
    ...(cell.prefetch ?? {}),
    ...(cell.messages[fixture.message]?.prefetch ?? {}),
  };
  return objectEntries(fixture.prefetched ?? {}).flatMap(([slot, data]) => {
    const binding = slots[slot];
    if (binding === undefined) {
      return [viewDiag(`fixture ${cid}.${fixture.name} prefetched.${slot} is not a declared prefetch slot`)];
    }
    const view = registry.views[binding.view_id];
    if (view === undefined) return [];
    const colNames = view.columns.map((c) => c.name);
    return data.items.flatMap((row, i) => {
      const keys = Object.keys(row);
      const where = `fixture ${cid}.${fixture.name} prefetched.${slot}[${i}] (view ${binding.view_id})`;
      return [
        ...keys
          .filter((k) => !colNames.includes(k))
          .map((k) => viewDiag(`${where}: row key ${k} is not a view column (${colNames.join(",")})`)),
        ...colNames.filter((k) => !keys.includes(k)).map((k) => viewDiag(`${where}: row is missing view column ${k}`)),
        ...view.columns
          .filter((c) => keys.includes(c.name) && !colValueOk(c.type, row[c.name] ?? null))
          .map((c) => viewDiag(`${where}: column ${c.name} must be ${c.type}`)),
      ];
    });
  });
};

const fixtureSchemaDiags = (cid: string, fixtureName: string, label: string, schema: SchemaNode, value: JcsValue): readonly Diagnostic[] =>
  validateSchemaNode(schema, value).map((err) => diagCore(DiagCode.E_VERIFY_COMPILE, `fixture ${cid}.${fixtureName} ${label} ${err}`));

const checkFixture = (ctx: FixtureCtx): readonly Diagnostic[] => {
  const { cid, cell, fixture } = ctx;
  const diags = [...checkFixturePrefetched(ctx)];
  const ver = fixture.schema_ver ?? cell.schema_ver;
  if (ver > cell.schema_ver) {
    diags.push(
      diagCore(DiagCode.E_VERIFY_COMPILE, `fixture ${cid}.${fixture.name} schemaVer ${ver} exceeds cell schema_ver ${cell.schema_ver}`),
    );
    return diags;
  }
  if (ver < cell.schema_ver) return diags;
  const msgSchema = cell.messages[fixture.message]?.schema ?? cell.subscribes[fixture.message]?.schema;
  if (msgSchema !== undefined) diags.push(...fixtureSchemaDiags(cid, fixture.name, "payload", msgSchema, fixture.payload));
  if (cell.state_schema !== null && fixture.state !== null)
    diags.push(...fixtureSchemaDiags(cid, fixture.name, "state", cell.state_schema, fixture.state));
  return diags;
};

export const checkFixturesCore = (registry: RegistryJson): readonly Diagnostic[] =>
  objectEntries(registry.cells).flatMap(([cid, cell]) =>
    cell.fixtures.flatMap((fixture) => checkFixture({ registry, cid, cell, fixture })),
  );

export const checkPartitionAndIndexesCore = (registry: RegistryJson): readonly Diagnostic[] =>
  objectEntries(registry.cells).flatMap(([cid, cell]) => {
    const diags: Diagnostic[] = [];
    if (cell.concurrency.mode === "partitioned") {
      const key = cell.concurrency.partition_by;
      const inState = hasOwn(objectFields(cell.state_schema), key);
      const inPayload = objectValues(cell.messages).some((m) => hasOwn(objectFields(m.schema), key));
      if (!inState && !inPayload) {
        diags.push(diagCore(DiagCode.E_VERIFY_COMPILE, `cell ${cid} partitioned("${key}") matches no state or message payload field`));
      }
    }
    for (const index of cell.indexes) {
      for (const path of typeof index === "string" ? [index] : index) {
        if (cell.state_schema !== null && schemaAtPath(cell.state_schema, path) === null) {
          diags.push(diagCore(DiagCode.E_VERIFY_COMPILE, `cell ${cid} index path ${path} not in state schema`));
        }
      }
    }
    return diags;
  });

export const checkSafeRetireCore = (
  prevRegistry: RegistryJson | null,
  nextRegistry: RegistryJson,
  liveMetrics: SafeRetireMetrics,
  liveCellsByCell: Readonly<Record<string, number>>,
): readonly Diagnostic[] => {
  if (prevRegistry === null) return [];
  const blockersOf = (id: string): number =>
    (liveCellsByCell[id] ?? 0) + (liveMetrics.queued_signals_by_cell[id] ?? 0) + (liveMetrics.pending_io_by_cell[id] ?? 0);
  const prevModules = [...new Set((prevRegistry.modules ?? []).map((entry) => entry.id))].sort();
  const moduleDiags = prevModules.flatMap((moduleId) => {
    const prevCells = Object.entries(prevRegistry.cells).filter(
      ([id]) => resolveModuleFieldsCore(prevRegistry, "cells", id).module === moduleId,
    );
    const dropped = prevCells.every(([id]) => nextRegistry.cells[id] === undefined);
    if (!dropped) return [];
    const blocked = prevCells.filter(([id]) => blockersOf(id) > 0).map(([id]) => id);
    return blocked.length === 0
      ? []
      : [
          diagCore(
            DiagCode.E_VERIFY_SCOPE,
            `cannot drop module ${moduleId}: live work remains on ${blocked.join(", ")}; retire the module cells explicitly first`,
            { culprit: "caller", measured: blocked.reduce((sum, id) => sum + blockersOf(id), 0), ceiling: 0 },
          ),
        ];
  });
  return [
    ...moduleDiags,
    ...Object.keys(prevRegistry.cells)
      .filter((id) => {
        const next = nextRegistry.cells[id];
        return next === undefined || next.retired === true;
      })
      .flatMap((id) =>
        (
          [
            [liveCellsByCell[id] ?? 0, "live cells"],
            [liveMetrics.queued_signals_by_cell[id] ?? 0, "queued signals"],
            [liveMetrics.pending_io_by_cell[id] ?? 0, "pending io"],
          ] as const
        ).flatMap(([count, label]) =>
          count > 0
            ? [
                diagCore(DiagCode.E_VERIFY_SCOPE, `cannot retire ${id}: ${count} ${label}`, {
                  culprit: "caller",
                  measured: count,
                  ceiling: 0,
                }),
              ]
            : [],
        ),
      ),
  ];
};

export const checkRegistryGraphDiagsCore = (
  staged: StagedBundleArtifact,
  slice_cell?: string,
  inferred_rights: Readonly<Record<string, readonly string[]>> = {},
): readonly Diagnostic[] => [
  ...checkRefReachabilityCore(staged.registry, slice_cell !== undefined),
  ...detectNearDuplicateCellsCore(staged.registry),
  ...checkInternalSendersCore(staged.registry),
  ...checkPrefetchParamsCore(staged.registry),
  ...checkRightsVsSendsCore(staged.registry, inferred_rights),
  ...checkFixturesCore(staged.registry),
  ...checkPartitionAndIndexesCore(staged.registry),
];
