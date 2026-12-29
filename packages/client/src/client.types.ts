import type { JcsObject } from "@capcli/protocol";

export interface BlobPutResult {
  readonly data: JcsObject;
  readonly stateModified: boolean;
  readonly nextCommand: string;
}

export interface TransportProgressEvent {
  readonly progress: number;
  readonly total?: number | undefined;
  readonly message: string;
}
