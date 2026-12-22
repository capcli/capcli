import type {
  CellMode,
  JcsObject,
  RuntimeEnv,
  SchemaNode,
  Taint,
  TransitionPair,
  VaultRef,
  ViewDefinition,
  ViewFenceSpec,
} from "@capcli/protocol";
import type { CellRow, IoOutboxInsert, IoOutboxRow, JournalInsert, PermitRow, SignalInsert } from "./store.types.js";

export interface BootPragmaSnapshot {
  readonly journalMode: string;
  readonly synchronous: number;
  readonly userVersion: number;
}

export interface ScopedBlobRecord {
  readonly blob: {
    readonly sha256: string;
    readonly bytes: Uint8Array;
    readonly mime: string;
    readonly created_at: number;
  };
  readonly scopes: readonly string[];
}

export interface IoOutboxQuotaRecord {
  readonly row: IoOutboxRow;
  readonly permitId: string;
  readonly minCount: number;
  readonly monthCount: number;
}

export interface ReadonlyViewRows {
  readonly items: readonly JcsObject[];
  readonly readEpoch: number;
  readonly staleSnapshot: boolean;
}

export interface ClaimedPrefetchRequest {
  readonly slot: string;
  readonly def: ViewDefinition;
  readonly params: JcsObject;
}

export interface RawAdmissionRows {
  readonly permit: PermitRow | null;
  readonly liveEpoch: number;
  readonly corrTurnCount: number;
  readonly queueFull: boolean;
  readonly registryJson: string | null;
}

export interface AdmissionContext {
  readonly instanceEnv: RuntimeEnv;
  readonly resolvedTarget: string;
  readonly cellType: string;
  readonly partitionKey: string;
  readonly liveEpoch: number;
  readonly fenceCols: readonly string[];
  readonly targetKey: string;
  readonly permitScopeKey: string;
  readonly permitRights: readonly string[];
  readonly requiredRight: string;
  readonly rootId: string;
  readonly corrTurnCount: number;
  readonly turnBudgetCeiling: number | null;
  readonly queueFull: boolean;
  readonly vaultRefs: readonly VaultRef[];
}

export interface RawTurnRows {
  readonly cell: CellRow | null;
  readonly permit: PermitRow | null;
  readonly rootPermit: PermitRow | null;
  readonly corrTurnCount: number;
  readonly registryJson: string | null;
}

export interface ClaimedTurnContext {
  readonly cellType: string;
  readonly cellMode: CellMode;
  readonly partitionKey: string;
  readonly requiredRights: readonly string[];
  readonly requireClean: boolean;
  readonly inboundRequireRight?: string | undefined;
  readonly cellTaint: Taint;
  readonly cellLastTs: number;
  readonly preStateJson: string | null;
  readonly stateSchema: SchemaNode | null;
  readonly inputSchema: SchemaNode | null;
  readonly outboundSchemas: Readonly<Record<string, SchemaNode>>;
  readonly ioRequestSchemas: Readonly<Record<string, SchemaNode>>;
  readonly signalTaint: Taint;
  readonly signalScopeKey: string;
  readonly permitScopeKey: string;
  readonly permitRights: readonly string[];
  readonly permitRevoked: boolean;
  readonly permitPausedUntil: number | null;
  readonly permitBudget: number;
  readonly permitExpiresAt: number | null;
  readonly rootRevoked: boolean;
  readonly rootBudget: number;
  readonly corrTurnCount: number;
  readonly turnBudgetCeiling: number | null;
  readonly maxAttempts: number;
  readonly wireBytesCeiling: number;
  readonly fence: ViewFenceSpec | null;
  readonly liveEpoch: number;
  readonly expectedEpoch?: number | undefined;
  readonly preStateStatus: string | null;
  readonly allowedTransitions: readonly TransitionPair[];
  readonly prefetchDefs: readonly ClaimedPrefetchRequest[];
  readonly topicSubscribers: Readonly<Record<string, readonly string[]>>;
  readonly partitionedByCell: Readonly<Record<string, string>>;
  readonly cellSchemaVers: Readonly<Record<string, number>>;
  readonly vaultRefs: readonly VaultRef[];
}

export interface TurnCellWritePlan {
  readonly cellType: string;
  readonly scopeKey: string;
  readonly partitionKey: string;
  readonly mode: "set" | "delete";
  readonly nextJsonState: string | null;
  readonly nextTaint: Taint;
  readonly nextEpoch: number;
  readonly schemaVer: number;
  readonly lastTs: number;
}

export interface TurnCommitPlan {
  readonly signalId: string;
  readonly terminalStatus: "committed" | "dlq";
  readonly cancelTargetPrefix: string;
  readonly cellWrite: TurnCellWritePlan | null;
  readonly cancelMatches: readonly { readonly matchKind: "cancel_key" | "corr_id"; readonly matchValue: string }[];
  readonly childSignals: readonly SignalInsert[];
  readonly ioOutboxItems: readonly IoOutboxInsert[];
  readonly journalRow: JournalInsert;
}

export interface TurnFaultPlan {
  readonly signalId: string;
  readonly nextSignalStatus: "queued" | "dlq" | "cancelled_revoked" | "expired";
  readonly nextDeliverAt: number;
  readonly quarantineCell: { readonly cellType: string; readonly scopeKey: string; readonly partitionKey: string } | null;
  readonly revokePermitId: string | null;
  readonly refundBudgetPermitIds: readonly string[];
  readonly pauseEngineDispatch: boolean;
  readonly journalRow: JournalInsert;
}

export interface PendingCellUpcastRow {
  readonly cellType: string;
  readonly scopeKey: string;
  readonly partitionKey: string;
  readonly stateEpoch: number;
  readonly schemaVer: number;
  readonly jsonState: string;
}

export interface PendingSignalUpcastRow {
  readonly signalId: string;
  readonly target: string;
  readonly schemaVer: number;
  readonly payloadRef: string;
}

export type WorkerSandboxModeAdapter = "required" | "cooperative";
