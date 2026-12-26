import type {
  JcsObject,
  OutputFormat,
  SyncFrameShape,
  TransportCapabilities,
  TransportCommandSpec,
  TransportInvocationResult,
  WireEnvelopeInput,
} from "@capcli/protocol";

export interface AxisFlags {
  readonly since?: string | undefined;
  readonly have?: string | undefined;
  readonly repair?: string | undefined;
  readonly fields?: readonly string[] | undefined;
  readonly budget?: number | undefined;
  readonly after?: string | undefined;
  readonly format?: OutputFormat | undefined;
  readonly ifState?: string | undefined;
  readonly opId?: string | undefined;
  readonly plan?: boolean | undefined;
  readonly allowRacyCas?: boolean | undefined;
  readonly until?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly progressFd?: number | undefined;
}

export interface TransportProgressEvent {
  readonly progress: number;
  readonly total?: number | undefined;
  readonly message: string;
}

export type TransportInvocationInput = Omit<WireEnvelopeInput, "sync" | "headers" | "authHeader"> & {
  readonly sync: AxisFlags;
  readonly authHeader?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
};

export interface BlobPutResult {
  readonly data: JcsObject;
  readonly stateModified: boolean;
  readonly nextCommand: string;
}

export interface TransportApp {
  readonly name: string;
  readonly version: number;
  readonly capabilities: TransportCapabilities;
  readonly commands: readonly TransportCommandSpec[];
  readonly invoke: (
    input: TransportInvocationInput,
    onProgress?: (event: TransportProgressEvent) => void,
  ) => Promise<TransportInvocationResult<SyncFrameShape>>;
}
