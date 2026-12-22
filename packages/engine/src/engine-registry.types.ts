import type {
  CapcliDomainError,
  CellConcurrency,
  ClockFn,
  Culprit,
  DiagnosticCode,
  JcsValue,
  PrefetchBindingSpec,
  RegistryViewColumn,
  RegistryViewParam,
  SchemaNode,
  TransitionPair,
  VaultRef,
} from "@capcli/protocol";

export interface HttpTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface S3GetObjectResult {
  readonly bytes: Uint8Array;
  readonly etag: string | null;
}

export interface EngineRegistryMessageSpec {
  readonly schema: SchemaNode;
  readonly requireClean: boolean;
  readonly requireRight?: string | undefined;
  readonly transitions: readonly TransitionPair[];
  readonly prefetch: Readonly<Record<string, PrefetchBindingSpec>>;
}

export interface EngineRegistrySubscribeSpec {
  readonly schema: SchemaNode;
  readonly requireClean: boolean;
  readonly transitions: readonly TransitionPair[];
}

export interface EngineRegistryCell {
  readonly schemaVer: number;
  readonly concurrency: CellConcurrency;
  readonly requiredRights: readonly string[];
  readonly stateSchema: SchemaNode | null;
  readonly transitions: Readonly<Record<string, readonly TransitionPair[]>>;
  readonly messages: Readonly<Record<string, EngineRegistryMessageSpec>>;
  readonly subscribes: Readonly<Record<string, EngineRegistrySubscribeSpec>>;
  readonly prefetch: Readonly<Record<string, PrefetchBindingSpec>>;
  readonly turnBudgetCeiling: number | null;
}

export interface EngineRegistryView {
  readonly keyCol: string;
  readonly keyCell?: string | undefined;
  readonly priorityCol?: string | undefined;
  readonly optionalParams: readonly string[];
  readonly params?: readonly RegistryViewParam[] | undefined;
  readonly columns?: readonly RegistryViewColumn[] | undefined;
  readonly fenceCols: readonly string[];
  readonly volatileCols: readonly string[];
  readonly secretCols: readonly string[];
}

export interface EngineRegistryOp {
  readonly method: string;
  readonly path: string;
  readonly delivery: "idempotent" | "at_most_once";
  readonly idempotencyHeader?: string | undefined;
  readonly req: SchemaNode;
  readonly res: SchemaNode;
  readonly simMock?: JcsValue | undefined;
}

export interface EngineRegistryResource {
  readonly vaultRefs: readonly VaultRef[];
  readonly operations: Readonly<Record<string, EngineRegistryOp>>;
}

export interface EngineRegistry {
  readonly bundleSha256: string;
  readonly cells: Readonly<Record<string, EngineRegistryCell>>;
  readonly views: Readonly<Record<string, EngineRegistryView>>;
  readonly resources: Readonly<Record<string, EngineRegistryResource>>;
}

export interface EgressFetchRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly httpsOnly: boolean;
  readonly egressHosts?: readonly string[] | undefined;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly maxRedirects?: number | undefined;
}

export type IoSettleStatus = "done" | "failed" | "ambiguous";

export interface FaultInfo {
  readonly code: DiagnosticCode;
  readonly culprit: Culprit;
  readonly reason: string;
  readonly domainError: CapcliDomainError | null;
}

export interface S3SigningCreds {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
  readonly region: string;
  readonly amzDate: string;
}

export type ReadCappedStreamFn = (
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  label: string,
  onOverflow?: () => void,
) => Promise<Uint8Array>;

export interface HttpTransportDeps {
  readonly assertSafeIp: (rawIp: string) => void;
  readonly readCappedStream: ReadCappedStreamFn;
}

export interface WebhookServerDeps {
  readonly readCappedStream: ReadCappedStreamFn;
  readonly nowMs: ClockFn;
}

export interface S3AdapterDeps {
  readonly signRequest: (
    method: string,
    urlStr: string,
    headers: Readonly<Record<string, string>>,
    payloadSha256: string,
    creds: S3SigningCreds,
  ) => Readonly<Record<string, string>>;
  readonly sha256Bytes: (bytes: Uint8Array) => string;
  readonly nowMs: ClockFn;
}

export interface RedirectState {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

export type PinnedHttpRequest = Omit<EgressFetchRequest, "body" | "maxRedirects"> & { readonly body?: Uint8Array | undefined };
export type PinnedHttpResponse = { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: Uint8Array };
export type PinnedTransportOptions = {
  readonly allowLoopback?: boolean | undefined;
  readonly lookupFn?: ((hostname: string) => Promise<readonly { readonly address: string; readonly family: number }[]>) | undefined;
};
