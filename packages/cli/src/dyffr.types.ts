import type { EngineStoreHandle } from "@capcli/engine";
import type { RegistryViewEntry } from "@capcli/protocol";
import type { CodecInstance } from "@dyffr/codec";
import type {
  AuthzIdentity,
  CompiledEntityPolicy,
  CryptoProvider,
  EntityPolicyConfig,
  EntityRecord,
  JsonObject,
  JsonSchemaObject,
  ProtocolVersion,
  ScopeMetadata,
  TransportApp,
} from "@dyffr/contracts";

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
  readonly principal: string;
  readonly permitToken: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly syncDb: SurfaceSyncDbConfig;
}

export interface DyffrHmacConfig {
  readonly algorithm: "hmac-sha256";
  readonly key: string;
}

export interface DyffrCodecBundle {
  readonly crypto: CryptoProvider;
  readonly policyConfig: EntityPolicyConfig<EntityRecord>;
  readonly codec: CodecInstance<EntityRecord>;
}

export type CapcliTransportApp = TransportApp;

export type CapcliScopeIdentity = AuthzIdentity;

export type CapcliCommandSchema = JsonSchemaObject;

export type CapcliScopeMeta = ScopeMetadata;

export type CapcliQuerySnapshot = JsonObject;
