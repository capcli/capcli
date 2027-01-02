import { type CellCountRecord, type EngineScopedCounts, moduleFieldsOfCore } from "@capcli/engine";
import {
  type AttentionSnapshot,
  type BundleCellSchema,
  type BundleMessageSchema,
  type BundleSchema,
  type BundleViewSchema,
  type CapsCellEntry,
  type CapsModuleEntry,
  type CapsResourceEntry,
  type CapsResult,
  type DriftEntry,
  FROZEN_LIMITS,
  type JcsObject,
  type QueuedApplyRow,
  type RegistryCellEntry,
  type RegistryFieldClass,
  type RegistryJson,
  type SchemaNode,
  type ServerHealth,
  type ServerProjection,
  TOKEN_CAGE,
  type ViewSpec,
  assertClosedKeys,
  canonicalizeJcs,
  classifySchemaField,
  cmpLex,
  contractFail,
  estimateTokenCountCore,
  fromEntries,
  objectEntries,
  objectSchemaPropertiesCore,
  optStrArr,
  partitionByOfCore,
  projectServerHealthCore,
  unwrapSchemaMeta,
  utf8Bytes,
  viewColCore,
} from "@capcli/protocol";
import {
  assertKnownModuleCore,
  entityModuleOwnerCore,
  isPrivateCellCore,
  isPrivateResourceCore,
  isPrivateViewCore,
  moduleIdsOfRegistryCore,
  qualifiedModuleOwnerCore,
  toJcsObjectCore,
} from "./policy.core.js";
import type { CellCoverageSummary, CoveragePermitInput } from "./surface.types.js";

export function projectServersCore(
  health: readonly (ServerHealth & { readonly id: string })[],
  commitSeq: number,
): readonly ServerProjection[] {
  return health.map((entry) => projectServerHealthCore(entry.id, entry, commitSeq));
}

function firstSentenceCore(doc: string): string {
  const trimmed = doc.trim().replace(/\s+/g, " ");
  const endIdx = trimmed.search(/[.!?](?:\s|$)/);
  const sentence = endIdx === -1 ? trimmed : trimmed.slice(0, endIdx + 1);
  if (sentence.length <= FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS) return sentence;
  return `${sentence.slice(0, FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS - 3)}...`;
}

function resolveCellSummaryCore(entry: RegistryCellEntry): string {
  return entry.summary !== undefined && entry.summary.length > 0 ? entry.summary : firstSentenceCore(entry.doc);
}

export function summarizeCoverage(
  permit: CoveragePermitInput,
  cellId: string,
  cellEntry: RegistryCellEntry,
  matchRight: (grantedRights: readonly string[], requiredRight: string) => boolean,
  scopeKey?: string,
): CellCoverageSummary {
  const covered: string[] = [];
  const missing: { readonly msg: string; readonly missing_right: string }[] = [];
  const perMessage: Record<string, { readonly covered: boolean; readonly missing_right?: string }> = {};
  for (const [msg, spec] of objectEntries(cellEntry.messages)) {
    const reqRight = spec.require_right ?? `emit:${cellId}.${msg}`;
    let missingRight: string | undefined;
    if (!matchRight(permit.rights, reqRight)) missingRight = reqRight;
    else if (spec.require_clean && permit.taint !== "clean") missingRight = "taint:clean";
    else if (scopeKey !== undefined && scopeKey !== "*" && permit.scope_key !== "*" && permit.scope_key !== scopeKey) {
      missingRight = `scope:${scopeKey}`;
    }
    if (missingRight === undefined) {
      covered.push(msg);
      perMessage[msg] = { covered: true };
    } else {
      missing.push({ msg, missing_right: missingRight });
      perMessage[msg] = { covered: false, missing_right: missingRight };
    }
  }
  return { covered, missing, total: covered.length + missing.length, perMessage };
}

function inCellSlice(registry: RegistryJson, cellId: string, sliceCell: string): boolean {
  if (cellId === sliceCell) return true;
  const target = registry.cells[sliceCell];
  if (target === undefined) return false;
  return target.refs.some((r) => r.target_cell === cellId) || target.outbound_edges.includes(cellId);
}

function sliceMembershipOf(
  registry: RegistryJson | null,
  slice: string | undefined,
  sliceModule: string | undefined,
  cellId: string,
): boolean | undefined {
  if (slice === undefined) return undefined;
  if (sliceModule !== undefined) return entityModuleOwnerCore(registry, "cells", cellId) === sliceModule;
  return registry !== null && inCellSlice(registry, cellId, slice);
}

const DEFAULT_CAPS_LIMIT = 5;

export const AWAITING_APPROVAL = "awaiting_approval";

interface CapsModuleRow extends CapsModuleEntry {
  readonly attention: number;
}

function capsModuleRowsCore(
  registry: RegistryJson | null,
  liveMap: ReadonlyMap<string, CellCountRecord>,
  ambiguousByResource: Readonly<Record<string, number>>,
): readonly CapsModuleRow[] {
  return moduleIdsOfRegistryCore(registry).map((moduleId): CapsModuleRow => {
    const cells = objectEntries(registry?.cells ?? {}).filter(([cellId]) => entityModuleOwnerCore(registry, "cells", cellId) === moduleId);
    const quarantined = cells.reduce((sum, [cellId]) => sum + (liveMap.get(cellId)?.quarantined ?? 0), 0);
    const dlq = cells.reduce((sum, [cellId]) => sum + (liveMap.get(cellId)?.dlq ?? 0), 0);
    const ambiguous = Object.keys(registry?.resources ?? {})
      .filter((resourceId) => qualifiedModuleOwnerCore(registry, resourceId) === moduleId)
      .reduce((sum, resourceId) => sum + (ambiguousByResource[resourceId] ?? 0), 0);
    return {
      id: moduleId,
      cells_total: cells.length,
      exported_cells: cells.filter(([cellId]) => !isPrivateCellCore(registry, cellId)).length,
      quarantined,
      dlq,
      ambiguous,
      attention: quarantined + dlq + ambiguous,
    };
  });
}

function fitCapsModuleRowsCore(
  rows: readonly CapsModuleRow[],
  expandedModule: string | undefined,
  attentionOnly: boolean,
): { readonly modules: readonly CapsModuleEntry[]; readonly truncated: boolean } {
  const visible = rows.filter((row) => !attentionOnly || row.attention > 0 || row.id === expandedModule);
  const ordered = [...visible].sort((a, b) => {
    const aExpanded = a.id === expandedModule ? 0 : 1;
    const bExpanded = b.id === expandedModule ? 0 : 1;
    if (aExpanded !== bExpanded) return aExpanded - bExpanded;
    if (a.attention !== b.attention) return b.attention - a.attention;
    return cmpLex(a.id, b.id);
  });
  const modules: CapsModuleEntry[] = [];
  for (const row of ordered) {
    const entry: CapsModuleEntry = {
      id: row.id,
      cells_total: row.cells_total,
      exported_cells: row.exported_cells,
      quarantined: row.quarantined,
      dlq: row.dlq,
      ambiguous: row.ambiguous,
    };
    const candidate = [...modules, entry];
    const tokens = estimateTokenCountCore(utf8Bytes(JSON.stringify(candidate)).byteLength);
    if (modules.length > 0 && tokens > TOKEN_CAGE.L2_CAPS_TOKENS) break;
    modules.push(entry);
  }
  return { modules, truncated: modules.length < ordered.length };
}

export function projectCaps(input: {
  readonly registry: RegistryJson | null;
  readonly permit: CoveragePermitInput;
  readonly liveCells: readonly CellCountRecord[];
  readonly ambiguousByResource: Readonly<Record<string, number>>;
  readonly pendingApplies: readonly QueuedApplyRow[];
  readonly servers: readonly ServerProjection[];
  readonly opts: {
    readonly attentionOnly: boolean;
    readonly slice?: string | undefined;
    readonly module?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly scopeKey?: string | undefined;
    readonly limit?: number | undefined;
  };
  readonly matchRight: (grantedRights: readonly string[], requiredRight: string) => boolean;
}): CapsResult {
  const { registry, permit, liveCells, ambiguousByResource, pendingApplies, servers, opts, matchRight } = input;
  if (opts.module !== undefined) assertKnownModuleCore(registry, opts.module);
  const knownModules = new Set(moduleIdsOfRegistryCore(registry));
  const sliceModule = opts.slice !== undefined && knownModules.has(opts.slice) ? opts.slice : undefined;
  const expandedModule = opts.module ?? sliceModule;
  const includePrivate = sliceModule !== undefined && sliceModule === expandedModule;
  const liveMap = new Map(liveCells.map((c) => [c.cellType, c]));
  const ownerVisible = (owner: string | undefined, isPrivate: boolean): boolean =>
    owner === undefined || (owner === expandedModule && (includePrivate || !isPrivate));
  const cellVisible = (cellId: string): boolean =>
    ownerVisible(entityModuleOwnerCore(registry, "cells", cellId), isPrivateCellCore(registry, cellId));
  const allCells: CapsCellEntry[] = Object.keys(registry?.cells ?? {})
    .sort((a, b) => {
      const aEntry = registry?.cells[a];
      const bEntry = registry?.cells[b];
      const aExpanded = aEntry !== undefined && entityModuleOwnerCore(registry, "cells", a) === expandedModule ? 0 : 1;
      const bExpanded = bEntry !== undefined && entityModuleOwnerCore(registry, "cells", b) === expandedModule ? 0 : 1;
      return aExpanded !== bExpanded ? aExpanded - bExpanded : cmpLex(a, b);
    })
    .flatMap((id): CapsCellEntry[] => {
      const entry = registry?.cells[id];
      if (entry === undefined || !cellVisible(id)) return [];
      const live = liveMap.get(id);
      const cov = summarizeCoverage(permit, id, entry, matchRight, opts.scopeKey);
      const inSlice = sliceMembershipOf(registry, opts.slice, sliceModule, id);
      return [
        {
          id,
          schema_ver: entry.schema_ver,
          summary: resolveCellSummaryCore(entry),
          retired: Boolean(entry.retired),
          rows: live?.rows ?? 0,
          status_counts: live?.statusCounts ?? {},
          quarantined: live?.quarantined ?? 0,
          dlq: live?.dlq ?? 0,
          can_invoke: { covered: cov.covered.length, total: cov.total },
          ...(inSlice !== undefined ? { in_slice: inSlice } : {}),
        },
      ];
    })
    .filter((c) => !opts.attentionOnly || c.quarantined > 0 || c.dlq > 0 || (c.status_counts[AWAITING_APPROVAL] ?? 0) > 0);
  const maxCells = opts.limit ?? DEFAULT_CAPS_LIMIT;
  const cells = allCells.slice(0, maxCells);
  const viewVisible = (viewId: string): boolean => {
    const view = registry?.views[viewId];
    const owner = view === undefined ? undefined : entityModuleOwnerCore(registry, "views", viewId);
    return ownerVisible(owner, isPrivateViewCore(registry, viewId));
  };
  const resourceVisible = (resourceId: string): boolean =>
    ownerVisible(qualifiedModuleOwnerCore(registry, resourceId), isPrivateResourceCore(registry, resourceId));
  const resources: CapsResourceEntry[] = objectEntries(registry?.resources ?? {})
    .filter(([id]) => resourceVisible(id))
    .map(([id, spec]) => ({ id, ops_count: Object.keys(spec.operations).length, ambiguous: ambiguousByResource[id] ?? 0 }))
    .filter((r) => !opts.attentionOnly || r.ambiguous > 0);
  const serverVisible = (serverId: string): boolean => {
    const owner = qualifiedModuleOwnerCore(registry, serverId);
    if (owner === undefined) return true;
    if (owner === expandedModule && includePrivate) return true;
    return Object.entries(registry?.external_views ?? {}).some(
      ([externalId, spec]) => spec.provider === serverId && !isPrivateViewCore(registry, externalId),
    );
  };
  const fitted = fitCapsModuleRowsCore(capsModuleRowsCore(registry, liveMap, ambiguousByResource), expandedModule, opts.attentionOnly);
  return {
    ...(opts.sessionId !== undefined ? { session: opts.sessionId } : {}),
    attention_only: opts.attentionOnly,
    ...(opts.slice !== undefined ? { slice: opts.slice } : {}),
    cells,
    cells_total: allCells.length,
    has_more: allCells.length > cells.length || fitted.truncated,
    views: Object.keys(registry?.views ?? {}).filter(viewVisible),
    resources,
    pending_applies: pendingApplies,
    servers: servers.filter((server) => serverVisible(server.id)),
    ...(fitted.modules.length > 0 ? { modules: fitted.modules } : {}),
    ...(opts.module !== undefined ? { module_filter: opts.module } : {}),
  };
}

function diffRecordKind<T>(
  kind: DriftEntry["kind"],
  candidate: Readonly<Record<string, T>>,
  active: Readonly<Record<string, T>>,
  describeChange: (id: string, nextVal: T, prevVal: T) => string | null,
): DriftEntry[] {
  const ids = new Set([...Object.keys(candidate), ...Object.keys(active)]);
  const entries: DriftEntry[] = [];
  for (const id of [...ids].sort()) {
    const nextVal = candidate[id];
    const prevVal = active[id];
    if (nextVal !== undefined && prevVal === undefined) entries.push({ kind, id, change: "added", detail: "added" });
    else if (nextVal === undefined && prevVal !== undefined) entries.push({ kind, id, change: "removed", detail: "removed" });
    else if (nextVal !== undefined && prevVal !== undefined) {
      const detail = describeChange(id, nextVal, prevVal);
      if (detail !== null) entries.push({ kind, id, change: "changed", detail });
    }
  }
  return entries;
}

function modifiedDetailCore<T extends Partial<Record<keyof T, unknown>>>(_id: string, nextVal: T, prevVal: T): string | null {
  return canonicalizeJcs(toJcsObjectCore(nextVal)) === canonicalizeJcs(toJcsObjectCore(prevVal)) ? null : "modified";
}

export function projectDrift(candidate: RegistryJson | null, active: RegistryJson | null): readonly DriftEntry[] {
  return [
    ...diffRecordKind("cell", candidate?.cells ?? {}, active?.cells ?? {}, (_id, n, p) => {
      const parts: string[] = [];
      if (n.schema_ver !== p.schema_ver) parts.push(`v${p.schema_ver} → v${n.schema_ver}`);
      const msgDelta = Object.keys(n.messages).length - Object.keys(p.messages).length;
      if (msgDelta !== 0) parts.push(`${msgDelta > 0 ? "+" : ""}${msgDelta} handles`);
      const fixDelta = n.fixtures.length - p.fixtures.length;
      if (fixDelta !== 0) parts.push(`${fixDelta > 0 ? "+" : ""}${fixDelta} fixtures`);
      if (parts.length === 0 && canonicalizeJcs(toJcsObjectCore(n)) !== canonicalizeJcs(toJcsObjectCore(p))) parts.push("modified");
      return parts.length > 0 ? parts.join(", ") : null;
    }),
    ...diffRecordKind("view", candidate?.views ?? {}, active?.views ?? {}, modifiedDetailCore),
    ...diffRecordKind("resource", candidate?.resources ?? {}, active?.resources ?? {}, modifiedDetailCore),
  ];
}

export const CAPS_VIEW_ENTRY: ViewSpec = {
  key_col: "id",
  optional_params: ["attention", "slice", "module", "permit_id"],
  fence_cols: ["kind", "rows", "awaiting_approval", "quarantined", "dlq", "ambiguous", "can_invoke"],
  volatile_cols: [],
  secret_cols: [],
  root_only: false,
  columns: [
    viewColCore("id", "string", "key"),
    viewColCore("kind", "string", "semantic"),
    viewColCore("name", "string", "semantic"),
    viewColCore("schema_ver", "int", "semantic"),
    viewColCore("summary", "string", "semantic"),
    viewColCore("retired", "boolean", "semantic"),
    viewColCore("rows", "int", "semantic"),
    viewColCore("awaiting_approval", "int", "semantic"),
    viewColCore("quarantined", "int", "semantic"),
    viewColCore("dlq", "int", "semantic"),
    viewColCore("ambiguous", "int", "semantic"),
    viewColCore("can_invoke", "string", "semantic"),
    viewColCore("in_slice", "boolean", "semantic"),
  ],
};

const capsEntityCore = (fields: JcsObject): JcsObject => ({
  schema_ver: 0,
  retired: false,
  rows: 0,
  awaiting_approval: 0,
  quarantined: 0,
  dlq: 0,
  ambiguous: 0,
  can_invoke: "-",
  in_slice: false,
  ...fields,
});

export function toCapsSyncEntitiesCore(caps: CapsResult): readonly JcsObject[] {
  const modules = (caps.modules ?? []).map((m) =>
    capsEntityCore({
      id: `module:${m.id}`,
      kind: "module",
      name: m.id,
      summary: `${m.exported_cells}/${m.cells_total} exported cells`,
      rows: m.cells_total,
      quarantined: m.quarantined,
      dlq: m.dlq,
      ambiguous: m.ambiguous,
      in_slice: caps.slice === m.id || caps.module_filter === m.id,
    }),
  );
  const cells = caps.cells.map((c) =>
    capsEntityCore({
      id: `cell:${c.id}`,
      kind: "cell",
      name: c.id,
      schema_ver: c.schema_ver,
      summary: c.summary,
      retired: c.retired,
      rows: c.rows,
      awaiting_approval: c.status_counts["awaiting_approval"] ?? 0,
      quarantined: c.quarantined,
      dlq: c.dlq,
      can_invoke: `${c.can_invoke.covered}/${c.can_invoke.total}`,
      in_slice: Boolean(c.in_slice),
    }),
  );
  const resources = caps.resources.map((r) =>
    capsEntityCore({
      id: `resource:${r.id}`,
      kind: "resource",
      name: r.id,
      summary: `${r.ops_count} ops`,
      rows: r.ops_count,
      ambiguous: r.ambiguous,
    }),
  );
  const views = caps.views.map((v) => capsEntityCore({ id: `view:${v}`, kind: "view", name: v, summary: "view" }));
  const applies = caps.pending_applies.map((p) =>
    capsEntityCore({ id: `pending:${p.id}`, kind: "pending_apply", name: p.id, summary: `${p.change_class} ${p.env}`, rows: 1 }),
  );
  const serverEntities = caps.servers.map((s) =>
    capsEntityCore({
      id: `server:${s.id}`,
      kind: "server",
      name: s.id,
      summary: `${s.status} lag=${s.lag_commit_seq} quarantined=${s.quarantined_count}${s.degraded ? " degraded" : ""}`,
      quarantined: s.quarantined_count,
    }),
  );
  return [...modules, ...cells, ...resources, ...views, ...applies, ...serverEntities];
}

export function computeSnapshotSha(viewId: string, items: readonly JcsObject[], sha256Hex: (text: string) => string): string {
  return sha256Hex(canonicalizeJcs({ view: viewId, items }));
}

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
  return { ...(cellTypes !== undefined ? { cellTypes } : {}), ...(views !== undefined ? { views } : {}) };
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

const projectCell = (registry: RegistryJson, cellId: string, cell: RegistryCellEntry): BundleCellSchema => ({
  ...moduleFieldsOfCore(registry, "cells", cellId),
  schema_ver: cell.schema_ver,
  concurrency: cell.concurrency,
  state_schema: cell.state_schema,
  ...(cell.meta !== undefined ? { meta: cell.meta } : {}),
  retired: cell.retired ?? false,
  field_classes: fieldClassesOf(cell),
  messages: fromEntries(
    objectEntries(cell.messages).map(([msg_name, msg]): readonly [string, BundleMessageSchema] => {
      const transitions = msg.transitions ?? cell.transitions[msg_name];
      return [
        msg_name,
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
  readonly bundle_sha256: string | null;
  readonly scopeKey: string;
  readonly filters: BundleSchemaFilters;
  readonly matchRight: (requiredRight: string) => boolean;
}): BundleSchema {
  const { registry, bundle_sha256, scopeKey, filters, matchRight } = input;
  if (registry === null || bundle_sha256 === null) return { bundle_sha256: null, cells: {}, views: {} };
  const allCells = matchRight("view:journal");
  const cells = fromEntries(
    objectEntries(registry.cells).flatMap(([cellId, cell]): readonly (readonly [string, BundleCellSchema])[] => {
      if (filters.cellTypes !== undefined && !filters.cellTypes.includes(cellId)) return [];
      const visible = allCells || objectEntries(cell.messages).some(([msg_name]) => matchRight(`emit:${cellId}.${msg_name}`));
      return visible ? [[cellId, projectCell(registry, cellId, cell)]] : [];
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
            ...moduleFieldsOfCore(registry, "views", viewId),
            key_col: view.key_col,
            ...(view.key_cell !== undefined ? { key_cell: view.key_cell } : {}),
            optional_params: view.optional_params,
            columns: view.columns,
          },
        ],
      ];
    }),
  );
  return { bundle_sha256: bundle_sha256, cells, views };
}

export function projectAttentionSnapshot(counts: EngineScopedCounts): AttentionSnapshot {
  return {
    quarantined: counts.quarantinedCells,
    dlq: counts.dlqDepth,
    ambiguous_io: counts.ambiguousIo,
    awaiting_approval: counts.statusCells,
  };
}
