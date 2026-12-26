import type { JcsValue, QueryRouteRequest } from "@capcli/protocol";

/**
 * Pure transport-injected IPC client/server for kernel peers. This package
 * owns framing, cursor/quarantine codecs, and RPC typing only: sockets,
 * pipes, files, timers, and token comparison are injected by the host
 * (runtime adapters in-process, or the peer's own platform code).
 */

export interface CursorState {
  readonly after_seq: number;
  readonly bundle_sha: string;
}

export interface QuarantineEntry {
  readonly commit_seq: number;
  readonly reason: string;
  readonly cell_type?: string | undefined;
  readonly partition_key?: string | undefined;
  readonly scope_key?: string | undefined;
}

/** Normalized request handed to a peer's serve handler. */
export type WireServeRequest =
  | {
      readonly method: "health";
      readonly server_id?: string | undefined;
    }
  | {
      readonly method: "repair";
      readonly provider: string;
      readonly drop_poison?: boolean | undefined;
    }
  | ({ readonly method: "query" } & QueryRouteRequest);

export type WireHandler = (req: WireServeRequest) => Promise<JcsValue> | JcsValue;
