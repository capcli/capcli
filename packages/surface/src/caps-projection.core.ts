import {
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type LiveCellSummary,
  type PendingApplyRow,
  type RegistryCellEntry,
  type RegistryJson,
  createCapcliError,
} from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs, isJcsObject } from "@capcli/sdk";
import type {
  CapsCellEntry,
  CapsResourceEntry,
  CapsResult,
  CellCoverageSummary,
  CoveragePermitInput,
  DriftEntry,
} from "./projection.types";

function stripUndefined(value: unknown): JcsValue {
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : stripUndefined(item)));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).flatMap(([k, v]) => (v === undefined ? [] : [[k, stripUndefined(v)] as const])));
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) return value;
  throw createCapcliError("E_CONTRACT_VIOLATION", "non-JCS value in payload");
}

export function toJcsObjectCore(value: object): JcsObject {
  const jcs: JcsValue = assertStrictJcs(stripUndefined(value));
  if (!isJcsObject(jcs)) throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
  return jcs;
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
  for (const [msg, spec] of Object.entries(cellEntry.messages)) {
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

export function projectCaps(
  registry: RegistryJson | null,
  permit: CoveragePermitInput,
  liveCells: readonly LiveCellSummary[],
  ambiguousByResource: Readonly<Record<string, number>>,
  pendingApplies: readonly PendingApplyRow[],
  opts: {
    readonly attentionOnly: boolean;
    readonly sliceCell?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly scopeKey?: string | undefined;
  },
  matchRight: (grantedRights: readonly string[], requiredRight: string) => boolean,
): CapsResult {
  const liveMap = new Map(liveCells.map((c) => [c.cell_type, c]));
  const cells: CapsCellEntry[] = Object.entries(registry?.cells ?? {})
    .map(([id, entry]): CapsCellEntry => {
      const live = liveMap.get(id);
      const cov = summarizeCoverage(permit, id, entry, matchRight, opts.scopeKey);
      return {
        id,
        schema_ver: entry.schema_ver,
        summary: resolveCellSummaryCore(entry),
        retired: Boolean(entry.retired),
        rows: live?.rows ?? 0,
        status_counts: live?.status_counts ?? {},
        quarantined: live?.quarantined ?? 0,
        dlq: live?.dlq ?? 0,
        can_invoke: { covered: cov.covered.length, total: cov.total },
        ...(opts.sliceCell !== undefined ? { in_slice: registry !== null && inCellSlice(registry, id, opts.sliceCell) } : {}),
      };
    })
    .filter((c) => !opts.attentionOnly || c.quarantined > 0 || c.dlq > 0 || (c.status_counts["awaiting_approval"] ?? 0) > 0);
  const resources: CapsResourceEntry[] = Object.entries(registry?.resources ?? {})
    .map(([id, spec]) => ({ id, ops_count: Object.keys(spec.operations).length, ambiguous: ambiguousByResource[id] ?? 0 }))
    .filter((r) => !opts.attentionOnly || r.ambiguous > 0);
  return {
    ...(opts.sessionId !== undefined ? { session: opts.sessionId } : {}),
    attention_only: opts.attentionOnly,
    ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
    cells,
    views: Object.keys(registry?.views ?? {}),
    resources,
    pending_applies: pendingApplies,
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
    ...diffRecordKind("view", candidate?.views ?? {}, active?.views ?? {}, (_id, n, p) =>
      canonicalizeJcs(toJcsObjectCore(n)) === canonicalizeJcs(toJcsObjectCore(p)) ? null : "modified",
    ),
    ...diffRecordKind("resource", candidate?.resources ?? {}, active?.resources ?? {}, (_id, n, p) =>
      canonicalizeJcs(toJcsObjectCore(n)) === canonicalizeJcs(toJcsObjectCore(p)) ? null : "modified",
    ),
  ];
}
