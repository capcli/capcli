import type { JournalRow } from "@capcli/engine";
import {
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type PendingApplyRow,
  type PermitSummary,
  type Principal,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryJson,
  type ResourceSpec,
  type SchemaNode,
  type Taint,
  createCapcliError,
} from "@capcli/protocol";
import { assertStrictJcs, isJcsObject, parseJcs } from "@capcli/sdk";
import { resolveInspectViewTargetCore } from "./default-views.core";
import type {
  CapsCellEntry,
  CapsResourceEntry,
  CapsResult,
  DerivedRemedy,
  DriftEntry,
  DryRunOutcome,
  FixtureDryRunResult,
  InspectCellResult,
  InspectCellTurnsResult,
  InspectCorrResult,
  InspectHandleEntry,
  InspectPermitResult,
  InspectResourceResult,
  InspectSessionResult,
  InspectTargetResolution,
  InspectTurnResult,
  LiveCellSummary,
  ObservedTransition,
} from "./surface.types";

export interface CoveragePermitInput {
  readonly id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly rights: readonly string[];
}

export function toJcsObjectCore(value: object): JcsObject {
  const parsed: JcsValue = JSON.parse(JSON.stringify(value));
  const jcs = assertStrictJcs(parsed);
  if (!isJcsObject(jcs)) throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
  return jcs;
}

export function firstSentenceCore(doc: string): string {
  const trimmed = doc.trim().replace(/\s+/g, " ");
  const endIdx = trimmed.search(/[.!?](?:\s|$)/);
  const sentence = endIdx === -1 ? trimmed : trimmed.slice(0, endIdx + 1);
  if (sentence.length <= FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS) return sentence;
  return `${sentence.slice(0, FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS - 3)}...`;
}

export function resolveCellSummaryCore(entry: RegistryCellEntry): string {
  return entry.summary !== undefined && entry.summary.length > 0 ? entry.summary : firstSentenceCore(entry.doc);
}

export function matchRightPatternCore(grantedRights: readonly string[], requiredRight: string): boolean {
  for (const granted of grantedRights) {
    if (granted === "*" || granted === requiredRight) return true;
    if (granted.endsWith(".*") && requiredRight.startsWith(granted.slice(0, -1))) return true;
  }
  return false;
}

export function summarizeCoverage(
  permit: CoveragePermitInput,
  cellId: string,
  cellEntry: RegistryCellEntry,
  scopeKey?: string,
): {
  readonly covered: readonly string[];
  readonly missing: readonly { readonly msg: string; readonly missing_right: string }[];
  readonly total: number;
  readonly perMessage: Readonly<Record<string, { readonly covered: boolean; readonly missing_right?: string }>>;
} {
  const covered: string[] = [];
  const missing: { readonly msg: string; readonly missing_right: string }[] = [];
  const perMessage: Record<string, { readonly covered: boolean; readonly missing_right?: string }> = {};
  for (const [msg, spec] of Object.entries(cellEntry.messages)) {
    const reqRight = spec.require_right ?? `emit:${cellId}.${msg}`;
    let missingRight: string | undefined;
    if (!matchRightPatternCore(permit.rights, reqRight)) missingRight = reqRight;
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
): CapsResult {
  const liveMap = new Map(liveCells.map((c) => [c.cell_type, c]));
  const cells: CapsCellEntry[] = Object.entries(registry?.cells ?? {})
    .map(([id, entry]): CapsCellEntry => {
      const live = liveMap.get(id);
      const cov = summarizeCoverage(permit, id, entry, opts.scopeKey);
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

export function projectObservedTransitions(
  committedRows: readonly Pick<JournalRow, "target" | "state_diff_json">[],
): readonly ObservedTransition[] {
  const counts = new Map<string, ObservedTransition>();
  for (const row of committedRows) {
    if (row.state_diff_json === null) continue;
    const dot = row.target.indexOf(".");
    const msg = dot === -1 ? row.target : row.target.slice(dot + 1);
    const diff = parseJcs(row.state_diff_json);
    if (!isJcsObject(diff)) continue;
    const before = isJcsObject(diff["before"]) ? diff["before"] : null;
    const after = isJcsObject(diff["after"]) ? diff["after"] : null;
    const toStatus = after !== null && typeof after["status"] === "string" ? after["status"] : null;
    if (toStatus === null) continue;
    const fromStatus = before !== null && typeof before["status"] === "string" ? before["status"] : null;
    const key = `${msg}\0${fromStatus ?? ""}\0${toStatus}`;
    const prev = counts.get(key);
    counts.set(key, { msg, from_status: fromStatus, to_status: toStatus, count: (prev?.count ?? 0) + 1 });
  }
  return [...counts.values()];
}

function hasStatusFieldInSchemaCore(schema: SchemaNode | null): boolean {
  return schema !== null && schema.kind === "object" && "status" in schema.properties;
}

export function projectInspectCell(
  registry: RegistryJson,
  cellId: string,
  permit: CoveragePermitInput,
  live: LiveCellSummary | undefined,
  committedRows: readonly Pick<JournalRow, "target" | "state_diff_json">[],
  scopeKey?: string,
): InspectCellResult {
  const entry = registry.cells[cellId];
  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown cell ${cellId}`);
  const observed = projectObservedTransitions(committedRows);
  const obsIndex = new Map(observed.map((o) => [`${o.msg}\0${o.from_status ?? ""}\0${o.to_status}`, o.count]));
  const cov = summarizeCoverage(permit, cellId, entry, scopeKey);
  const handles: InspectHandleEntry[] = Object.entries(entry.messages).map(([msg, spec]) => {
    const declared = entry.transitions[msg] ?? spec.transitions ?? [];
    const transitions = declared.map(([from, to]) => ({ from, to, observed: obsIndex.get(`${msg}\0${from}\0${to}`) ?? 0 }));
    const c = cov.perMessage[msg] ?? { covered: false };
    return {
      msg,
      transitions,
      require_clean: spec.require_clean,
      require_right: spec.require_right,
      covered: c.covered,
      missing_right: c.missing_right,
    };
  });
  return {
    id: cellId,
    schema_ver: entry.schema_ver,
    doc: entry.doc,
    ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
    concurrency: entry.concurrency,
    lifecycle: entry.lifecycle,
    retired: Boolean(entry.retired),
    indexes: entry.indexes,
    refs: entry.refs,
    rights: entry.required_rights,
    prefetch: entry.prefetch,
    subscribes: Object.keys(entry.subscribes),
    permit_id: permit.id,
    can_invoke: { covered: cov.covered.length, total: cov.total },
    transitions_applicable: hasStatusFieldInSchemaCore(entry.state_schema),
    handles,
    observed_transitions: observed,
    coverage: { covered: cov.covered, missing: cov.missing },
    fixtures: entry.fixtures.map((f) => ({ name: f.name, golden: f.golden, expect_effects: f.expect_effects })),
    live: live ?? { cell_type: cellId, rows: 0, status_counts: {}, quarantined: 0, dlq: 0 },
  };
}

export function deriveRemedy(row: JournalRow, registry: RegistryJson | null): DerivedRemedy {
  const dot = row.target.indexOf(".");
  const msgName = dot === -1 ? "" : row.target.slice(dot + 1);
  const reqRight = registry?.cells[row.cell_type]?.messages[msgName]?.require_right;
  const scopeFlag = row.scope_key !== "*" ? ` --scope-key ${row.scope_key}` : "";
  if (row.error_code === "E_CONTRACT_VIOLATION" && reqRight !== undefined) {
    return {
      remedy: `grant ${reqRight} or use a human permit`,
      next_command: `capcli permit grant --rights ${reqRight}${scopeFlag}`,
    };
  }
  if (row.error_code === "E_TAINT_REJECTED") {
    return { remedy: `signal untrusted for ${row.target}; re-emit from clean permit`, next_command: `capcli inspect ${row.cell_type}` };
  }
  if (row.error_code === "E_BUDGET_EXHAUSTED") {
    return { remedy: `permit ${row.permit_id} budget exhausted`, next_command: `capcli permit inspect ${row.permit_id}` };
  }
  if (row.error_code === "E_STALE_FENCE" || row.error_code === "E_CAS_DRIFT") {
    return { remedy: `fence drifted; re-read view and retry with fresh token`, next_command: `capcli status --caps` };
  }
  if (row.error_code === "E_SCOPE_DENIED") {
    return { remedy: `scope ${row.scope_key} denied for permit ${row.permit_id}`, next_command: `capcli status` };
  }
  if (row.error_code === "E_IO_AMBIGUOUS") {
    return { remedy: `reconcile ambiguous io for ${row.signal_id}`, next_command: `capcli data reconcile-io <io_id> --resolution ok` };
  }
  if (row.error_code === "E_MISSING_SECRET") {
    return { remedy: `configure missing vault secret`, next_command: `capcli permit secret set <vault_ref>` };
  }
  if (row.error_code === "E_APPROVAL_REQUIRED") {
    return { remedy: `pending apply requires human approval`, next_command: `capcli inspect pending_applies` };
  }
  return {
    remedy: row.error_code ?? row.outcome,
    next_command: row.cell_type.length > 0 ? `capcli inspect ${row.cell_type}` : `capcli status --caps`,
  };
}

export function projectInspectTurn(row: JournalRow, registry: RegistryJson | null): InspectTurnResult {
  const derived = deriveRemedy(row, registry);
  return {
    turn_id: row.turn_id,
    signal_id: row.signal_id,
    corr_id: row.corr_id,
    target: row.target,
    cell_type: row.cell_type,
    scope_key: row.scope_key,
    permit_id: row.permit_id,
    outcome: row.outcome,
    error_code: row.error_code,
    duration_ms: row.duration_ms,
    budget_spent: row.budget_spent,
    pre_state_json: row.pre_state_json,
    state_diff_json: row.state_diff_json,
    remedy: derived.remedy,
    next_command: derived.next_command,
  };
}

export function projectInspectCellTurns(target: string, rows: readonly JournalRow[]): InspectCellTurnsResult {
  return {
    target,
    total: rows.length,
    turns: rows.map((r) => ({
      ingest_ts: r.ingest_ts,
      turn_id: r.turn_id,
      outcome: r.outcome,
      error_code: r.error_code,
      target: r.target,
      permit_id: r.permit_id,
    })),
  };
}

export function projectInspectCorr(corrId: string, rows: readonly JournalRow[], registry: RegistryJson | null): InspectCorrResult {
  return { corr_id: corrId, turns: rows.map((r) => projectInspectTurn(r, registry)) };
}

export function projectInspectResource(spec: ResourceSpec, ambiguous: number): InspectResourceResult {
  return {
    resource_id: spec.id,
    static: {
      id: spec.id,
      ops: Object.keys(spec.operations),
      openapi_lock_sha: spec.openapi_lock?.specSha256 ?? null,
      vault_refs: spec.vault_refs,
      has_webhook: spec.webhook !== undefined,
    },
    live: { ambiguous },
  };
}

export function projectInspectPermit(permit: PermitSummary, recentTurns?: InspectCellTurnsResult): InspectPermitResult {
  return recentTurns !== undefined ? { permit, recent_turns: recentTurns } : { permit };
}

export function projectSessionSummary(sessionId: string, rows: readonly JournalRow[], registry: RegistryJson | null): InspectSessionResult {
  const outcomes: Record<string, number> = {};
  let lastErrRow: JournalRow | null = null;
  for (const r of rows) {
    outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
    if (r.error_code !== null) lastErrRow = r;
  }
  return {
    session_id: sessionId,
    turns: rows.length,
    outcomes,
    last_error: lastErrRow?.error_code ?? null,
    last_remedy: lastErrRow !== null ? deriveRemedy(lastErrRow, registry).remedy : null,
    last_turn_id: lastErrRow?.turn_id ?? rows[rows.length - 1]?.turn_id ?? null,
  };
}

export function projectDryRunMatch(fixture: RegistryFixtureEntry, outcome: DryRunOutcome): FixtureDryRunResult {
  const expected = fixture.expect_effects.map((e) => e.kind);
  const got = outcome.effects.map((e) => e.kind);
  const matches = expected.length === got.length && expected.every((k, i) => k === got[i]);
  if (matches) return { ...outcome, match: true };
  return { ...outcome, match: false, drift: { expected, got } };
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
      if (parts.length === 0 && JSON.stringify(n) !== JSON.stringify(p)) parts.push("modified");
      return parts.length > 0 ? parts.join(", ") : null;
    }),
    ...diffRecordKind("view", candidate?.views ?? {}, active?.views ?? {}, (_id, n, p) =>
      JSON.stringify(n) === JSON.stringify(p) ? null : "modified",
    ),
    ...diffRecordKind("resource", candidate?.resources ?? {}, active?.resources ?? {}, (_id, n, p) =>
      JSON.stringify(n) === JSON.stringify(p) ? null : "modified",
    ),
  ];
}

const VIEW_INSPECT_TARGETS: ReadonlySet<string> = new Set(["inbox", "dlq", "quarantined", "ambiguous", "pending_applies"]);

export function resolveStaticInspectTargetCore(target: string, registry: RegistryJson | null): InspectTargetResolution | null {
  if (target.startsWith("resource:")) return { kind: "resource_meta", resourceId: target.slice(9) };
  if (target.startsWith("view:")) return { kind: "view_meta", viewId: target.slice(5) };
  if (target.startsWith("session:")) return { kind: "session", sessionId: target.slice(8) };
  if (target.startsWith("perm_")) return { kind: "permit", permitId: target };
  if (registry !== null && target in registry.cells) return { kind: "cell", cellId: target };
  const colonIdx = target.indexOf(":");
  const isCellKey = colonIdx > 0 && registry !== null && target.slice(0, colonIdx) in registry.cells;
  if (VIEW_INSPECT_TARGETS.has(target) || isCellKey) {
    const viewTarget = resolveInspectViewTargetCore(target);
    return { kind: "view", viewId: viewTarget.viewId, params: viewTarget.params };
  }
  return null;
}

export function resolveInspectTargetCore(
  target: string,
  registry: RegistryJson | null,
  hasTurn: boolean,
  hasCorr: boolean,
): InspectTargetResolution {
  const staticTarget = resolveStaticInspectTargetCore(target, registry);
  if (staticTarget !== null) return staticTarget;
  if (hasTurn) return { kind: "turn", turnId: target };
  if (hasCorr) return { kind: "corr", corrId: target };
  throw createCapcliError("E_CONTRACT_VIOLATION", `unknown inspect target ${target}`);
}

export function extractPartitionByCore(concurrency: string): string | null {
  const colon = /^partitioned:([a-zA-Z0-9_]+)$/.exec(concurrency);
  if (colon?.[1] !== undefined) return colon[1];
  const bySpace = /^partitioned\s+(?:by\s+)?([a-zA-Z0-9_]+)$/.exec(concurrency);
  return bySpace?.[1] ?? null;
}
