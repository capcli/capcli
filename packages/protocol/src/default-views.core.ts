import type { DefaultViewId } from "./cli.types.js";
import { hasOwn } from "./record.core.js";
import type { RegistryViewColumn, RegistryViewParam, ViewSpec } from "./system.types.js";
import { viewColCore } from "./view.core.js";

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

const COL_TYPE: Readonly<Record<string, RegistryViewColumn["type"]>> = { s: "string", i: "int", j: "json" };
const COL_CLASS: Readonly<Record<string, RegistryViewColumn["field_class"]>> = {
  k: "key",
  d: "identity",
  m: "semantic",
  v: "volatile",
};
const colsCore = (spec: string): readonly RegistryViewColumn[] =>
  spec.split(" ").map((pair) => {
    const [name = "", type = "s", fieldClass = "m"] = pair.split(":");
    return viewColCore(name, COL_TYPE[type] ?? "string", COL_CLASS[fieldClass] ?? "semantic");
  });
const signalCols = (withStatus: boolean): readonly RegistryViewColumn[] =>
  colsCore(`id:s:k target:s:m scope_key:s:d corr_id:s:d priority:s:m${withStatus ? " status:s:m" : ""} attempts:i:m deliver_at:i:v`);
const CELL_SCOPE_COLS = "cell_type:s:d scope_key:s:d";
const SCHEMA_EPOCH_TAINT_COLS = "schema_ver:i:m state_epoch:i:v taint:s:m";

const DEFAULT_VIEW_ENTRIES: Readonly<Record<DefaultViewId, ViewSpec>> = {
  subsequences: buildViewSpecCore({
    key_col: "seq_sig",
    optional_params: [],
    fence_cols: ["seq_sig", "runs"],
    columns: colsCore("seq_sig:s:k runs:i:m last_ts:i:v"),
  }),
  inbox: buildViewSpecCore({ key_col: "id", optional_params: [], fence_cols: ["target", "status"], columns: signalCols(true) }),
  dlq: buildViewSpecCore({ key_col: "id", optional_params: [], fence_cols: ["target", "attempts"], columns: signalCols(false) }),
  quarantined: buildViewSpecCore({
    key_col: "cell_key",
    optional_params: [],
    fence_cols: ["cell_type", "partition_key", "taint"],
    columns: colsCore(`cell_key:s:k cell_type:s:m partition_key:s:d scope_key:s:d ${SCHEMA_EPOCH_TAINT_COLS} paused_until:i:v`),
  }),
  ambiguous: buildViewSpecCore({
    key_col: "id",
    optional_params: [],
    fence_cols: ["resource_id", "op"],
    columns: colsCore("id:s:k signal_id:s:d resource_id:s:m op:s:m scope_key:s:d attempts:i:m deliver_at:i:v"),
  }),
  pending_applies: buildViewSpecCore({
    key_col: "id",
    optional_params: ["status"],
    fence_cols: ["bundle_sha256", "change_class", "status"],
    columns: colsCore(
      "id:s:k root_id:s:d bundle_sha256:s:m base_bundle_sha:s:m env:s:m change_class:s:m proposed_by:s:d created_at:i:v status:s:m",
    ),
    params: [param("status", "string", true)],
    root_only: true,
  }),
  cell_state: buildViewSpecCore({
    key_col: "partition_key",
    optional_params: ["partition_key"],
    fence_cols: ["status", "taint", "json_state"],
    columns: colsCore(`partition_key:s:k ${CELL_SCOPE_COLS} ${SCHEMA_EPOCH_TAINT_COLS} status:s:m json_state:j:m last_ts:i:v`),
    params: [param("cell_type", "string", false), param("partition_key", "string", true)],
  }),
  turns: buildViewSpecCore({
    key_col: "turn_id",
    optional_params: ["cell_type", "permit_id", "since_ts", "outcome", "session_id"],
    fence_cols: ["outcome", "error_code"],
    columns: colsCore("turn_id:s:k ingest_ts:i:m outcome:s:m error_code:s:m target:s:m cell_type:s:d permit_id:s:d scope_key:s:d"),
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
