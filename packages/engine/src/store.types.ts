import type {
  CellStatus,
  InstanceConfig,
  IoOutboxRowLike,
  IoOutboxStatus,
  IpcOutboxLease,
  JournalOutcome,
  PermitSummary,
  RuntimeEnv,
  RuntimeMetaRow,
  ServerConfig,
  ServerHealth,
  SignalRecord,
  SignalStatus,
  Taint,
} from "@capcli/protocol";
import type { SqlitePair, SqliteSession } from "@capcli/runtime";
import type { EngineRegistry } from "./registry.types.js";

/** Structural alias so pure cores can name the session without importing runtime values. */
export type StoreSession = SqliteSession;

export type StoreSessionMode = "ro" | "rw" | "immediate";

/**
 * Explicit per-store caches. Owned by the EngineStore value itself: no
 * module-global WeakMap, no lazy handle pretending to be open. The single
 * registry cache slot maps bundle sha (or raw registry json) to the one
 * parsed EngineRegistry; there is no second RegistryJson cache.
 */
export interface EngineCaches {
  readonly registry: Map<string, EngineRegistry>;
  /** Config slot: written at boot/sync, read lazily by execution context. */
  readonly readConfig: () => InstanceConfig | null;
  readonly writeConfig: (config: InstanceConfig) => void;
  /** Commit listeners: notified after immediate txns and turn end. */
  readonly subscribeCommit: (listener: () => void) => () => void;
  readonly notifyCommit: () => void;
  /** In-flight turn counter for drain waits (this process only). */
  readonly beginInFlightTurn: () => void;
  readonly endInFlightTurn: () => void;
  readonly readInFlightTurns: () => number;
}

/** Explicit open store: dbPath + caches + live sqlite pair + close. */
export interface EngineStore {
  readonly dbPath: string;
  readonly caches: EngineCaches;
  readonly session: SqlitePair;
  readonly close: () => void;
}

/**
 * Boot policy enforced atomically by openEngineStore.
 * - bootstrap: fresh/init/scenario/snapshot-validation opens where
 *   runtime_meta may not be seeded yet; schema boot only. If a config is
 *   already seeded, topology is still checked (sharded fails loudly).
 * - existing: a seeded store; config sync from instance.json, env match,
 *   runtime env config, workspace manifest, and topology are all enforced
 *   before the store is handed out, so callers cannot forget them.
 */
export type StoreBootPolicy =
  | { readonly kind: "bootstrap" }
  | {
      readonly kind: "existing";
      readonly requestedEnv?: RuntimeEnv | undefined;
      readonly workspaceDir?: string | undefined;
      readonly stateDir?: string | undefined;
    };

export interface OpenEngineStoreInput {
  readonly dbPath: string;
  readonly mustExist?: boolean | undefined;
  readonly policy: StoreBootPolicy;
}

/** Neutral corr-signal record; surface projects it to InspectCorrSignal. */
export interface CorrSignalRecord {
  readonly signalId: string;
  readonly target: string;
  readonly status: string;
  readonly attempts: number;
  readonly deliverAt: number;
  readonly leasedUntil: number | null;
}

/** Neutral transition count; surface projects it to ObservedTransition. */
export interface TransitionCountRecord {
  readonly message: string;
  readonly fromStatus: string | null;
  readonly toStatus: string;
  readonly count: number;
}

/** Numeric per-cell counts; surface projects it to LiveCellSummary. */
export interface CellCountRecord {
  readonly cellType: string;
  readonly rows: number;
  readonly statusCounts: Readonly<Record<string, number>>;
  readonly quarantined: number;
  readonly dlq: number;
}

/** Pure numeric engine metrics; surface renders Prometheus text. */
export interface EngineMetricsSnapshot {
  readonly quarantinedCells: number;
  readonly dlqDepth: number;
  readonly ambiguousIo: number;
  readonly secretLeaks: number;
  readonly walBytes: number;
  readonly freeDiskPct: number;
}

/** Scoped numeric counts; caller supplies the cell status value it cares about. */
export interface EngineScopedCounts {
  readonly quarantinedCells: number;
  readonly dlqDepth: number;
  readonly ambiguousIo: number;
  readonly statusCells: number;
}

export interface CellRow {
  readonly cell_type: string;
  readonly scope_key: string;
  readonly partition_key: string;
  readonly schema_ver: number;
  readonly state_epoch: number;
  readonly taint: Taint;
  readonly json_state: string;
  readonly status: CellStatus;
  readonly paused_until: number | null;
  readonly retired_at: number | null;
  readonly deleted_at: number | null;
  readonly last_ts: number;
}

export interface SignalRow extends Omit<SignalRecord, "precondition"> {
  readonly target_cell: string | null;
  readonly precondition_json: string | null;
  readonly attempts: number;
  readonly leased_until: number | null;
  readonly status: SignalStatus;
  readonly audit_meta_json: string | null;
}

export interface SignalInsert extends Omit<SignalRow, "attempts" | "leased_until"> {
  readonly attempts?: number | undefined;
  readonly leased_until?: number | null | undefined;
}

export interface IoOutboxRow extends IoOutboxRowLike {
  readonly permit_id: string;
  readonly deliver_at: number;
  readonly leased_until: number | null;
  readonly http_status: number | null;
  readonly error_code: string | null;
  readonly created_at: number;
  readonly status: IoOutboxStatus;
}

export interface IoOutboxInsert extends Omit<IoOutboxRow, "attempts" | "status" | "leased_until" | "http_status" | "error_code"> {
  readonly status: IoOutboxStatus;
}

export interface BlobRefRow {
  readonly sha256: string;
  readonly scope_key: string;
  readonly ref_kind: string;
  readonly ref_id: string;
}

export type PermitRow = Omit<PermitSummary, "rights"> & {
  readonly token_hash: string;
  readonly rights_json: string;
};

export interface JournalRow {
  readonly seq: number;
  readonly turn_id: string;
  readonly signal_id: string;
  readonly corr_id: string;
  readonly target: string;
  readonly cell_type: string;
  readonly partition_key: string;
  readonly scope_key: string;
  readonly permit_id: string;
  readonly audit_meta_json: string | null;
  readonly input_json: string;
  readonly pre_state_json: string | null;
  readonly prefetched_json: string | null;
  readonly ctx_ts: number;
  readonly outcome: JournalOutcome;
  readonly duration_ms: number;
  readonly attempts: number;
  readonly budget_spent: number;
  readonly error_code: string | null;
  readonly state_diff_json: string | null;
  readonly effects_json: string;
  readonly logs_json: string;
  readonly ingest_ts: number;
  /** Changefeed sequence; non-null only for cell mutate/delete and bundle_changed rows. */
  readonly commit_seq: number | null;
  readonly state_epoch: number;
  readonly schema_ver: number;
  readonly taint: Taint;
  readonly deleted_at: number | null;
  /** Zstd of the redacted post-mutation state JSON; null for delete/non-mutating rows. */
  readonly post_state_zst: Uint8Array | null;
}

/** Journal insert: changefeed columns default at insert (commit_seq assigned in the commit txn). */
export type JournalInsert = Omit<
  JournalRow,
  "seq" | "commit_seq" | "state_epoch" | "schema_ver" | "taint" | "deleted_at" | "post_state_zst"
> & {
  readonly commit_seq?: number | null | undefined;
  readonly state_epoch?: number | undefined;
  readonly schema_ver?: number | undefined;
  readonly taint?: Taint | undefined;
  readonly deleted_at?: number | null | undefined;
  readonly post_state_zst?: Uint8Array | null | undefined;
};

/** Outbox lease handed to io-server via outbox.claim (permit id never crosses). */
export type OutboxLease = IpcOutboxLease;

/** Registered peer server in the kernel bus table. */
export interface ServerEntry {
  readonly config: ServerConfig;
  readonly status: "up" | "down" | "degraded" | "rebuilding";
  readonly health: ServerHealth | null;
  readonly registeredAtMs: number | null;
  readonly restartAttempts: number;
  readonly views: readonly string[];
}

export interface SchemaStateCore {
  readonly userVersion: number;
  readonly tableCount: number;
  readonly schemaSql: readonly string[];
}

export interface MigrationStepCore {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly statements: readonly string[];
}

export type MigrationPlanKind = "fresh" | "current" | "migrate";

export interface MigrationPlanCore {
  readonly kind: MigrationPlanKind;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly steps: readonly MigrationStepCore[];
}

export type SqlRowOf<T> = {
  readonly [K in keyof T]-?: T[K] extends string ? string : T[K] extends number ? number : Exclude<T[K], undefined>;
};

export type PermitSqlRow = SqlRowOf<PermitRow>;
export type CellSqlRow = SqlRowOf<CellRow>;
export type SignalSqlRow = SqlRowOf<SignalRow>;
export type JournalSqlRow = SqlRowOf<JournalRow>;
export type IoOutboxSqlRow = SqlRowOf<IoOutboxRow>;
export type RuntimeMetaSqlRow = SqlRowOf<RuntimeMetaRow>;

export type CorrIdSqlRow = Pick<SignalSqlRow, "id" | "corr_id">;
export type BlobScopeSqlRow = Pick<BlobRefRow, "scope_key">;
export type SignalIdTargetSqlRow = Pick<SignalSqlRow, "id" | "target" | "schema_ver" | "payload_ref">;
export type StaleSignalSqlRow = Pick<SignalSqlRow, "id" | "target" | "schema_ver">;

export interface TransitionGroupSqlRow {
  readonly target: string;
  readonly from_status: string | null;
  readonly to_status: string | null;
  readonly cnt: number;
}
