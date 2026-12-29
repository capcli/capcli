import { type DefaultViewId, type RegistryViewColumn, type RegistryViewParam, type ViewSpec, hasOwn, viewColCore } from "@capcli/protocol";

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

export const buildViewSpecCore = (
  input: Pick<ViewSpec, "key_col" | "optional_params" | "fence_cols" | "columns"> & Partial<Pick<ViewSpec, "params" | "root_only">>,
): ViewSpec => {
  const { key_col, optional_params, fence_cols, columns, params = [], root_only = false } = input;
  return {
    key_col,
    optional_params,
    fence_cols,
    columns,
    params,
    volatile_cols: columns.filter((column) => column.field_class === "volatile").map((column) => column.name),
    secret_cols: columns.filter((column) => column.field_class === "secret").map((column) => column.name),
    root_only,
  };
};

const param = (name: string, type: RegistryViewParam["type"], optional: boolean): RegistryViewParam => ({ name, type, optional });

type ColTuple = readonly [string, RegistryViewColumn["type"], RegistryViewColumn["field_class"]];

const colsCore = (tuples: readonly ColTuple[]): readonly RegistryViewColumn[] =>
  tuples.map(([name, type, fieldClass]) => viewColCore(name, type, fieldClass));

const signalCols = (withStatus: boolean): readonly RegistryViewColumn[] => [
  viewColCore("id", "string", "key"),
  viewColCore("target", "string", "semantic"),
  viewColCore("scope_key", "string", "identity"),
  viewColCore("corr_id", "string", "identity"),
  viewColCore("priority", "string", "semantic"),
  ...(withStatus ? [viewColCore("status", "string", "semantic")] : []),
  viewColCore("attempts", "int", "semantic"),
  viewColCore("deliver_at", "int", "volatile"),
];

const CELL_SCOPE_COLS: readonly ColTuple[] = [
  ["cell_type", "string", "identity"],
  ["scope_key", "string", "identity"],
];
const SCHEMA_EPOCH_TAINT_COLS: readonly ColTuple[] = [
  ["schema_ver", "int", "semantic"],
  ["state_epoch", "int", "volatile"],
  ["taint", "string", "semantic"],
];

const DEFAULT_VIEW_ENTRIES: Readonly<Record<DefaultViewId, ViewSpec>> = {
  subsequences: buildViewSpecCore({
    key_col: "seq_sig",
    optional_params: [],
    fence_cols: ["seq_sig", "runs"],
    columns: [viewColCore("seq_sig", "string", "key"), viewColCore("runs", "int", "semantic"), viewColCore("last_ts", "int", "volatile")],
  }),
  inbox: buildViewSpecCore({ key_col: "id", optional_params: [], fence_cols: ["target", "status"], columns: signalCols(true) }),
  dlq: buildViewSpecCore({ key_col: "id", optional_params: [], fence_cols: ["target", "attempts"], columns: signalCols(false) }),
  quarantined: buildViewSpecCore({
    key_col: "cell_key",
    optional_params: [],
    fence_cols: ["cell_type", "partition_key", "taint"],
    columns: colsCore([
      ["cell_key", "string", "key"],
      ["cell_type", "string", "semantic"],
      ["partition_key", "string", "identity"],
      ["scope_key", "string", "identity"],
      ...SCHEMA_EPOCH_TAINT_COLS,
      ["paused_until", "int", "volatile"],
    ]),
  }),
  ambiguous: buildViewSpecCore({
    key_col: "id",
    optional_params: [],
    fence_cols: ["resource_id", "op"],
    columns: [
      viewColCore("id", "string", "key"),
      viewColCore("signal_id", "string", "identity"),
      viewColCore("resource_id", "string", "semantic"),
      viewColCore("op", "string", "semantic"),
      viewColCore("scope_key", "string", "identity"),
      viewColCore("attempts", "int", "semantic"),
      viewColCore("deliver_at", "int", "volatile"),
    ],
  }),
  pending_applies: buildViewSpecCore({
    key_col: "id",
    optional_params: ["status"],
    fence_cols: ["bundle_sha256", "change_class", "status"],
    columns: [
      viewColCore("id", "string", "key"),
      viewColCore("root_id", "string", "identity"),
      viewColCore("bundle_sha256", "string", "semantic"),
      viewColCore("base_bundle_sha", "string", "semantic"),
      viewColCore("env", "string", "semantic"),
      viewColCore("change_class", "string", "semantic"),
      viewColCore("proposed_by", "string", "identity"),
      viewColCore("created_at", "int", "volatile"),
      viewColCore("status", "string", "semantic"),
    ],
    params: [param("status", "string", true)],
    root_only: true,
  }),
  cell_state: buildViewSpecCore({
    key_col: "partition_key",
    optional_params: ["partition_key"],
    fence_cols: ["status", "taint", "json_state"],
    columns: colsCore([
      ["partition_key", "string", "key"],
      ...CELL_SCOPE_COLS,
      ...SCHEMA_EPOCH_TAINT_COLS,
      ["status", "string", "semantic"],
      ["json_state", "json", "semantic"],
      ["last_ts", "int", "volatile"],
    ]),
    params: [param("cell_type", "string", false), param("partition_key", "string", true)],
  }),
  turns: buildViewSpecCore({
    key_col: "turn_id",
    optional_params: ["cell_type", "permit_id", "since_ts", "outcome", "session_id"],
    fence_cols: ["outcome", "error_code"],
    columns: [
      viewColCore("turn_id", "string", "key"),
      viewColCore("ingest_ts", "int", "semantic"),
      viewColCore("outcome", "string", "semantic"),
      viewColCore("error_code", "string", "semantic"),
      viewColCore("target", "string", "semantic"),
      viewColCore("cell_type", "string", "identity"),
      viewColCore("permit_id", "string", "identity"),
      viewColCore("scope_key", "string", "identity"),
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

export function getDefaultViewEntryCore(viewId: DefaultViewId): ViewSpec {
  return DEFAULT_VIEW_ENTRIES[viewId];
}
