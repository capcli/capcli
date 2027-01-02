import {
  CELL_STATUSES,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  ENTITY_ID_RE,
  FIELD_PATH_RE,
  type HashFn,
  IO_OUTBOX_STATUSES,
  JOURNAL_OUTCOMES,
  PRINCIPALS,
  type RuntimeEnv,
  SIGNAL_PRIORITIES,
  SIGNAL_STATUSES,
  TAINT_VALUES,
  type TopologyMode,
  UnimplementedError,
  decodeStruct,
  failCore,
  isArrayOf,
} from "@capcli/protocol";
import type { SqlScalar } from "@capcli/runtime";
import type {
  CellRow,
  CellSqlRow,
  IoOutboxRow,
  IoOutboxSqlRow,
  JournalRow,
  JournalSqlRow,
  PermitRow,
  PermitSqlRow,
  SchemaStateCore,
  SignalRow,
  SignalSqlRow,
} from "./store-rows.types.js";

const SIGNALS_PARTITION_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_signals_partition ON signals(status, target_cell, partition_key) WHERE partition_key IS NOT NULL";
const CORE_SCHEMA_DDL: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS runtime_meta (id INTEGER PRIMARY KEY CHECK (id = 1), instance_id TEXT NOT NULL, write_seq INTEGER NOT NULL DEFAULT 0, active_bundle_sha TEXT, verified_bundle_sha TEXT, instance_config_json TEXT NOT NULL, mirror_epoch INTEGER NOT NULL DEFAULT 0, mirror_gen INTEGER NOT NULL DEFAULT 0, heartbeat_ts INTEGER NOT NULL DEFAULT 0, cutover_locked INTEGER NOT NULL DEFAULT 0, commit_seq INTEGER NOT NULL DEFAULT 0, mirror_fenced INTEGER NOT NULL DEFAULT 0 CHECK (mirror_fenced IN (0, 1)))",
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
    failCore(DiagCode.E_CONTRACT_VIOLATION, `unsafe db path ${dbPath}`, "caller");
  }
  if (dbPath.split(/[\\/]/).includes("..")) failCore(DiagCode.E_CONTRACT_VIOLATION, `db path traversal ${dbPath}`, "caller");
  return dbPath;
}

export function buildCellIndexDdlCore(
  cellId: string,
  indexes: readonly (string | readonly string[])[],
  sha256: HashFn,
  maxIndexes: number = DEFAULT_SYSTEM_LIMITS.max_indexes,
): readonly string[] {
  if (!ENTITY_ID_RE.test(cellId)) failCore(DiagCode.E_CONTRACT_VIOLATION, `invalid cell id ${cellId}`, "caller");
  if (indexes.length > maxIndexes) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, `cell ${cellId} exceeds ${maxIndexes} indexes`, "cell", {
      measured: indexes.length,
      ceiling: maxIndexes,
    });
  }
  const prefix = `${cellId.replace(/[^a-zA-Z0-9_]/g, "_")}_${sha256(cellId).slice(0, 6)}`;
  return indexes.map((spec, idx) => {
    const fields = isArrayOf(spec) ? spec : [spec];
    if (fields.length === 0 || !fields.every((f) => typeof f === "string" && FIELD_PATH_RE.test(f))) {
      failCore(DiagCode.E_CONTRACT_VIOLATION, `invalid index field on ${cellId}`, "caller");
    }
    const cols = fields.map((f) => `json_extract(json_state, '$.${f}')`).join(", ");
    return `CREATE INDEX IF NOT EXISTS idx_cell_${prefix}_${idx} ON cells(scope_key, ${cols}) WHERE cell_type = '${cellId}' AND deleted_at IS NULL`;
  });
}

export const ENGINE_SCHEMA_VERSION = 4;

export function schemaBootKindCore(state: SchemaStateCore): "fresh" | "current" {
  const { user_version, table_count } = state;
  if (!Number.isInteger(user_version) || user_version < 0 || table_count < 0)
    failCore(DiagCode.E_SCHEMA_DRIFT, `invalid schema state v${user_version} tables=${table_count}`, "engine");
  if (table_count === 0 && user_version === 0) return "fresh";
  if (user_version === 0) failCore(DiagCode.E_SCHEMA_DRIFT, "foreign database: user_version 0 with existing tables", "engine");
  if (table_count === 0) failCore(DiagCode.E_SCHEMA_DRIFT, `schema v${user_version} with no tables`, "engine");
  if (user_version !== ENGINE_SCHEMA_VERSION)
    failCore(
      DiagCode.E_SCHEMA_DRIFT,
      `schema v${user_version} unsupported; supported schema is v${ENGINE_SCHEMA_VERSION}; restore a v${ENGINE_SCHEMA_VERSION} database or reinitialize`,
      "engine",
    );
  return "current";
}

const splitSqlLiterals = (sql: string): readonly { readonly text: string; readonly literal: boolean }[] => {
  const parts: { readonly text: string; readonly literal: boolean }[] = [];
  let i = 0;
  while (i < sql.length) {
    const quote = sql.indexOf("'", i);
    if (quote === -1) {
      parts.push({ text: sql.slice(i), literal: false });
      break;
    }
    if (quote > i) parts.push({ text: sql.slice(i, quote), literal: false });
    let j = quote + 1;
    for (;;) {
      const end = sql.indexOf("'", j);
      if (end === -1) {
        j = sql.length;
        break;
      }
      if (sql[end + 1] === "'") {
        j = end + 2;
        continue;
      }
      j = end + 1;
      break;
    }
    parts.push({ text: sql.slice(quote, j), literal: true });
    i = j;
  }
  return parts;
};

const normalizeSqlSegment = (segment: string): string =>
  segment
    .replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, "$1")
    .replace(/\[([A-Za-z_][A-Za-z0-9_]*)\]/g, "$1")
    .replace(/`([A-Za-z_][A-Za-z0-9_]*)`/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/\bif not exists\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([(),;=])\s*/g, "$1")
    .toLowerCase();

const sortTableColumnDefs = (normalized: string): string => {
  if (!normalized.startsWith("create table ")) return normalized;
  const open = normalized.indexOf("(");
  if (open === -1 || !normalized.endsWith(")")) return normalized;
  const body = normalized.slice(open + 1, -1);
  const defs: string[] = [];
  let depth = 0;
  let start = 0;
  let inLiteral = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i] ?? "";
    if (inLiteral) {
      if (ch === "'") {
        if (body[i + 1] === "'") i += 1;
        else inLiteral = false;
      }
      continue;
    }
    if (ch === "'") inLiteral = true;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      defs.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  defs.push(body.slice(start).trim());
  return `${normalized.slice(0, open)}(${[...defs].sort().join(",")})`;
};

const normalizeSchemaSqlCore = (sql: string): string =>
  sortTableColumnDefs(
    splitSqlLiterals(sql)
      .map((part) => (part.literal ? part.text : normalizeSqlSegment(part.text)))
      .join("")
      .trim()
      .replace(/;$/, "")
      .trim(),
  );

const schemaFingerprintCore = (schema_sql: readonly string[], sha256: HashFn): string =>
  sha256([...schema_sql].map(normalizeSchemaSqlCore).sort().join("\n"));

const expectedSchemaFingerprintCore = (sha256: HashFn): string =>
  schemaFingerprintCore([...CORE_SCHEMA_DDL, ...buildJournalIndexDdlCore()], sha256);

export function assertSchemaFingerprintCore(schema_sql: readonly string[], sha256: HashFn): void {
  const actual = schemaFingerprintCore(schema_sql, sha256);
  const expected = expectedSchemaFingerprintCore(sha256);
  if (actual !== expected) failCore(DiagCode.E_SCHEMA_DRIFT, `schema fingerprint ${actual} != expected ${expected}`, "engine");
}

export function assertBootPragmaCore(journal_mode: string, synchronous: number, user_version: number, expectedVersion: number): void {
  if (journal_mode.toLowerCase() !== "wal") failCore(DiagCode.E_SCHEMA_DRIFT, `expected WAL, got ${journal_mode}`, "engine");
  if (synchronous < 2) failCore(DiagCode.E_SCHEMA_DRIFT, `expected synchronous>=FULL, got ${synchronous}`, "engine");
  if (user_version !== expectedVersion) {
    failCore(DiagCode.E_SCHEMA_DRIFT, `schema user_version ${user_version} != ${expectedVersion}`, "engine", {
      measured: user_version,
      ceiling: expectedVersion,
    });
  }
}

export function assertEnvMatchCore(actualEnv: RuntimeEnv, requested_env?: RuntimeEnv): RuntimeEnv {
  if (requested_env !== undefined && requested_env !== actualEnv) {
    failCore(DiagCode.E_ENV_MISMATCH, `requested env ${requested_env} mismatches pinned instance env ${actualEnv}`, "caller");
  }
  return actualEnv;
}

export function assertDiskMarginCore(freePct: number, minFreePct: number): void {
  if (!Number.isFinite(freePct) || freePct < minFreePct) {
    failCore(DiagCode.E_DISK_MARGIN, `free disk ${freePct}% below ${minFreePct}%`, "engine", { measured: freePct, ceiling: minFreePct });
  }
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
    failCore(DiagCode.E_CONTRACT_VIOLATION, `invalid archive seq range ${fromSeq}..${toSeq}`, "engine");
  }
  return `journal-${String(fromSeq).padStart(16, "0")}-${String(toSeq).padStart(16, "0")}.json.zst`;
}

export function assertTopologySupportedCore(topologyMode: TopologyMode): void {
  if (topologyMode === "sharded") throw new UnimplementedError("topology_mode sharded");
}

export function isLiveDbPathCore(dbPath: string): boolean {
  const norm = dbPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = norm.slice(norm.lastIndexOf("/") + 1).toLowerCase();
  return base === "capcli.db";
}

export function liveDbLockPathCore(dbPath: string): string {
  return `${deriveStateDirFromDbPathCore(dbPath)}/private/capcli.lock`;
}

export function assertMirrorNotFencedCore(fenced: boolean): void {
  if (fenced)
    failCore(DiagCode.E_MIRROR_FENCED, "mirror fenced: this holder lost the mirror epoch; restart to re-claim before writing", "engine");
}

export function assertMirrorWriteGateCore(fenced: boolean, mirrorSync: boolean, leaseArmed: boolean): void {
  assertMirrorNotFencedCore(fenced);
  if (mirrorSync && !leaseArmed)
    failCore(
      DiagCode.E_MIRROR_FENCED,
      "mirror_sync is on and no verified mirror lease is bound to this store; refusing to write unfenced",
      "engine",
    );
}

const rowOpts = (label: string) => ({ label, code: DiagCode.E_SCHEMA_DRIFT, culprit: "engine" as const });

export function decodePermitRow(row: PermitSqlRow): PermitRow {
  return decodeStruct(
    row,
    {
      id: { kind: "string" },
      root_id: { kind: "string" },
      token_hash: { kind: "string" },
      principal: { kind: "enum", values: PRINCIPALS },
      taint: { kind: "enum", values: TAINT_VALUES },
      scope_key: { kind: "string" },
      rights_json: { kind: "string" },
      webhook_resource: { kind: "string", nullable: true },
      turn_budget: { kind: "int" },
      paused_until: { kind: "int", nullable: true },
      expires_at: { kind: "int", nullable: true },
      revoked_at: { kind: "int", nullable: true },
    },
    rowOpts("corrupt permit row"),
  );
}

export function decodeCellRow(row: CellSqlRow): CellRow {
  return decodeStruct(
    row,
    {
      cell_type: { kind: "string" },
      scope_key: { kind: "string" },
      partition_key: { kind: "string" },
      schema_ver: { kind: "int" },
      state_epoch: { kind: "int" },
      taint: { kind: "enum", values: TAINT_VALUES },
      json_state: { kind: "string" },
      status: { kind: "enum", values: CELL_STATUSES },
      paused_until: { kind: "int", nullable: true },
      retired_at: { kind: "int", nullable: true },
      deleted_at: { kind: "int", nullable: true },
      last_ts: { kind: "int" },
    },
    rowOpts("corrupt cell row"),
  );
}

export function decodeSignalRow(row: SignalSqlRow): SignalRow {
  const decoded = decodeStruct(
    row,
    {
      id: { kind: "string" },
      target: { kind: "string" },
      target_cell: { kind: "string", nullable: true },
      partition_key: { kind: "string", nullable: true, optional: true },
      payload_ref: { kind: "string" },
      permit_id: { kind: "string" },
      root_id: { kind: "string" },
      scope_key: { kind: "string" },
      corr_id: { kind: "string" },
      causation_id: { kind: "string", nullable: true },
      cancel_key: { kind: "string", nullable: true },
      deliver_at: { kind: "int" },
      idempotency_key: { kind: "string" },
      priority: { kind: "enum", values: SIGNAL_PRIORITIES },
      schema_ver: { kind: "int" },
      precondition_json: { kind: "string", nullable: true },
      taint: { kind: "enum", values: TAINT_VALUES },
      attempts: { kind: "int" },
      leased_until: { kind: "int", nullable: true },
      status: { kind: "enum", values: SIGNAL_STATUSES },
      audit_meta_json: { kind: "string", nullable: true },
    },
    rowOpts("corrupt signal row"),
  );
  return { ...decoded, partition_key: decoded.partition_key ?? null };
}

export function decodeJournalRow(row: JournalSqlRow): JournalRow {
  return decodeStruct(
    row,
    {
      seq: { kind: "int" },
      turn_id: { kind: "string" },
      signal_id: { kind: "string" },
      corr_id: { kind: "string" },
      target: { kind: "string" },
      cell_type: { kind: "string" },
      partition_key: { kind: "string" },
      scope_key: { kind: "string" },
      permit_id: { kind: "string" },
      audit_meta_json: { kind: "string", nullable: true },
      input_json: { kind: "string" },
      pre_state_json: { kind: "string", nullable: true },
      prefetched_json: { kind: "string", nullable: true },
      ctx_ts: { kind: "int" },
      outcome: { kind: "enum", values: JOURNAL_OUTCOMES },
      duration_ms: { kind: "int" },
      attempts: { kind: "int" },
      budget_spent: { kind: "int" },
      error_code: { kind: "string", nullable: true },
      state_diff_json: { kind: "string", nullable: true },
      effects_json: { kind: "string" },
      logs_json: { kind: "string" },
      ingest_ts: { kind: "int" },
      commit_seq: { kind: "int", nullable: true },
      state_epoch: { kind: "int" },
      schema_ver: { kind: "int" },
      taint: { kind: "enum", values: TAINT_VALUES },
      deleted_at: { kind: "int", nullable: true },
      post_state_zst: {
        kind: "custom",
        nullable: true,
        decode: (value, label, fail) => (value instanceof Uint8Array ? value : fail(`${label} must be blob`)),
      },
    },
    rowOpts("corrupt journal row"),
  );
}

export function decodeIoOutboxRow(row: IoOutboxSqlRow): IoOutboxRow {
  return decodeStruct(
    row,
    {
      id: { kind: "string" },
      signal_id: { kind: "string" },
      permit_id: { kind: "string" },
      resource_id: { kind: "string" },
      op: { kind: "string" },
      scope_key: { kind: "string" },
      req_json: { kind: "string" },
      reply_to: { kind: "string" },
      idempotency_key: { kind: "string" },
      deliver_at: { kind: "int" },
      attempts: { kind: "int" },
      leased_until: { kind: "int", nullable: true },
      http_status: { kind: "int", nullable: true },
      error_code: { kind: "string", nullable: true },
      created_at: { kind: "int" },
      status: { kind: "enum", values: IO_OUTBOX_STATUSES },
    },
    rowOpts("corrupt io_outbox row"),
  );
}

interface SqlClauseSet {
  readonly clauses: readonly string[];
  readonly params: readonly SqlScalar[];
}

export const withScopeClauseCore = (clauses: readonly string[], params: readonly SqlScalar[], scope_key: string): SqlClauseSet =>
  scope_key === "*" ? { clauses, params } : { clauses: [...clauses, "scope_key = ?"], params: [...params, scope_key] };

export const whereSqlOf = (clauses: readonly string[]): string => (clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "");

export const inFilterClauseCore = (column: string, values: readonly string[] | undefined, includeEmpty = false): SqlClauseSet => {
  if (values === undefined || values.length === 0) return { clauses: [], params: [] };
  const placeholders = values.map(() => "?").join(", ");
  const clause = includeEmpty ? `(${column} IN (${placeholders}) OR ${column} = '')` : `${column} IN (${placeholders})`;
  return { clauses: [clause], params: [...values] };
};

export const mergeClauseSetsCore = (...sets: readonly SqlClauseSet[]): SqlClauseSet => ({
  clauses: sets.flatMap((set) => set.clauses),
  params: sets.flatMap((set) => set.params),
});
