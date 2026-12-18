import { type DefaultViewId, type JcsObject, type RegistryViewColumn, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
import type { CapsResult, InspectCellTurnsResult } from "./surface.types";

const DEFAULT_VIEWS_SQL: Readonly<Record<DefaultViewId, string>> = {
  subsequences:
    "SELECT seq_sig, COUNT(*) AS runs, MAX(ingest_ts) AS last_ts FROM (SELECT corr_id, GROUP_CONCAT(target, ' -> ') AS seq_sig, COUNT(*) AS steps, MAX(ingest_ts) AS ingest_ts FROM journal WHERE (:scope_key = '*' OR scope_key = :scope_key) GROUP BY corr_id HAVING steps >= 2) WHERE (:cursor IS NULL OR seq_sig > :cursor) GROUP BY seq_sig HAVING runs >= 3 ORDER BY seq_sig ASC LIMIT :limit",
  inbox:
    "SELECT id, target, scope_key, corr_id, priority, status, attempts, deliver_at FROM signals WHERE status IN ('queued', 'leased') AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
  dlq: "SELECT id, target, scope_key, corr_id, priority, attempts, deliver_at FROM signals WHERE status = 'dlq' AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
  quarantined:
    "SELECT (cell_type || ':' || partition_key) AS cell_key, cell_type, partition_key, scope_key, schema_ver, state_epoch, taint, paused_until FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR (cell_type || ':' || partition_key) > :cursor) ORDER BY cell_key ASC LIMIT :limit",
  ambiguous:
    "SELECT id, signal_id, resource_id, op, scope_key, attempts, deliver_at FROM io_outbox WHERE status = 'ambiguous' AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
  pending_applies:
    "SELECT id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status FROM pending_applies WHERE (:status IS NULL OR status = :status) AND (:scope_key = '*' OR :scope_key != '') AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
  cell_state:
    "SELECT partition_key, cell_type, scope_key, schema_ver, state_epoch, taint, status, json_state, last_ts FROM cells WHERE cell_type = :cell_type AND deleted_at IS NULL AND (:partition_key IS NULL OR partition_key = :partition_key) AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit",
  turns:
    "SELECT turn_id, ingest_ts, outcome, error_code, target, cell_type, permit_id, scope_key FROM journal WHERE (:scope_key = '*' OR scope_key = :scope_key) AND (:cell_type IS NULL OR cell_type = :cell_type) AND (:permit_id IS NULL OR permit_id = :permit_id) AND (:since_ts IS NULL OR ingest_ts >= :since_ts) AND (:outcome IS NULL OR outcome = :outcome) AND (:session_id IS NULL OR json_extract(audit_meta_json, '$.session_id') = :session_id) AND (:cursor IS NULL OR turn_id > :cursor) ORDER BY turn_id ASC LIMIT :limit",
};

const col = (name: string, type: RegistryViewColumn["type"], field_class: RegistryViewColumn["field_class"]): RegistryViewColumn => ({
  name,
  type,
  field_class,
});

const viewDef = (
  key_col: string,
  optional_params: readonly string[],
  fence_cols: readonly string[],
  columns: readonly RegistryViewColumn[],
): RegistryViewEntry => ({ key_col, optional_params, fence_cols, columns });

const DEFAULT_VIEW_ENTRIES: Readonly<Record<DefaultViewId, RegistryViewEntry>> = {
  subsequences: viewDef(
    "seq_sig",
    [],
    ["seq_sig", "runs"],
    [col("seq_sig", "string", "key"), col("runs", "int", "semantic"), col("last_ts", "int", "volatile")],
  ),
  inbox: viewDef(
    "id",
    [],
    ["target", "status"],
    [
      col("id", "string", "key"),
      col("target", "string", "semantic"),
      col("scope_key", "string", "identity"),
      col("corr_id", "string", "identity"),
      col("priority", "string", "semantic"),
      col("status", "string", "semantic"),
      col("attempts", "int", "semantic"),
      col("deliver_at", "int", "volatile"),
    ],
  ),
  dlq: viewDef(
    "id",
    [],
    ["target", "attempts"],
    [
      col("id", "string", "key"),
      col("target", "string", "semantic"),
      col("scope_key", "string", "identity"),
      col("corr_id", "string", "identity"),
      col("priority", "string", "semantic"),
      col("attempts", "int", "semantic"),
      col("deliver_at", "int", "volatile"),
    ],
  ),
  quarantined: viewDef(
    "cell_key",
    [],
    ["cell_type", "partition_key", "taint"],
    [
      col("cell_key", "string", "key"),
      col("cell_type", "string", "semantic"),
      col("partition_key", "string", "identity"),
      col("scope_key", "string", "identity"),
      col("schema_ver", "int", "semantic"),
      col("state_epoch", "int", "volatile"),
      col("taint", "string", "semantic"),
      col("paused_until", "int", "volatile"),
    ],
  ),
  ambiguous: viewDef(
    "id",
    [],
    ["resource_id", "op"],
    [
      col("id", "string", "key"),
      col("signal_id", "string", "identity"),
      col("resource_id", "string", "semantic"),
      col("op", "string", "semantic"),
      col("scope_key", "string", "identity"),
      col("attempts", "int", "semantic"),
      col("deliver_at", "int", "volatile"),
    ],
  ),
  pending_applies: viewDef(
    "id",
    ["status"],
    ["bundle_sha256", "change_class", "status"],
    [
      col("id", "string", "key"),
      col("root_id", "string", "identity"),
      col("bundle_sha256", "string", "semantic"),
      col("base_bundle_sha", "string", "semantic"),
      col("env", "string", "semantic"),
      col("change_class", "string", "semantic"),
      col("proposed_by", "string", "identity"),
      col("created_at", "int", "volatile"),
      col("status", "string", "semantic"),
    ],
  ),
  cell_state: viewDef(
    "partition_key",
    ["partition_key"],
    ["status", "taint", "json_state"],
    [
      col("partition_key", "string", "key"),
      col("cell_type", "string", "identity"),
      col("scope_key", "string", "identity"),
      col("schema_ver", "int", "semantic"),
      col("state_epoch", "int", "volatile"),
      col("taint", "string", "semantic"),
      col("status", "string", "semantic"),
      col("json_state", "json", "semantic"),
      col("last_ts", "int", "volatile"),
    ],
  ),
  turns: viewDef(
    "turn_id",
    ["cell_type", "permit_id", "since_ts", "outcome", "session_id"],
    ["outcome", "error_code"],
    [
      col("turn_id", "string", "key"),
      col("ingest_ts", "int", "semantic"),
      col("outcome", "string", "semantic"),
      col("error_code", "string", "semantic"),
      col("target", "string", "semantic"),
      col("cell_type", "string", "identity"),
      col("permit_id", "string", "identity"),
      col("scope_key", "string", "identity"),
    ],
  ),
};

const CAPS_VIEW_ENTRY: RegistryViewEntry = viewDef(
  "id",
  ["attention", "slice", "permit_id"],
  ["kind", "rows", "quarantined", "dlq", "ambiguous", "can_invoke"],
  [
    col("id", "string", "key"),
    col("kind", "string", "semantic"),
    col("name", "string", "semantic"),
    col("schema_ver", "int", "semantic"),
    col("summary", "string", "semantic"),
    col("retired", "boolean", "semantic"),
    col("rows", "int", "semantic"),
    col("quarantined", "int", "semantic"),
    col("dlq", "int", "semantic"),
    col("ambiguous", "int", "semantic"),
    col("can_invoke", "string", "semantic"),
    col("in_slice", "boolean", "semantic"),
  ],
);

const STATIC_INSPECT_VIEWS: Readonly<Record<string, DefaultViewId>> = {
  inbox: "inbox",
  dlq: "dlq",
  quarantined: "quarantined",
  ambiguous: "ambiguous",
  pending_applies: "pending_applies",
};

export function isDefaultViewIdCore(viewId: string): viewId is DefaultViewId {
  return viewId in DEFAULT_VIEWS_SQL;
}

export function getDefaultViewsSqlCore(): Readonly<Record<DefaultViewId, string>> {
  return DEFAULT_VIEWS_SQL;
}

export function getDefaultViewEntryCore(viewId: DefaultViewId): RegistryViewEntry {
  return DEFAULT_VIEW_ENTRIES[viewId];
}

export function getCapsViewEntryCore(): RegistryViewEntry {
  return CAPS_VIEW_ENTRY;
}

export function toCapsSyncEntitiesCore(caps: CapsResult): readonly JcsObject[] {
  const cells: readonly JcsObject[] = caps.cells.map((c) => ({
    id: `cell:${c.id}`,
    kind: "cell",
    name: c.id,
    schema_ver: c.schema_ver,
    summary: c.summary,
    retired: c.retired,
    rows: c.rows,
    quarantined: c.quarantined,
    dlq: c.dlq,
    ambiguous: 0,
    can_invoke: `${c.can_invoke.covered}/${c.can_invoke.total}`,
    in_slice: Boolean(c.in_slice),
  }));
  const resources: readonly JcsObject[] = caps.resources.map((r) => ({
    id: `resource:${r.id}`,
    kind: "resource",
    name: r.id,
    schema_ver: 0,
    summary: `${r.ops_count} ops`,
    retired: false,
    rows: r.ops_count,
    quarantined: 0,
    dlq: 0,
    ambiguous: r.ambiguous,
    can_invoke: "-",
    in_slice: false,
  }));
  const views: readonly JcsObject[] = caps.views.map((v) => ({
    id: `view:${v}`,
    kind: "view",
    name: v,
    schema_ver: 0,
    summary: "view",
    retired: false,
    rows: 0,
    quarantined: 0,
    dlq: 0,
    ambiguous: 0,
    can_invoke: "-",
    in_slice: false,
  }));
  const applies: readonly JcsObject[] = caps.pending_applies.map((p) => ({
    id: `pending:${p.id}`,
    kind: "pending_apply",
    name: p.id,
    schema_ver: 0,
    summary: `${p.change_class} ${p.env}`,
    retired: false,
    rows: 1,
    quarantined: 0,
    dlq: 0,
    ambiguous: 0,
    can_invoke: "-",
    in_slice: false,
  }));
  return [...cells, ...resources, ...views, ...applies];
}

export function toTurnSyncEntitiesCore(turns: InspectCellTurnsResult): readonly JcsObject[] {
  return turns.turns.map((t) => ({
    turn_id: t.turn_id,
    ingest_ts: t.ingest_ts,
    outcome: t.outcome,
    error_code: t.error_code ?? "-",
    target: t.target,
    cell_type: t.target.split(".")[0]?.split(":")[0] ?? "",
    permit_id: t.permit_id,
    scope_key: "*",
  }));
}

export function resolveInspectViewTargetCore(target: string): {
  readonly viewId: DefaultViewId;
  readonly params: JcsObject;
} {
  const direct = STATIC_INSPECT_VIEWS[target];
  if (direct !== undefined) return { viewId: direct, params: direct === "pending_applies" ? { status: "pending" } : {} };
  const colon = target.indexOf(":");
  if (colon > 0 && colon < target.length - 1) {
    return { viewId: "cell_state", params: { cell_type: target.slice(0, colon), partition_key: target.slice(colon + 1) } };
  }
  throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view inspect target ${target}`);
}
