import {
  DEFAULT_SYSTEM_LIMITS,
  type InstanceConfig,
  type JournalArchiveMode,
  type RegistryJson,
  type RuntimeEnv,
  type SimMode,
  type TopologyMode,
  createCapcliError,
} from "@capcli/protocol";
import { isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";

const ENVS: readonly RuntimeEnv[] = ["dev", "sim", "prod"];
const TOPOLOGIES: readonly TopologyMode[] = ["standalone", "sharded"];
const ARCHIVE_MODES: readonly JournalArchiveMode[] = ["disabled", "archive"];
const SIM_MODES: readonly SimMode[] = ["mock", "sandbox", "dry-run", "prod-only"];
const SAFE_CELL_RE = /^[a-zA-Z0-9._-]+$/;
const SAFE_FIELD_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;

const CORE_SCHEMA_DDL: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS runtime_meta (id INTEGER PRIMARY KEY CHECK (id = 1), instance_id TEXT NOT NULL, write_seq INTEGER NOT NULL DEFAULT 0, active_bundle_sha TEXT, instance_config_json TEXT NOT NULL, mirror_epoch INTEGER NOT NULL DEFAULT 0, mirror_gen INTEGER NOT NULL DEFAULT 0, heartbeat_ts INTEGER NOT NULL DEFAULT 0, cutover_locked INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS applied_bundles (bundle_sha256 TEXT PRIMARY KEY, registry_json TEXT NOT NULL, contracts_dts TEXT NOT NULL, artifacts_zst BLOB NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS cells (cell_type TEXT NOT NULL, scope_key TEXT NOT NULL, partition_key TEXT NOT NULL, schema_ver INTEGER NOT NULL, state_epoch INTEGER NOT NULL DEFAULT 1, taint TEXT NOT NULL CHECK (taint IN ('clean','untrusted')), json_state TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active','paused','quarantined','retired','deleted')), paused_until INTEGER, retired_at INTEGER, deleted_at INTEGER, last_ts INTEGER NOT NULL, PRIMARY KEY (cell_type, scope_key, partition_key))",
  "CREATE INDEX IF NOT EXISTS idx_cells_status ON cells(status, cell_type, scope_key) WHERE deleted_at IS NULL",
  "CREATE TABLE IF NOT EXISTS signals (id TEXT PRIMARY KEY, target TEXT NOT NULL, payload_ref TEXT NOT NULL, permit_id TEXT NOT NULL, root_id TEXT NOT NULL, scope_key TEXT NOT NULL, corr_id TEXT NOT NULL, causation_id TEXT, reply_to TEXT, cancel_key TEXT, deliver_at INTEGER NOT NULL, idempotency_key TEXT NOT NULL, priority TEXT NOT NULL CHECK (priority IN ('CONTROL','OPS','WORK')), schema_ver INTEGER NOT NULL, precondition_json TEXT, taint TEXT NOT NULL CHECK (taint IN ('clean','untrusted')), attempts INTEGER NOT NULL DEFAULT 0, leased_until INTEGER, status TEXT NOT NULL CHECK (status IN ('queued','leased','committed','cancelled','cancelled_revoked','expired','dlq','ambiguous')), audit_meta_json TEXT)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_signals_dedup ON signals(scope_key, target, idempotency_key)",
  "CREATE INDEX IF NOT EXISTS idx_signals_claim ON signals(status, deliver_at, priority, id)",
  "CREATE INDEX IF NOT EXISTS idx_signals_corr ON signals(corr_id)",
  "CREATE INDEX IF NOT EXISTS idx_signals_cancel ON signals(scope_key, cancel_key) WHERE cancel_key IS NOT NULL",
  "CREATE TABLE IF NOT EXISTS dedup_keys (cell_type TEXT NOT NULL, scope_key TEXT NOT NULL, partition_key TEXT NOT NULL, idempotency_key TEXT NOT NULL, signal_id TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (cell_type, scope_key, partition_key, idempotency_key))",
  "CREATE INDEX IF NOT EXISTS idx_dedup_expires ON dedup_keys(expires_at)",
  "CREATE TABLE IF NOT EXISTS io_outbox (id TEXT PRIMARY KEY, signal_id TEXT NOT NULL, permit_id TEXT NOT NULL DEFAULT '', resource_id TEXT NOT NULL, op TEXT NOT NULL, scope_key TEXT NOT NULL, req_json TEXT NOT NULL, reply_to TEXT NOT NULL, idempotency_key TEXT NOT NULL, deliver_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL CHECK (status IN ('pending','in_flight','done','ambiguous','failed')), leased_until INTEGER, http_status INTEGER, error_code TEXT, created_at INTEGER NOT NULL DEFAULT 0)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_dedup ON io_outbox(signal_id, resource_id, op, idempotency_key)",
  "CREATE INDEX IF NOT EXISTS idx_outbox_claim ON io_outbox(status, deliver_at, id)",
  "CREATE INDEX IF NOT EXISTS idx_outbox_quota ON io_outbox(resource_id, created_at)",
  "CREATE TABLE IF NOT EXISTS blobs (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL, mime TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS blob_refs (sha256 TEXT NOT NULL, scope_key TEXT NOT NULL, ref_kind TEXT NOT NULL, ref_id TEXT NOT NULL, PRIMARY KEY (sha256, scope_key, ref_kind, ref_id))",
  "CREATE INDEX IF NOT EXISTS idx_blob_refs_ref ON blob_refs(scope_key, ref_kind, ref_id)",
  "CREATE TABLE IF NOT EXISTS permits (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, principal TEXT NOT NULL CHECK (principal IN ('human','agent','service')), taint TEXT NOT NULL CHECK (taint IN ('clean','untrusted')), scope_key TEXT NOT NULL, rights_json TEXT NOT NULL, webhook_resource TEXT, turn_budget INTEGER NOT NULL, paused_until INTEGER, expires_at INTEGER, revoked_at INTEGER)",
  "CREATE INDEX IF NOT EXISTS idx_permits_webhook ON permits(webhook_resource) WHERE webhook_resource IS NOT NULL AND revoked_at IS NULL",
  "CREATE TABLE IF NOT EXISTS journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL UNIQUE, signal_id TEXT NOT NULL, corr_id TEXT NOT NULL, target TEXT NOT NULL, cell_type TEXT NOT NULL, partition_key TEXT NOT NULL, scope_key TEXT NOT NULL, permit_id TEXT NOT NULL, audit_meta_json TEXT, input_json TEXT NOT NULL, pre_state_json TEXT, prefetched_json TEXT, ctx_ts INTEGER NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER NOT NULL, attempts INTEGER NOT NULL, budget_spent INTEGER NOT NULL, error_code TEXT, state_diff_json TEXT, effects_json TEXT NOT NULL, logs_json TEXT NOT NULL, ingest_ts INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS pending_applies (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, bundle_sha256 TEXT NOT NULL, base_bundle_sha TEXT, env TEXT NOT NULL, change_class TEXT NOT NULL, proposed_by TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired')))",
  "CREATE INDEX IF NOT EXISTS idx_pending_root_status ON pending_applies(root_id, status)",
  "CREATE TABLE IF NOT EXISTS denial_events (id INTEGER PRIMARY KEY AUTOINCREMENT, permit_id TEXT NOT NULL, target TEXT NOT NULL, error_code TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_denials_permit_ts ON denial_events(permit_id, created_at)",
];

export function assertSafeDbPathCore(dbPath: string): string {
  if (dbPath.length === 0 || dbPath.trim() !== dbPath || dbPath.includes("\0") || dbPath === ":memory:" || dbPath.startsWith("file:")) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe db path ${dbPath}`, "caller");
  }
  if (dbPath.split(/[\\/]/).includes("..")) throw createCapcliError("E_CONTRACT_VIOLATION", `db path traversal ${dbPath}`, "caller");
  return dbPath;
}

export const buildCoreSchemaDdlCore = (): readonly string[] => CORE_SCHEMA_DDL;

export function buildJournalIndexDdlCore(): readonly string[] {
  return [
    "CREATE INDEX IF NOT EXISTS idx_journal_cell_ingest ON journal(cell_type, ingest_ts)",
    "CREATE INDEX IF NOT EXISTS idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)",
    "CREATE INDEX IF NOT EXISTS idx_journal_corr ON journal(corr_id, seq)",
    "CREATE INDEX IF NOT EXISTS idx_journal_session ON journal(json_extract(audit_meta_json, '$.session_id'), seq)",
    "CREATE INDEX IF NOT EXISTS idx_journal_scope_ingest ON journal(scope_key, ingest_ts DESC, seq DESC)",
  ];
}

export function assertBootPragmaCore(journalMode: string, synchronous: number, userVersion: number, expectedVersion: number): void {
  if (journalMode.toLowerCase() !== "wal") throw createCapcliError("E_SCHEMA_DRIFT", `expected WAL, got ${journalMode}`, "engine");
  if (synchronous < 2) throw createCapcliError("E_SCHEMA_DRIFT", `expected synchronous>=FULL, got ${synchronous}`, "engine");
  if (userVersion !== expectedVersion) {
    throw createCapcliError(
      "E_SCHEMA_DRIFT",
      `schema user_version ${userVersion} != ${expectedVersion}`,
      "engine",
      userVersion,
      expectedVersion,
    );
  }
}

export function parseRuntimeInstanceConfigCore(instanceConfigJson: string): InstanceConfig {
  const obj = parseJcs(instanceConfigJson);
  if (!isJcsObject(obj)) throw createCapcliError("E_SCHEMA_DRIFT", "instance config must be object", "engine");
  const env = ENVS.find((x) => x === obj["env"]);
  const topology = TOPOLOGIES.find((x) => x === obj["topology_mode"]);
  const archive = ARCHIVE_MODES.find((x) => x === obj["journal_archive_mode"]);
  const simObj = obj["sim"];
  const simMode = isJcsObject(simObj) ? SIM_MODES.find((x) => x === simObj["mode"]) : undefined;
  const vault = obj["vault"];
  const endpoints = obj["endpoints"];
  const maxWorkers = obj["max_workers"];
  if (
    env === undefined ||
    topology === undefined ||
    archive === undefined ||
    simMode === undefined ||
    typeof obj["mirror_sync"] !== "boolean" ||
    !isJcsObject(vault) ||
    typeof vault["backend"] !== "string" ||
    !isJcsObject(endpoints) ||
    typeof maxWorkers !== "number" ||
    !Number.isInteger(maxWorkers) ||
    maxWorkers < 1 ||
    maxWorkers > 64
  )
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt instance_config_json", "engine");
  for (const [k, v] of Object.entries(endpoints)) {
    if (
      !isJcsObject(v) ||
      typeof v["baseUrl"] !== "string" ||
      !Array.isArray(v["egressHosts"]) ||
      !v["egressHosts"].every((h) => typeof h === "string")
    ) {
      throw createCapcliError("E_SCHEMA_DRIFT", `corrupt endpoint binding ${k}`, "engine");
    }
  }
  return {
    env,
    mirror_sync: obj["mirror_sync"],
    topology_mode: topology,
    journal_archive_mode: archive,
    sim: { mode: simMode },
    endpoints: endpoints as unknown as InstanceConfig["endpoints"],
    vault: { backend: vault["backend"] },
    max_workers: maxWorkers,
  };
}

export function assertEnvMatchCore(actualEnv: RuntimeEnv, requestedEnv?: RuntimeEnv): RuntimeEnv {
  if (requestedEnv !== undefined && requestedEnv !== actualEnv) {
    throw createCapcliError("E_ENV_MISMATCH", `requested env ${requestedEnv} mismatches pinned instance env ${actualEnv}`, "caller");
  }
  return actualEnv;
}

export function assertTxnBudgetCore(elapsedMs: number, ceilingMs: number): void {
  if (!Number.isFinite(elapsedMs) || elapsedMs > ceilingMs) {
    throw createCapcliError("E_TXN_TIMEOUT", `txn ${elapsedMs}ms exceeded ${ceilingMs}ms`, "engine", elapsedMs, ceilingMs);
  }
}

export function assertDiskMarginCore(freePct: number, minFreePct: number): void {
  if (!Number.isFinite(freePct) || freePct < minFreePct) {
    throw createCapcliError("E_DISK_MARGIN", `free disk ${freePct}% below ${minFreePct}%`, "engine", freePct, minFreePct);
  }
}

export function buildCellIndexDdlCore(cellId: string, indexes: readonly (string | readonly string[])[]): readonly string[] {
  if (!SAFE_CELL_RE.test(cellId) || cellId === "." || cellId === "..")
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell id ${cellId}`);
  if (indexes.length > DEFAULT_SYSTEM_LIMITS.max_indexes) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `cell ${cellId} exceeds ${DEFAULT_SYSTEM_LIMITS.max_indexes} indexes`,
      "cell",
      indexes.length,
      DEFAULT_SYSTEM_LIMITS.max_indexes,
    );
  }
  const prefix = `${cellId.replace(/[^a-zA-Z0-9_]/g, "_")}_${sha256Hex(cellId).slice(0, 6)}`;
  return indexes.map((spec, idx) => {
    const fields = Array.isArray(spec) ? spec : [spec];
    if (fields.length === 0 || !fields.every((f) => typeof f === "string" && SAFE_FIELD_RE.test(f))) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid index field on ${cellId}`);
    }
    const cols = fields.map((f) => `json_extract(json_state, '$.${f}')`).join(", ");
    return `CREATE INDEX IF NOT EXISTS idx_cell_${prefix}_${idx} ON cells(scope_key, ${cols}) WHERE cell_type = '${cellId}' AND deleted_at IS NULL`;
  });
}

export function parseRegistryJsonCore(rawJson: string): RegistryJson {
  const obj = parseJcs(rawJson);
  if (
    !isJcsObject(obj) ||
    typeof obj["bundle_sha256"] !== "string" ||
    !isJcsObject(obj["cells"]) ||
    !isJcsObject(obj["views"]) ||
    !isJcsObject(obj["resources"])
  ) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt registry_json", "engine");
  }
  return obj as unknown as RegistryJson;
}

export function deriveStateDirFromDbPathCore(dbPath: string): string {
  const norm = dbPath.replace(/\\/g, "/");
  const priv = norm.lastIndexOf("/private/");
  if (priv > 0) return norm.slice(0, priv);
  const slash = norm.lastIndexOf("/");
  return slash > 0 ? norm.slice(0, slash) : ".";
}

export function buildJournalArchiveFilenameCore(fromSeq: number, toSeq: number): string {
  if (!Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(toSeq) || fromSeq < 0 || toSeq < fromSeq) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid archive seq range ${fromSeq}..${toSeq}`, "engine");
  }
  return `journal-${String(fromSeq).padStart(16, "0")}-${String(toSeq).padStart(16, "0")}.json.zst`;
}
