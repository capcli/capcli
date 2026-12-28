import type { JcsObject } from "@capcli/protocol";

export type RpcVerb = "bundle.schema" | "log.snapshot" | "log.tail" | "query" | "emit";

export interface RpcInvoker {
  invoke(verb: RpcVerb, payload: JcsObject): Promise<unknown>;
}

export interface FsTransportErrorOptions {
  readonly exitCode?: number | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
  readonly nextCommand?: string | undefined;
}
