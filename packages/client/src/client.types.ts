import type { JcsObject, TransportApp as ProtocolTransportApp } from "@capcli/protocol";
import type { TransportInvocationInput, TransportProgressEvent } from "@dyffr/contracts";

export interface BlobPutResult {
  readonly data: JcsObject;
  readonly stateModified: boolean;
  readonly nextCommand: string;
}

export type TransportApp = ProtocolTransportApp<TransportInvocationInput, TransportProgressEvent>;
