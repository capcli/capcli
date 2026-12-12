import type { EngineStoreHandle } from "@capcli/engine";
import type { RegistryViewEntry } from "@capcli/protocol";
import type { CodecInstance } from "@dyffr/codec";
import type {
  CompiledEntityPolicy,
  EntityRecord,
  FieldsRegistry,
  FrameJsonEnvelope,
  FrameKind,
  FramePayload,
  JsonObject,
  ProtocolVersion,
  ViewSig,
} from "@dyffr/contracts";

export interface RawSyncDbHandle {
  readonly getRow: (scope: string, stateDigest: string) => { readonly record: CachedBaselineRecord; readonly entitiesJson: string } | null;
  readonly putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) => void;
  readonly close: () => void;
}

export interface SyncDbHandle {
  readonly getBaseline: (scope: string, stateDigest: string) => CachedBaselineRecord | null;
  readonly putBaseline: (record: CachedBaselineRecord) => void;
  readonly close: () => void;
}

export interface SurfaceSyncDbConfig {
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
  readonly peerUid?: number | undefined;
  readonly hostUid?: number | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly isTty: boolean;
  readonly syncDb: SurfaceSyncDbConfig;
}

export interface DyffrHmacConfig {
  readonly algorithm: "hmac-sha256";
  readonly key: string;
}

export interface SyncViewOptions {
  readonly fields?: readonly string[] | undefined;
  readonly budget?: number | undefined;
  readonly after?: string | undefined;
  readonly format?: "compact" | "json" | "human" | undefined;
  readonly repairPrefix?: string | undefined;
}

export interface SyncFrameResult extends FramePayload {
  readonly kind: FrameKind;
  readonly envelope: FrameJsonEnvelope;
  readonly sliceEntities: readonly JsonObject[];
  readonly renderEntities: readonly JsonObject[];
}

export interface SyncReadCycleInput {
  readonly store: EngineStoreHandle;
  readonly workspaceDir: string;
  readonly viewId: string;
  readonly params: JsonObject;
  readonly scopeKey: string;
  readonly principal: string;
  readonly crypto: { readonly hmac: (value: string) => string };
  readonly syncDb: SyncDbHandle;
  readonly activeBundleSha: string;
  readonly view: SyncViewOptions;
  readonly sinceToken?: string | undefined;
  readonly haveToken?: string | undefined;
}

export interface SyncReadCycleResult {
  readonly frame: SyncFrameResult;
  readonly baselinesPut: readonly CachedBaselineRecord[];
}

export interface FramePrev {
  readonly state: string;
  readonly cas: string;
  readonly entities: readonly EntityRecord[];
  readonly viewSig: ViewSig | null;
  readonly fieldsRegistry: FieldsRegistry;
}
