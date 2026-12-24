import type { Database } from "bun:sqlite";
import type { VerbResult } from "@capcli/protocol";
import type { DiagnosticCode, EngineStoreHandle, RegistryViewEntry, ViewFenceSpec, ViewPagination } from "@capcli/protocol";
import type { CodecInstance, FrameResult, ViewOptions } from "@dyffr/codec";
import type {
  CompiledEntityPolicy,
  CryptoProvider,
  EntityRecord,
  JsonObject,
  ProtocolVersion,
  ScopeMetadata,
  TransportInvocationResult,
} from "@dyffr/contracts";
import type { ParsedCommand, SurfaceTextRenderer } from "./surface.types.js";

export interface SyncRebuildOutcome {
  readonly quarantinePath: string;
  readonly reason: string;
}

export interface RawSyncDbHandle {
  readonly rebuiltFromCorruption: SyncRebuildOutcome | null;
  readonly findBaselineCandidates: (
    scope: string,
    stateDigest: string,
  ) => readonly {
    readonly scope: string;
    readonly stateDigest: string;
    readonly cas: string;
    readonly readEpoch: number;
    readonly bundleSha: string;
  }[];
  readonly readEntitiesJson: (scope: string, stateDigest: string) => string | null;
  readonly findScopeMetaCandidates: (scopeOrPrefix: string) => readonly { readonly scope: string; readonly metaJson: string }[];
  readonly putState: (
    scope: string,
    metaJson: string,
    record: CachedBaselineRecord,
    entitiesJson: string,
    maxBaselinesPerScope: number,
  ) => void;
  readonly close: () => void;
}

export interface SyncDbHandle {
  readonly rebuiltFromCorruption: SyncRebuildOutcome | null;
  readonly hmacKey: () => string;
  readonly getBaseline: (scope: string, stateDigest: string) => CachedBaselineRecord | null;
  readonly getScopeMeta: (scopeOrPrefix: string) => ScopeMetadata | null;
  readonly putState: (meta: ScopeMetadata, record: CachedBaselineRecord) => void;
  readonly close: () => void;
}

export interface SurfaceSyncDbConfig {
  readonly allowRebuild?: boolean | undefined;
  readonly dbPath: string;
  readonly hmacKeyPath: string;
  readonly protocolVer: ProtocolVersion;
  readonly maxBaselinesPerScope: number;
}

export interface CachedBaselineRecord {
  readonly scope: string;
  readonly stateDigest: string;
  readonly cas: string;
  readonly entities: readonly EntityRecord[];
  readonly readEpoch: number;
  readonly bundleSha: string;
}

export type BaselineRowMeta = Omit<CachedBaselineRecord, "entities">;

export interface SyncScopeMeta {
  readonly viewId: string;
  readonly registryView: RegistryViewEntry;
  readonly policy: CompiledEntityPolicy<EntityRecord>;
  readonly codec: CodecInstance<EntityRecord>;
  readonly scope: string;
}

export interface CapcliTransportDeps {
  readonly store: EngineStoreHandle;
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly endpoint?: string | undefined;
  readonly permitToken: string | undefined;
  readonly hostUid?: number | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly isTty: boolean;
  readonly syncDb: SurfaceSyncDbConfig;
  readonly syncDbHandle: SyncDbHandle;
  readonly remoteMode?: boolean | undefined;
  readonly renderText?: SurfaceTextRenderer | undefined;
  readonly onWatchTick?: ((result: VerbResult) => void) | undefined;
}

export interface SyncSnapshotPayload {
  readonly items: readonly JsonObject[];
  readonly readEpoch: number;
  readonly viewSha256: string;
  readonly resultSha256?: string | undefined;
  readonly pagination: ViewPagination;
}

export interface SyncReadCycleInput {
  readonly viewId: string;
  readonly params: JsonObject;
  readonly scopeKey: string;
  readonly principal: string;
  readonly crypto: CryptoProvider;
  readonly syncDb: SyncDbHandle;
  readonly protocolVer: ProtocolVersion;
  readonly currWriteSeq: number;
  readonly activeBundleSha: string;
  readonly view: ViewOptions;
  readonly sinceToken?: string | undefined;
  readonly haveToken?: string | undefined;
  readonly loadSnapshot: () => SyncSnapshotPayload;
}

export interface SyncReadCycleResult {
  readonly frame: FrameResult;
  readonly viewSha256: string;
  readonly pagination: ViewPagination;
}

export type EmitPreFlightResult =
  | { readonly ok: true; readonly scopeKey: string; readonly scopeMeta: ScopeMetadata; readonly viewFence?: ViewFenceSpec | undefined }
  | {
      readonly ok: false;
      readonly code: DiagnosticCode;
      readonly message: string;
      readonly divergenceText: string;
      readonly nextToken: string | null;
    };

export type CommandRunOutcome =
  | { readonly kind: "ok"; readonly result: VerbResult; readonly opts: ParsedCommand["options"]; readonly effectiveTty: boolean }
  | { readonly kind: "conflict"; readonly result: TransportInvocationResult };

export interface RawSyncCacheConnection {
  readonly connection: Database;
  readonly rebuiltFromCorruption: SyncRebuildOutcome | null;
  readonly close: () => void;
}
