import type { EngineStoreHandle } from "@capcli/engine";
import type { RegistryViewEntry } from "@capcli/protocol";
import type { CodecInstance } from "@dyffr/codec";
import type { CompiledEntityPolicy, EntityRecord, ProtocolVersion } from "@dyffr/contracts";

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
  readonly endpoint?: string | undefined;
  readonly principal: string;
  readonly permitToken: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly syncDb: SurfaceSyncDbConfig;
}

export interface DyffrHmacConfig {
  readonly algorithm: "hmac-sha256";
  readonly key: string;
}
