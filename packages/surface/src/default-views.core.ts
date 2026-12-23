import type { DefaultViewId, RegistryViewColumn, RegistryViewEntry, RegistryViewParam } from "@capcli/protocol";
import { hasOwn } from "@capcli/protocol";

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
    "SELECT id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status FROM pending_applies WHERE (:status IS NULL OR status = :status) AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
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

const viewDef = (input: {
  readonly key_col: string;
  readonly optional_params: readonly string[];
  readonly fence_cols: readonly string[];
  readonly columns: readonly RegistryViewColumn[];
  readonly params?: readonly RegistryViewParam[] | undefined;
  readonly root_only?: boolean | undefined;
}): RegistryViewEntry => {
  const { key_col, optional_params, fence_cols, columns, params = [], root_only = false } = input;
  return { key_col, optional_params, fence_cols, columns, params, ...(root_only ? { root_only: true } : {}) };
};

const param = (name: string, type: RegistryViewParam["type"], optional: boolean): RegistryViewParam => ({ name, type, optional });

const signalCols = (withStatus: boolean): readonly RegistryViewColumn[] => [
  col("id", "string", "key"),
  col("target", "string", "semantic"),
  col("scope_key", "string", "identity"),
  col("corr_id", "string", "identity"),
  col("priority", "string", "semantic"),
  ...(withStatus ? [col("status", "string", "semantic")] : []),
  col("attempts", "int", "semantic"),
  col("deliver_at", "int", "volatile"),
];

const DEFAULT_VIEW_ENTRIES: Readonly<Record<DefaultViewId, RegistryViewEntry>> = {
  subsequences: viewDef({
    key_col: "seq_sig",
    optional_params: [],
    fence_cols: ["seq_sig", "runs"],
    columns: [col("seq_sig", "string", "key"), col("runs", "int", "semantic"), col("last_ts", "int", "volatile")],
  }),
  inbox: viewDef({ key_col: "id", optional_params: [], fence_cols: ["target", "status"], columns: signalCols(true) }),
  dlq: viewDef({ key_col: "id", optional_params: [], fence_cols: ["target", "attempts"], columns: signalCols(false) }),
  quarantined: viewDef({
    key_col: "cell_key",
    optional_params: [],
    fence_cols: ["cell_type", "partition_key", "taint"],
    columns: [
      col("cell_key", "string", "key"),
      col("cell_type", "string", "semantic"),
      col("partition_key", "string", "identity"),
      col("scope_key", "string", "identity"),
      col("schema_ver", "int", "semantic"),
      col("state_epoch", "int", "volatile"),
      col("taint", "string", "semantic"),
      col("paused_until", "int", "volatile"),
    ],
  }),
  ambiguous: viewDef({
    key_col: "id",
    optional_params: [],
    fence_cols: ["resource_id", "op"],
    columns: [
      col("id", "string", "key"),
      col("signal_id", "string", "identity"),
      col("resource_id", "string", "semantic"),
      col("op", "string", "semantic"),
      col("scope_key", "string", "identity"),
      col("attempts", "int", "semantic"),
      col("deliver_at", "int", "volatile"),
    ],
  }),
  pending_applies: viewDef({
    key_col: "id",
    optional_params: ["status"],
    fence_cols: ["bundle_sha256", "change_class", "status"],
    columns: [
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
    params: [param("status", "string", true)],
    root_only: true,
  }),
  cell_state: viewDef({
    key_col: "partition_key",
    optional_params: ["partition_key"],
    fence_cols: ["status", "taint", "json_state"],
    columns: [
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
    params: [param("cell_type", "string", false), param("partition_key", "string", true)],
  }),
  turns: viewDef({
    key_col: "turn_id",
    optional_params: ["cell_type", "permit_id", "since_ts", "outcome", "session_id"],
    fence_cols: ["outcome", "error_code"],
    columns: [
      col("turn_id", "string", "key"),
      col("ingest_ts", "int", "semantic"),
      col("outcome", "string", "semantic"),
      col("error_code", "string", "semantic"),
      col("target", "string", "semantic"),
      col("cell_type", "string", "identity"),
      col("permit_id", "string", "identity"),
      col("scope_key", "string", "identity"),
    ],
    params: [
      param("cell_type", "string", true),
      param("permit_id", "string", true),
      param("since_ts", "int", true),
      param("outcome", "string", true),
      param("session_id", "string", true),
    ],
  }),
};

export function isDefaultViewIdCore(viewId: string): viewId is DefaultViewId {
  return hasOwn(DEFAULT_VIEWS_SQL, viewId);
}

export function getDefaultViewsSqlCore(): Readonly<Record<DefaultViewId, string>> {
  return DEFAULT_VIEWS_SQL;
}

export function getDefaultViewEntryCore(viewId: DefaultViewId): RegistryViewEntry {
  return DEFAULT_VIEW_ENTRIES[viewId];
}
