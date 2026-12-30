import type {
  CellStatus,
  InspectTurnResult,
  InstanceConfig,
  IoOutboxRowLike,
  IoOutboxStatus,
  JournalOutcome,
  PermitSummary,
  RuntimeEnv,
  RuntimeMetaRow,
  ServerConfig,
  ServerHealth,
  ServerStatus,
  SignalRecord,
  SignalStatus,
  Taint,
} from "@capcli/protocol";
import type { BlobRefInput, RegistryJson, SqlScalar } from "@capcli/protocol";
import type { SqlitePair, SqliteSession } from "@capcli/runtime";

export type StoreSessionMode = "ro" | "rw" | "immediate";

export interface EngineCaches {
  readonly registry: Map<string, RegistryJson>;
  readonly cacheRegistry: (key: string, parsed: RegistryJson) => void;
  readonly readConfig: () => InstanceConfig | null;
  readonly writeConfig: (config: InstanceConfig) => void;
  readonly subscribeCommit: (listener: () => void) => () => void;
  readonly notifyCommit: () => void;
  readonly beginInFlightTurn: () => void;
  readonly endInFlightTurn: () => void;
  readonly readInFlightTurns: () => number;
  readonly mirrorFenced: () => boolean;
  readonly markMirrorFenced: () => void;
}

export interface EngineTxn {
  readonly withDb: <T>(mode: StoreSessionMode, fn: (db: SqliteSession) => T) => T;
  readonly inImmediate: <T>(fn: (db: SqliteSession) => T) => T;
  readonly countRows: (db: SqliteSession, sql: string, params?: readonly SqlScalar[]) => number;
  readonly bumpSeq: (db: SqliteSession, kind: "meta" | "state") => number;
  readonly activeRegistryJson: (db: SqliteSession) => string | null;
  readonly bumpedMutation: <T>(fn: (db: SqliteSession) => { readonly changes: number; readonly value: T }) => T;
  readonly bumpedCount: (fn: (db: SqliteSession) => number) => number;
}

export interface EngineStore {
  readonly dbPath: string;
  readonly caches: EngineCaches;
  readonly session: SqlitePair;
  readonly txn: EngineTxn;
  readonly close: () => void;
}

export type OpenEngineStoreOptions =
  | { readonly kind: "bootstrap"; readonly mustExist?: boolean | undefined }
  | {
      readonly kind: "existing" | "readonly";
      readonly requestedEnv?: RuntimeEnv | undefined;
      readonly workspaceDir?: string | undefined;
      readonly stateDir?: string | undefined;
      readonly allowDrift?: boolean | undefined;
    };

export interface CorrSignalRecord {
  readonly signalId: string;
  readonly target: string;
  readonly status: string;
  readonly attempts: number;
  readonly deliverAt: number;
  readonly leasedUntil: number | null;
}

export interface TransitionCountRecord {
  readonly message: string;
  readonly fromStatus: string | null;
  readonly toStatus: string;
  readonly count: number;
}

export interface CellCountRecord {
  readonly cellType: string;
  readonly rows: number;
  readonly statusCounts: Readonly<Record<string, number>>;
  readonly quarantined: number;
  readonly dlq: number;
}

export interface EngineMetricsSnapshot {
  readonly quarantinedCells: number;
  readonly dlqDepth: number;
  readonly ambiguousIo: number;
  readonly secretLeaks: number;
  readonly walBytes: number;
  readonly freeDiskPct: number;
}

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

export interface BlobRefRow extends BlobRefInput {
  readonly sha256: string;
}

export type PermitRow = Omit<PermitSummary, "rights"> & {
  readonly token_hash: string;
  readonly rights_json: string;
};

export interface JournalRow
  extends Pick<InspectTurnResult, "turn_id" | "signal_id" | "corr_id" | "target" | "cell_type" | "scope_key" | "permit_id"> {
  readonly seq: number;
  readonly partition_key: string;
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
  readonly commit_seq: number | null;
  readonly state_epoch: number;
  readonly schema_ver: number;
  readonly taint: Taint;
  readonly deleted_at: number | null;
  readonly post_state_zst: Uint8Array | null;
}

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

export interface ServerEntry {
  readonly config: ServerConfig;
  readonly status: ServerStatus;
  readonly health: ServerHealth | null;
  readonly registeredAtMs: number | null;
  readonly restartAttempts: number;
  readonly views: readonly string[];
  readonly lastExitCode: number | null;
  readonly lastCrashAt: number | null;
}

export interface SchemaStateCore {
  readonly userVersion: number;
  readonly tableCount: number;
  readonly schemaSql: readonly string[];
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
