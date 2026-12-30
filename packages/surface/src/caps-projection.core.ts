import type { CellCountRecord } from "@capcli/engine";
import {
  type CapsCellEntry,
  type CapsResourceEntry,
  type CapsResult,
  type DriftEntry,
  FROZEN_LIMITS,
  type JcsObject,
  type QueuedApplyRow,
  type RegistryCellEntry,
  type RegistryJson,
  type ServerHealth,
  type ServerProjection,
  type ViewSpec,
  canonicalizeJcs,
  cmpLex,
  objectEntries,
  viewColCore,
} from "@capcli/protocol";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import type { CellCoverageSummary, CoveragePermitInput } from "./projection.types.js";

export function serverHealthFlagsCore(health: Pick<ServerHealth, "quarantined_count" | "degraded">): {
  readonly quarantined: number;
  readonly degraded: boolean;
} {
  const quarantined = health.quarantined_count ?? 0;
  return { quarantined, degraded: health.degraded === true || quarantined > 0 };
}

export function projectServersCore(
  health: readonly (Pick<
    ServerHealth,
    "ok" | "high_water_commit_seq" | "quarantined_count" | "degraded" | "rebuilding" | "last_exit_code" | "last_crash_at"
  > & { readonly id: string })[],
  commitSeq: number,
): readonly ServerProjection[] {
  return health.map((entry) => {
    const { quarantined, degraded } = serverHealthFlagsCore(entry);
    let status: ServerProjection["status"] = "up";
    if (!entry.ok) status = "down";
    else if (entry.rebuilding === true) status = "rebuilding";
    else if (degraded) status = "degraded";
    return {
      id: entry.id,
      status,
      lag_commit_seq: Math.max(0, commitSeq - entry.high_water_commit_seq),
      quarantined_count: quarantined,
      degraded,
      ...(status === "down" && entry.last_exit_code !== undefined ? { last_exit_code: entry.last_exit_code } : {}),
      ...(status === "down" && entry.last_crash_at !== undefined ? { last_crash_at: entry.last_crash_at } : {}),
    };
  });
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

const DEFAULT_CAPS_LIMIT = 5;

export const AWAITING_APPROVAL = "awaiting_approval";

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
    readonly sessionId?: string | undefined;
    readonly scopeKey?: string | undefined;
    readonly limit?: number | undefined;
  };
  readonly matchRight: (grantedRights: readonly string[], requiredRight: string) => boolean;
}): CapsResult {
  const { registry, permit, liveCells, ambiguousByResource, pendingApplies, servers, opts, matchRight } = input;
  const liveMap = new Map(liveCells.map((c) => [c.cellType, c]));
  const allCells: CapsCellEntry[] = Object.keys(registry?.cells ?? {})
    .sort(cmpLex)
    .flatMap((id): CapsCellEntry[] => {
      const entry = registry?.cells[id];
      if (entry === undefined) return [];
      const live = liveMap.get(id);
      const cov = summarizeCoverage(permit, id, entry, matchRight, opts.scopeKey);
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
          ...(opts.slice !== undefined ? { in_slice: registry !== null && inCellSlice(registry, id, opts.slice) } : {}),
        },
      ];
    })
    .filter((c) => !opts.attentionOnly || c.quarantined > 0 || c.dlq > 0 || (c.status_counts[AWAITING_APPROVAL] ?? 0) > 0);
  const maxCells = opts.limit ?? DEFAULT_CAPS_LIMIT;
  const cells = allCells.slice(0, maxCells);
  const resources: CapsResourceEntry[] = objectEntries(registry?.resources ?? {})
    .map(([id, spec]) => ({ id, ops_count: Object.keys(spec.operations).length, ambiguous: ambiguousByResource[id] ?? 0 }))
    .filter((r) => !opts.attentionOnly || r.ambiguous > 0);
  return {
    ...(opts.sessionId !== undefined ? { session: opts.sessionId } : {}),
    attention_only: opts.attentionOnly,
    ...(opts.slice !== undefined ? { slice: opts.slice } : {}),
    cells,
    cells_total: allCells.length,
    has_more: allCells.length > cells.length,
    views: Object.keys(registry?.views ?? {}),
    resources,
    pending_applies: pendingApplies,
    servers,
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
  optional_params: ["attention", "slice", "permit_id"],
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
    capsEntityCore({
      id: `pending:${p.id}`,
      kind: "pending_apply",
      name: p.id,
      summary: `${p.change_class} ${p.env}`,
      rows: 1,
    }),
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
  return [...cells, ...resources, ...views, ...applies, ...serverEntities];
}

export function computeSnapshotSha(viewId: string, items: readonly JcsObject[], sha256Hex: (text: string) => string): string {
  return sha256Hex(canonicalizeJcs({ view: viewId, items }));
}
