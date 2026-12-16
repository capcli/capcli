import type {
  AppliedBundleInput,
  BlobRow,
  CellMode,
  JcsObject,
  RuntimeEnv,
  Taint,
  TransitionPair,
  VaultRef,
  ViewDefinition,
  ViewFenceSpec,
} from "@capcli/protocol";
import type { IoOutboxRow } from "./store.types";

export interface BootPragmaSnapshot {
  readonly journalMode: string;
  readonly synchronous: number;
  readonly userVersion: number;
}

export interface ScopedBlobRecord {
  readonly blob: BlobRow;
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

export interface HttpTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface ClaimedPrefetchRequest {
  readonly slot: string;
  readonly def: ViewDefinition;
  readonly params: JcsObject;
}

export interface AdmissionContext {
  readonly instanceEnv: RuntimeEnv;
  readonly liveEpoch: number;
  readonly fenceCols: readonly string[];
  readonly targetKey: string;
  readonly permitScopeKey: string;
  readonly permitRights: readonly string[];
  readonly corrTurnCount: number;
  readonly turnBudgetCeiling: number | null;
  readonly queueFull: boolean;
  readonly vaultRefs: readonly VaultRef[];
}

export interface ClaimedTurnContext {
  readonly cellMode: CellMode;
  readonly requiredRights: readonly string[];
  readonly requireClean: boolean;
  readonly inboundRequireRight?: string | undefined;
  readonly signalTaint: Taint;
  readonly signalScopeKey: string;
  readonly permitScopeKey: string;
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
  readonly actualSyncSha256: string;
  readonly liveEpoch: number;
  readonly expectedEpoch?: number | undefined;
  readonly preStateStatus: string | null;
  readonly allowedTransitions: readonly TransitionPair[];
  readonly prefetchDefs: readonly ClaimedPrefetchRequest[];
  readonly vaultRefs: readonly VaultRef[];
}

export interface S3GetObjectResult {
  readonly bytes: Uint8Array;
  readonly etag: string | null;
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

export interface CellStateUpgrade {
  readonly cellType: string;
  readonly scopeKey: string;
  readonly partitionKey: string;
  readonly expectedEpoch: number;
  readonly toSchemaVer: number;
  readonly nextJsonState: string;
}

export interface SignalPayloadUpgrade {
  readonly signalId: string;
  readonly toSchemaVer: number;
  readonly nextPayloadRef: string;
}

export interface CutoverCommitInput {
  readonly bundle: AppliedBundleInput;
  readonly expectedBaseSha: string | null;
  readonly cellUpgrades: readonly CellStateUpgrade[];
  readonly signalUpgrades: readonly SignalPayloadUpgrade[];
  readonly writeSeqDelta: number;
}
