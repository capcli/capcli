import type { EngineStore } from "@capcli/engine";
import type { AuthenticatedPermit, CommandOptions, ParsedCommand, SourceArchive, VerbResult } from "@capcli/protocol";
import type { DiagnosticCode, SqlScalar, ViewEnvelope, ViewFenceSpec, ViewSpec } from "@capcli/protocol";
import type { CodecInstance, FrameResult, ViewOptions } from "@dyffr/codec";
import type {
  CompiledEntityPolicy,
  CryptoProvider,
  EntityRecord,
  JsonObject,
  ProtocolVersion,
  ScopeMetadata,
  TransportInvocationInput,
  TransportInvocationResult,
} from "@dyffr/contracts";
import type { SurfaceContext, SurfaceContextBase, SurfaceTextRenderer } from "./surface.types.js";

export type SqlRowRecord = { readonly [columnName: string]: SqlScalar };

export interface SyncRebuildOutcome {
  readonly quarantinePath: string;
  readonly reason: string;
}

export interface BaselineCandidateRow {
  readonly scope: string;
  readonly state_digest: string;
  readonly cas: string;
  readonly read_epoch: number;
  readonly bundle_sha: string;
}

export interface ScopeMetaCandidateRow {
  readonly scope: string;
  readonly meta_json: string;
}

export interface SyncDbHandle {
  readonly consumeRebuildOutcome: () => SyncRebuildOutcome | null;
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
  readonly state_digest: string;
  readonly cas: string;
  readonly entities: readonly EntityRecord[];
  readonly read_epoch: number;
  readonly bundle_sha: string;
}

export interface SyncScopeMeta {
  readonly viewId: string;
  readonly registryView: ViewSpec;
  readonly policy: CompiledEntityPolicy<EntityRecord>;
  readonly codec: CodecInstance<EntityRecord>;
  readonly scope: string;
}

export interface CapcliTransportDeps
  extends Pick<SurfaceContextBase, "workspaceDir" | "stateDir" | "endpoint" | "onWatchTick" | "supervisor" | "mirror"> {
  readonly store: EngineStore;
  readonly permitToken: string | undefined;
  readonly trustedUid?: number | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly isTty: boolean;
  readonly syncDb: SurfaceSyncDbConfig;
  readonly syncDbHandle: SyncDbHandle;
  readonly mode: "local" | "remote";
  readonly readonlyStore?: boolean | undefined;
  readonly renderText?: SurfaceTextRenderer | undefined;
}

export interface VerbRouteEnv {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly ctx: SurfaceContext;
  readonly parsed: ParsedCommand;
  readonly auth: AuthenticatedPermit;
  readonly effectiveTty: boolean;
  readonly remoteArchive?: SourceArchive | undefined;
}

export interface SyncSnapshotPayload extends Omit<ViewEnvelope, "result_sha256"> {
  readonly result_sha256?: string | undefined;
}

export interface SyncSession {
  readonly protocolVer: ProtocolVersion;
  readonly principal: string;
  readonly scopeKey: string;
  readonly crypto: CryptoProvider;
  readonly syncDb: SyncDbHandle;
  readonly active_bundle_sha: string;
}

export interface SyncReadCycleInput {
  readonly session: SyncSession;
  readonly viewId: string;
  readonly params: JsonObject;
  readonly currWriteSeq: number;
  readonly view: ViewOptions;
  readonly sinceToken?: string | undefined;
  readonly haveToken?: string | undefined;
  readonly loadSnapshot: () => Promise<SyncSnapshotPayload>;
}

export interface SyncReadCycleResult extends Omit<ViewEnvelope, "items" | "read_epoch" | "result_sha256"> {
  readonly frame: FrameResult;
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
  | { readonly kind: "ok"; readonly result: VerbResult; readonly opts: CommandOptions; readonly effectiveTty: boolean }
  | { readonly kind: "conflict"; readonly result: TransportInvocationResult };

export interface SyncCycleActor {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly principal: string;
  readonly scopeKey: string;
  readonly effectiveTty: boolean;
  readonly limit?: number | undefined;
}
