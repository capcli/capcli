import type { JournalRow } from "@capcli/engine";
import {
  type DefaultViewId,
  type LiveCellSummary,
  type PermitSummary,
  type RegistryFixtureEntry,
  type RegistryJson,
  type ResourceSpec,
  type SchemaNode,
  type SimulateTurnResult,
  createCapcliError,
  parseTargetPrefix,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import type {
  CellCoverageSummary,
  DerivedRemedy,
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
  ObservedTransition,
} from "./projection.types";

const cellMsgOf = (target: string): string => {
  const parsed = parseTargetPrefix(target);
  return parsed.kind === "cell" ? parsed.msgName : "";
};

function projectObservedTransitions(
  committedRows: readonly Pick<JournalRow, "target" | "state_diff_json">[],
): readonly ObservedTransition[] {
  const counts = new Map<string, ObservedTransition>();
  for (const row of committedRows) {
    if (row.state_diff_json === null) continue;
    const msg = cellMsgOf(row.target) || row.target;
    const diff = parseJcs(row.state_diff_json);
    if (!isJcsObject(diff)) continue;
    const before = isJcsObject(diff["before"]) ? diff["before"] : null;
    const after = isJcsObject(diff["after"]) ? diff["after"] : null;
    const toStatus = after !== null && typeof after["status"] === "string" ? after["status"] : null;
    if (toStatus === null) continue;
    const fromStatus = before !== null && typeof before["status"] === "string" ? before["status"] : null;
    const key = `${msg}\0${fromStatus ?? ""}\0${toStatus}`;
    counts.set(key, { msg, from_status: fromStatus, to_status: toStatus, count: (counts.get(key)?.count ?? 0) + 1 });
  }
  return [...counts.values()];
}

function hasStatusFieldInSchemaCore(schema: SchemaNode | null): boolean {
  return schema !== null && schema.kind === "object" && "status" in schema.properties;
}

export function projectInspectCell(
  registry: RegistryJson,
  cellId: string,
  permitId: string,
  cov: CellCoverageSummary,
  live: LiveCellSummary | undefined,
  committedRows: readonly Pick<JournalRow, "target" | "state_diff_json">[],
): InspectCellResult {
  const entry = registry.cells[cellId];
  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown cell ${cellId}`);
  const observed = projectObservedTransitions(committedRows);
  const obsIndex = new Map(observed.map((o) => [`${o.msg}\0${o.from_status ?? ""}\0${o.to_status}`, o.count]));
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
    permit_id: permitId,
    can_invoke: { covered: cov.covered.length, total: cov.total },
    transitions_applicable: hasStatusFieldInSchemaCore(entry.state_schema),
    handles,
    observed_transitions: observed,
    coverage: { covered: cov.covered, missing: cov.missing },
    fixtures: entry.fixtures.map((f) => ({ name: f.name, golden: f.golden, expect_effects: f.expect_effects })),
    live: live ?? { cell_type: cellId, rows: 0, status_counts: {}, quarantined: 0, dlq: 0 },
  };
}

function deriveRemedy(row: JournalRow, registry: RegistryJson | null): DerivedRemedy {
  const msgName = cellMsgOf(row.target);
  const reqRight = registry?.cells[row.cell_type]?.messages[msgName]?.require_right;
  const scopeFlag = row.scope_key !== "*" ? ` --scope-key ${row.scope_key}` : "";
  if (row.error_code === "E_PERMISSION_DENIED" && reqRight !== undefined) {
    return { remedy: `grant ${reqRight} or use a human permit`, next_command: `capcli permit grant --rights ${reqRight}${scopeFlag}` };
  }
  const map: Readonly<Record<string, DerivedRemedy>> = {
    E_TAINT_REJECTED: {
      remedy: `signal untrusted for ${row.target}; re-emit from clean permit`,
      next_command: `capcli inspect ${row.cell_type}`,
    },
    E_BUDGET_EXHAUSTED: { remedy: `permit ${row.permit_id} budget exhausted`, next_command: `capcli permit inspect ${row.permit_id}` },
    E_STALE_FENCE: { remedy: "fence drifted; re-read view and retry with fresh token", next_command: "capcli status --caps" },
    E_CAS_DRIFT: { remedy: "fence drifted; re-read view and retry with fresh token", next_command: "capcli status --caps" },
    E_SCOPE_DENIED: { remedy: `scope ${row.scope_key} denied for permit ${row.permit_id}`, next_command: "capcli status" },
    E_PERMISSION_DENIED: {
      remedy: `permit ${row.permit_id} missing required right for ${row.target}`,
      next_command: "capcli status --caps",
    },
    E_IO_AMBIGUOUS: {
      remedy: `reconcile ambiguous io for ${row.signal_id}`,
      next_command: "capcli data reconcile-io <io_id> --resolution ok",
    },
    E_MISSING_SECRET: { remedy: "configure missing vault secret", next_command: "capcli permit secret set <vault_ref>" },
    E_APPROVAL_REQUIRED: { remedy: "pending apply requires human approval", next_command: "capcli inspect pending_applies" },
  };
  const hit = row.error_code !== null ? map[row.error_code] : undefined;
  if (hit !== undefined) return hit;
  return {
    remedy: row.error_code ?? row.outcome,
    next_command: row.cell_type.length > 0 ? `capcli inspect ${row.cell_type}` : "capcli status --caps",
  };
}

export function projectInspectTurn(row: JournalRow, registry: RegistryJson | null, permit?: PermitSummary | null): InspectTurnResult {
  const derived = deriveRemedy(row, registry);
  const msgName = cellMsgOf(row.target);
  const reqRight = row.error_code === "E_PERMISSION_DENIED" ? registry?.cells[row.cell_type]?.messages[msgName]?.require_right : undefined;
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
    ...(reqRight !== undefined ? { required_right: reqRight, ...(permit != null ? { held_rights: permit.rights } : {}) } : {}),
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
      cell_type: r.cell_type,
      scope_key: r.scope_key,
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

export function projectDryRunMatch(fixture: RegistryFixtureEntry, outcome: SimulateTurnResult): FixtureDryRunResult {
  const expected = fixture.expect_effects.map((e) => e.kind);
  const got = outcome.effects.map((e) => e.kind);
  if (expected.length === got.length && expected.every((k, i) => k === got[i])) return { ...outcome, match: true };
  return { ...outcome, match: false, drift: { expected, got } };
}

const STATIC_INSPECT_VIEWS: Readonly<Record<string, DefaultViewId>> = {
  inbox: "inbox",
  dlq: "dlq",
  quarantined: "quarantined",
  ambiguous: "ambiguous",
  pending_applies: "pending_applies",
};

export function resolveStaticInspectTargetCore(target: string, registry: RegistryJson | null): InspectTargetResolution | null {
  if (target.startsWith("resource:")) return { kind: "resource_meta", resourceId: target.slice(9) };
  if (target.startsWith("view:")) return { kind: "view_meta", viewId: target.slice(5) };
  if (target.startsWith("session:")) return { kind: "session", sessionId: target.slice(8) };
  if (target.startsWith("perm_")) return { kind: "permit", permitId: target };
  if (registry !== null && target in registry.cells) return { kind: "cell", cellId: target };
  const direct = STATIC_INSPECT_VIEWS[target];
  if (direct !== undefined) return { kind: "view", viewId: direct, params: direct === "pending_applies" ? { status: "pending" } : {} };
  const colonIdx = target.indexOf(":");
  if (colonIdx > 0 && colonIdx < target.length - 1 && registry !== null && target.slice(0, colonIdx) in registry.cells) {
    return {
      kind: "view",
      viewId: "cell_state",
      params: { cell_type: target.slice(0, colonIdx), partition_key: target.slice(colonIdx + 1) },
    };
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
