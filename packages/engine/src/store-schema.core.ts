import { DEFAULT_SYSTEM_LIMITS, DiagCode, ENTITY_ID_RE, FIELD_PATH_RE, type HashFn, createCapcliError, isArrayOf } from "@capcli/protocol";
import type { MigrationPlanCore, MigrationStepCore, SchemaStateCore } from "./store.types.js";
const SIGNALS_PARTITION_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_signals_partition ON signals(status, target_cell, partition_key) WHERE partition_key IS NOT NULL";
const CORE_SCHEMA_DDL: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS runtime_meta (id INTEGER PRIMARY KEY CHECK (id = 1), instance_id TEXT NOT NULL, write_seq INTEGER NOT NULL DEFAULT 0, active_bundle_sha TEXT, instance_config_json TEXT NOT NULL, mirror_epoch INTEGER NOT NULL DEFAULT 0, mirror_gen INTEGER NOT NULL DEFAULT 0, heartbeat_ts INTEGER NOT NULL DEFAULT 0, cutover_locked INTEGER NOT NULL DEFAULT 0, commit_seq INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS applied_bundles (bundle_sha256 TEXT PRIMARY KEY, registry_json TEXT NOT NULL, contracts_dts TEXT NOT NULL, artifacts_zst BLOB NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS cells (cell_type TEXT NOT NULL, scope_key TEXT NOT NULL, partition_key TEXT NOT NULL, schema_ver INTEGER NOT NULL, state_epoch INTEGER NOT NULL DEFAULT 1, taint TEXT NOT NULL CHECK (taint IN ('clean','untrusted')), json_state TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active','paused','quarantined','retired','deleted')), paused_until INTEGER, retired_at INTEGER, deleted_at INTEGER, last_ts INTEGER NOT NULL, PRIMARY KEY (cell_type, scope_key, partition_key))",
  "CREATE INDEX IF NOT EXISTS idx_cells_status ON cells(status, cell_type, scope_key) WHERE deleted_at IS NULL",
  "CREATE TABLE IF NOT EXISTS signals (id TEXT PRIMARY KEY, target TEXT NOT NULL, target_cell TEXT, payload_ref TEXT NOT NULL, permit_id TEXT NOT NULL, root_id TEXT NOT NULL, scope_key TEXT NOT NULL, corr_id TEXT NOT NULL, causation_id TEXT, cancel_key TEXT, deliver_at INTEGER NOT NULL, idempotency_key TEXT NOT NULL, priority TEXT NOT NULL CHECK (priority IN ('CONTROL','OPS','WORK')), schema_ver INTEGER NOT NULL, precondition_json TEXT, taint TEXT NOT NULL CHECK (taint IN ('clean','untrusted')), attempts INTEGER NOT NULL DEFAULT 0, leased_until INTEGER, status TEXT NOT NULL CHECK (status IN ('queued','leased','committed','cancelled','cancelled_revoked','expired','dlq','ambiguous')), audit_meta_json TEXT, partition_key TEXT)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_signals_dedup ON signals(scope_key, target, idempotency_key)",
  "CREATE INDEX IF NOT EXISTS idx_signals_claim ON signals(status, deliver_at, priority, id)",
  "CREATE INDEX IF NOT EXISTS idx_signals_corr ON signals(corr_id)",
  "CREATE INDEX IF NOT EXISTS idx_signals_target_cell ON signals(target_cell) WHERE target_cell IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_signals_cancel ON signals(scope_key, cancel_key) WHERE cancel_key IS NOT NULL",
  SIGNALS_PARTITION_INDEX_SQL,
  "CREATE TABLE IF NOT EXISTS io_outbox (id TEXT PRIMARY KEY, signal_id TEXT NOT NULL, permit_id TEXT NOT NULL DEFAULT '', resource_id TEXT NOT NULL, op TEXT NOT NULL, scope_key TEXT NOT NULL, req_json TEXT NOT NULL, reply_to TEXT NOT NULL, idempotency_key TEXT NOT NULL, deliver_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL CHECK (status IN ('pending','in_flight','done','ambiguous','failed')), leased_until INTEGER, http_status INTEGER, error_code TEXT, created_at INTEGER NOT NULL)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_dedup ON io_outbox(signal_id, resource_id, op, idempotency_key)",
  "CREATE INDEX IF NOT EXISTS idx_outbox_claim ON io_outbox(status, deliver_at, id)",
  "CREATE INDEX IF NOT EXISTS idx_outbox_quota ON io_outbox(resource_id, created_at)",
  "CREATE TABLE IF NOT EXISTS blobs (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL, mime TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS blob_refs (sha256 TEXT NOT NULL, scope_key TEXT NOT NULL, ref_kind TEXT NOT NULL, ref_id TEXT NOT NULL, PRIMARY KEY (sha256, scope_key, ref_kind, ref_id))",
  "CREATE INDEX IF NOT EXISTS idx_blob_refs_ref ON blob_refs(scope_key, ref_kind, ref_id)",
  "CREATE TABLE IF NOT EXISTS permits (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, principal TEXT NOT NULL CHECK (principal IN ('human','agent','service')), taint TEXT NOT NULL CHECK (taint IN ('clean','untrusted')), scope_key TEXT NOT NULL, rights_json TEXT NOT NULL, webhook_resource TEXT, turn_budget INTEGER NOT NULL, paused_until INTEGER, expires_at INTEGER, revoked_at INTEGER)",
  "CREATE INDEX IF NOT EXISTS idx_permits_webhook ON permits(webhook_resource) WHERE webhook_resource IS NOT NULL AND revoked_at IS NULL",
  "CREATE TABLE IF NOT EXISTS journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL UNIQUE, signal_id TEXT NOT NULL, corr_id TEXT NOT NULL, target TEXT NOT NULL, cell_type TEXT NOT NULL, partition_key TEXT NOT NULL, scope_key TEXT NOT NULL, permit_id TEXT NOT NULL, audit_meta_json TEXT, input_json TEXT NOT NULL, pre_state_json TEXT, prefetched_json TEXT, ctx_ts INTEGER NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER NOT NULL, attempts INTEGER NOT NULL, budget_spent INTEGER NOT NULL, error_code TEXT, state_diff_json TEXT, effects_json TEXT NOT NULL, logs_json TEXT NOT NULL, ingest_ts INTEGER NOT NULL, commit_seq INTEGER, state_epoch INTEGER NOT NULL DEFAULT 0, schema_ver INTEGER NOT NULL DEFAULT 1, taint TEXT NOT NULL DEFAULT 'clean' CHECK (taint IN ('clean','untrusted')), deleted_at INTEGER, post_state_zst BLOB)",
  "CREATE TABLE IF NOT EXISTS pending_applies (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, bundle_sha256 TEXT NOT NULL, base_bundle_sha TEXT, env TEXT NOT NULL, change_class TEXT NOT NULL, proposed_by TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired')))",
  "CREATE INDEX IF NOT EXISTS idx_pending_root_status ON pending_applies(root_id, status)",
  "CREATE TABLE IF NOT EXISTS denial_events (id INTEGER PRIMARY KEY AUTOINCREMENT, permit_id TEXT NOT NULL, target TEXT NOT NULL, error_code TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_denials_permit_ts ON denial_events(permit_id, created_at)",
];
export function buildCoreSchemaDdlCore(): readonly string[] {
  return CORE_SCHEMA_DDL;
}
export function buildJournalIndexDdlCore(): readonly string[] {
  return [
    "CREATE INDEX IF NOT EXISTS idx_journal_cell_ingest ON journal(cell_type, ingest_ts)",
    "CREATE INDEX IF NOT EXISTS idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)",
    "CREATE INDEX IF NOT EXISTS idx_journal_permit_ingest ON journal(permit_id, ingest_ts)",
    "CREATE INDEX IF NOT EXISTS idx_journal_corr ON journal(corr_id, seq)",
    "CREATE INDEX IF NOT EXISTS idx_journal_session ON journal(json_extract(audit_meta_json, '$.session_id'), seq)",
    "CREATE INDEX IF NOT EXISTS idx_journal_scope_ingest ON journal(scope_key, ingest_ts DESC, seq DESC)",
    "CREATE INDEX IF NOT EXISTS idx_journal_commit_seq ON journal(commit_seq)",
  ];
}

export function assertSafeDbPathCore(dbPath: string): string {
  if (dbPath.length === 0 || dbPath.trim() !== dbPath || dbPath.includes("\0") || dbPath === ":memory:" || dbPath.startsWith("file:")) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unsafe db path ${dbPath}`, culprit: "caller" });
  }
  if (dbPath.split(/[\\/]/).includes(".."))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `db path traversal ${dbPath}`, culprit: "caller" });
  return dbPath;
}

export function buildCellIndexDdlCore(
  cellId: string,
  indexes: readonly (string | readonly string[])[],
  sha256: HashFn,
  maxIndexes: number = DEFAULT_SYSTEM_LIMITS.max_indexes,
): readonly string[] {
  if (!ENTITY_ID_RE.test(cellId)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid cell id ${cellId}` });
  if (indexes.length > maxIndexes) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `cell ${cellId} exceeds ${maxIndexes} indexes`,
      culprit: "cell",
      measured: indexes.length,
      ceiling: maxIndexes,
    });
  }
  const prefix = `${cellId.replace(/[^a-zA-Z0-9_]/g, "_")}_${sha256(cellId).slice(0, 6)}`;
  return indexes.map((spec, idx) => {
    const fields = isArrayOf(spec) ? spec : [spec];
    if (fields.length === 0 || !fields.every((f) => typeof f === "string" && FIELD_PATH_RE.test(f))) {
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid index field on ${cellId}` });
    }
    const cols = fields.map((f) => `json_extract(json_state, '$.${f}')`).join(", ");
    return `CREATE INDEX IF NOT EXISTS idx_cell_${prefix}_${idx} ON cells(scope_key, ${cols}) WHERE cell_type = '${cellId}' AND deleted_at IS NULL`;
  });
}

/**
 * Canonical schema version. Fresh databases are created at v3 directly.
 * Existing databases follow the established boot pattern: the migration
 * planner applies each step atomically after a pre-migration backup, and
 * any shape the planner cannot prove is a typed E_SCHEMA_DRIFT refusal.
 */
export const ENGINE_SCHEMA_VERSION = 3;

const MIGRATION_STEPS_CORE: readonly MigrationStepCore[] = [
  { fromVersion: 1, toVersion: 2, statements: ["ALTER TABLE signals ADD COLUMN partition_key TEXT", SIGNALS_PARTITION_INDEX_SQL] },
  {
    fromVersion: 2,
    toVersion: 3,
    statements: [
      "ALTER TABLE runtime_meta ADD COLUMN commit_seq INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE journal ADD COLUMN commit_seq INTEGER",
      "ALTER TABLE journal ADD COLUMN state_epoch INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE journal ADD COLUMN schema_ver INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE journal ADD COLUMN taint TEXT NOT NULL DEFAULT 'clean' CHECK (taint IN ('clean','untrusted'))",
      "ALTER TABLE journal ADD COLUMN deleted_at INTEGER",
      "ALTER TABLE journal ADD COLUMN post_state_zst BLOB",
      "CREATE INDEX IF NOT EXISTS idx_journal_commit_seq ON journal(commit_seq)",
    ],
  },
];

const schemaDrift = (msg: string): never => {
  throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: msg, culprit: "engine" });
};

export function planMigrationCore(state: SchemaStateCore, targetVersion: number): MigrationPlanCore {
  const { userVersion, tableCount } = state;
  if (!Number.isInteger(userVersion) || userVersion < 0 || tableCount < 0)
    schemaDrift(`invalid schema state v${userVersion} tables=${tableCount}`);
  if (tableCount === 0 && userVersion === 0) return { kind: "fresh", fromVersion: 0, toVersion: targetVersion, steps: [] };
  if (userVersion === 0) schemaDrift("foreign database: user_version 0 with existing tables");
  if (tableCount === 0) schemaDrift(`schema v${userVersion} with no tables`);
  if (userVersion > targetVersion) schemaDrift(`schema v${userVersion} newer than supported v${targetVersion}; downgrade refused`);
  if (userVersion === targetVersion) return { kind: "current", fromVersion: userVersion, toVersion: targetVersion, steps: [] };
  const steps: MigrationStepCore[] = [];
  for (let v = userVersion; v < targetVersion; v += 1) {
    const step = MIGRATION_STEPS_CORE.find((s) => s.fromVersion === v && s.toVersion === v + 1);
    if (step === undefined) schemaDrift(`no migration step from schema v${v}`);
    else steps.push(step);
  }
  return { kind: "migrate", fromVersion: userVersion, toVersion: targetVersion, steps };
}

const normalizeSchemaSqlCore = (sql: string): string =>
  sql
    .replace(/\bIF NOT EXISTS\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([(),;=])\s*/g, "$1")
    .trim()
    .replace(/;$/, "")
    .toLowerCase();

const schemaFingerprintCore = (schemaSql: readonly string[], sha256: HashFn): string =>
  sha256([...schemaSql].map(normalizeSchemaSqlCore).sort().join("\n"));

const expectedSchemaFingerprintCore = (sha256: HashFn): string =>
  schemaFingerprintCore([...CORE_SCHEMA_DDL, ...buildJournalIndexDdlCore()], sha256);

export function assertSchemaFingerprintCore(schemaSql: readonly string[], sha256: HashFn): void {
  const actual = schemaFingerprintCore(schemaSql, sha256);
  const expected = expectedSchemaFingerprintCore(sha256);
  if (actual !== expected)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `schema fingerprint ${actual} != expected ${expected}`,
      culprit: "engine",
    });
}

export const assertMigrationShapeCore = (schemaSql: readonly string[], fromVersion: number): void => {
  const joined = schemaSql.join("\n").toLowerCase();
  const signalsSql = schemaSql.find((sql) => sql.toLowerCase().includes("create table signals"))?.toLowerCase() ?? "";
  const journalSql = schemaSql.find((sql) => sql.toLowerCase().includes("create table journal"))?.toLowerCase() ?? "";
  if (fromVersion === 2 && journalSql.includes("commit_seq"))
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "schema v2 database already contains v3 column journal.commit_seq; refusing migration, restore a consistent backup",
      culprit: "engine",
    });
  if (fromVersion === 1 && signalsSql.includes("partition_key"))
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "schema v1 database already contains v2 column signals.partition_key; refusing migration, restore a consistent backup",
      culprit: "engine",
    });
  for (const table of ["runtime_meta", "signals", "cells", "journal"]) {
    if (!joined.includes(`create table ${table}`) && !joined.includes(`create table if not exists ${table}`))
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `schema v${fromVersion} database is missing table ${table}`,
        culprit: "engine",
      });
  }
};
