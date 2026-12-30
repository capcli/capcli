import type { CellCountRecord, CorrSignalRecord, JournalRow, TransitionCountRecord } from "@capcli/engine";
import {
  type DefaultViewId,
  DiagCode,
  ENTITY_ID_RE,
  type Effect,
  FROZEN_LIMITS,
  type FixtureDryRunResult,
  type InspectCellResult,
  type InspectCorrResult,
  type InspectCorrSignal,
  type InspectHandleEntry,
  type InspectResourceResult,
  type InspectSessionResult,
  type InspectTurnResult,
  type PermitSummary,
  type RegistryFixtureEntry,
  type RegistryJson,
  type ResourceSpec,
  type SchemaNode,
  type SimulateTurnResult,
  createCapcliError,
  messageOfTarget,
  objectEntries,
  parseCellRef,
} from "@capcli/protocol";
import type { CellCoverageSummary, DerivedRemedy, InspectPermitResult, InspectTargetResolution } from "./projection.types.js";

const STATIC_INSPECT_VIEWS: Readonly<Record<string, DefaultViewId>> = {
  inbox: "inbox",
  dlq: "dlq",
  quarantined: "quarantined",
  ambiguous: "ambiguous",
  pending_applies: "pending_applies",
};

function resolvePrefixedInspectTarget(target: string): InspectTargetResolution | null {
  if (target.startsWith("resource:")) {
    const resourceId = target.slice(9);
    if (!ENTITY_ID_RE.test(resourceId))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid inspect target ${JSON.stringify(target)}` });
    return { kind: "resource_meta", resourceId };
  }
  if (target.startsWith("view:")) {
    const viewId = target.slice(5);
    if (!ENTITY_ID_RE.test(viewId))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid inspect target ${JSON.stringify(target)}` });
    return { kind: "view_meta", viewId };
  }
  if (target.startsWith("session:")) {
    const sessionId = target.slice(8);
    if (sessionId.length === 0 || sessionId.length > FROZEN_LIMITS.MAX_SESSION_ID_CHARS)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid inspect target ${JSON.stringify(target)}` });
    return { kind: "session", sessionId };
  }
  if (target.startsWith("perm_")) {
    if (!/^perm_[A-Za-z0-9_-]{1,64}$/.test(target))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid inspect target ${JSON.stringify(target)}` });
    return { kind: "permit", permitId: target };
  }
  return null;
}

function resolveCellStateInspectTarget(target: string, registry: RegistryJson | null): InspectTargetResolution | null {
  const colonIdx = target.indexOf(":");
  if (colonIdx <= 0 || colonIdx >= target.length - 1 || registry === null) return null;
  if (!Object.hasOwn(registry.cells, target.slice(0, colonIdx))) return null;
  const parsed = parseCellRef(target);
  const params = { cell_type: parsed.cellId, partition_key: parsed.partitionKey ?? "" };
  return { kind: "view", viewId: "cell_state", params };
}

export function resolveStaticInspectTargetCore(target: string, registry: RegistryJson | null): InspectTargetResolution | null {
  const prefixed = resolvePrefixedInspectTarget(target);
  if (prefixed !== null) return prefixed;
  if (registry !== null && Object.hasOwn(registry.cells, target)) return { kind: "cell", cellId: target };
  const direct = STATIC_INSPECT_VIEWS[target];
  if (direct !== undefined) return { kind: "view", viewId: direct, params: direct === "pending_applies" ? { status: "pending" } : {} };
  return resolveCellStateInspectTarget(target, registry);
}

export function resolveInspectTargetCore(
  target: string,
  registry: RegistryJson | null,
  hasTurn: boolean,
  hasCorr: boolean,
  staticHit?: InspectTargetResolution | null,
): InspectTargetResolution {
  const staticTarget = staticHit ?? resolveStaticInspectTargetCore(target, registry);
  if (staticTarget !== null) return staticTarget;
  if (hasTurn) return { kind: "turn", turnId: target };
  if (hasCorr) return { kind: "corr", corrId: target };
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown inspect target ${target}` });
}

const FENCE_DRIFT_REMEDY: Readonly<Record<typeof DiagCode.E_STALE_FENCE, DerivedRemedy>> = {
  [DiagCode.E_STALE_FENCE]: { remedy: "fence drifted; re-read view and retry with fresh token", next_command: "capcli status --caps" },
};

function hasStatusFieldInSchemaCore(schema: SchemaNode | null): boolean {
  return schema !== null && schema.kind === "object" && Object.hasOwn(schema.properties, "status");
}

export function projectInspectCell(input: {
  readonly registry: RegistryJson;
  readonly cellId: string;
  readonly permitId: string;
  readonly cov: CellCoverageSummary;
  readonly live: CellCountRecord | undefined;
  readonly observed: readonly TransitionCountRecord[];
}): InspectCellResult {
  const { registry, cellId, permitId, cov, live, observed } = input;
  const entry = registry.cells[cellId];
  if (entry === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown cell ${cellId}` });
  const obsIndex = new Map(observed.map((o) => [`${o.message}\0${o.fromStatus ?? ""}\0${o.toStatus}`, o.count]));
  const handles: InspectHandleEntry[] = objectEntries(entry.messages).map(([msg, spec]) => {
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
    observed_transitions: observed.map((o) => ({ msg: o.message, from_status: o.fromStatus, to_status: o.toStatus, count: o.count })),
    coverage: { covered: cov.covered, missing: cov.missing },
    fixtures: entry.fixtures.map((f) => ({ name: f.name, golden: f.golden, expect_effects: f.expect_effects })),
    live:
      live === undefined
        ? { cell_type: cellId, rows: 0, status_counts: {}, quarantined: 0, dlq: 0 }
        : { cell_type: live.cellType, rows: live.rows, status_counts: live.statusCounts, quarantined: live.quarantined, dlq: live.dlq },
  };
}

function deriveRemedy(row: JournalRow, registry: RegistryJson | null): DerivedRemedy {
  const msgName = registry?.cells[row.cell_type] === undefined ? "" : messageOfTarget(row.target);
  const reqRight = registry?.cells[row.cell_type]?.messages[msgName]?.require_right;
  const scopeFlag = row.scope_key !== "*" ? ` --scope-key ${row.scope_key}` : "";
  if (row.error_code === DiagCode.E_PERMISSION_DENIED && reqRight !== undefined) {
    return { remedy: `grant ${reqRight} or use a human permit`, next_command: `capcli permit grant --rights ${reqRight}${scopeFlag}` };
  }
  const map: Readonly<Record<string, DerivedRemedy>> = {
    [DiagCode.E_TAINT_REJECTED]: {
      remedy: `signal untrusted for ${row.target}; re-emit from clean permit`,
      next_command: `capcli inspect ${row.cell_type}`,
    },
    [DiagCode.E_BUDGET_EXHAUSTED]: {
      remedy: `permit ${row.permit_id} budget exhausted`,
      next_command: `capcli permit inspect ${row.permit_id}`,
    },
    ...FENCE_DRIFT_REMEDY,
    [DiagCode.E_CAS_DRIFT]: FENCE_DRIFT_REMEDY[DiagCode.E_STALE_FENCE],
    [DiagCode.E_SCOPE_DENIED]: { remedy: `scope ${row.scope_key} denied for permit ${row.permit_id}`, next_command: "capcli status" },
    [DiagCode.E_PERMISSION_DENIED]: {
      remedy: `permit ${row.permit_id} missing required right for ${row.target}`,
      next_command: "capcli status --caps",
    },
    [DiagCode.E_IO_AMBIGUOUS]: {
      remedy: `reconcile ambiguous io for ${row.signal_id}`,
      next_command: "capcli data reconcile-io <io_id> --resolution ok",
    },
    [DiagCode.E_MISSING_SECRET]: {
      remedy: "configure missing vault secret (pipe value via stdin)",
      next_command: "capcli permit secret-set <vault_ref> < secret_file",
    },
    [DiagCode.E_APPROVAL_REQUIRED]: { remedy: "pending apply requires human approval", next_command: "capcli inspect pending_applies" },
    [DiagCode.E_WAIT_PARKED]: {
      remedy: `signal ${row.signal_id} parked; inspect corr before retry`,
      next_command: `capcli inspect ${row.corr_id}`,
    },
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
  const msgName = registry?.cells[row.cell_type] === undefined ? "" : messageOfTarget(row.target);
  const reqRight =
    row.error_code === DiagCode.E_PERMISSION_DENIED ? registry?.cells[row.cell_type]?.messages[msgName]?.require_right : undefined;
  const {
    seq: _seq,
    partition_key: _partition_key,
    audit_meta_json: _audit_meta_json,
    input_json: _input_json,
    prefetched_json: _prefetched_json,
    ctx_ts: _ctx_ts,
    attempts: _attempts,
    effects_json: _effects_json,
    logs_json: _logs_json,
    ingest_ts: _ingest_ts,
    commit_seq: _commit_seq,
    state_epoch: _state_epoch,
    schema_ver: _schema_ver,
    taint: _taint,
    deleted_at: _deleted_at,
    post_state_zst: _post_state_zst,
    ...turnBase
  } = row;
  return {
    ...turnBase,
    remedy: derived.remedy,
    next_command: derived.next_command,
    ...(reqRight !== undefined
      ? { required_right: reqRight, ...(permit !== null && permit !== undefined ? { held_rights: permit.rights } : {}) }
      : {}),
  };
}

export function projectInspectCorr(
  corrId: string,
  rows: readonly JournalRow[],
  registry: RegistryJson | null,
  signals: readonly CorrSignalRecord[] = [],
): InspectCorrResult {
  const projected: InspectCorrSignal[] = signals.map((s) => ({
    signal_id: s.signalId,
    target: s.target,
    status: s.status,
    attempts: s.attempts,
    deliver_at: s.deliverAt,
    leased_until: s.leasedUntil,
  }));
  const pending = projected.filter((s) => s.status === "queued" || s.status === "leased");
  return { corr_id: corrId, turns: rows.map((r) => projectInspectTurn(r, registry)), signals: projected, pending_signals: pending };
}

export const projectInspectPermit = (permit: PermitSummary): InspectPermitResult => ({ permit });

export function projectInspectResource(spec: ResourceSpec, ambiguous: number): InspectResourceResult {
  return {
    resource_id: spec.id,
    static: {
      id: spec.id,
      ops: Object.keys(spec.operations),
      openapi_lock_sha: spec.openapi_lock?.spec_sha256 ?? null,
      vault_refs: spec.vault_refs,
      has_webhook: spec.webhook !== undefined,
    },
    live: { ambiguous },
  };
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
  const got = outcome.effects.map((e: Effect) => e.kind);
  if (expected.length === got.length && expected.every((k, i) => k === got[i])) return { ...outcome, match: true };
  return { ...outcome, match: false, drift: { expected, got } };
}
