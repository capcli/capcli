import type { JcsValue, QueryRouteRequest } from "@capcli/protocol";

export interface CursorState {
  readonly after_seq: number;
  readonly bundle_sha: string | null;
}

export interface QuarantineEntry {
  readonly commit_seq: number;
  readonly reason: string;
  readonly cell_type?: string | undefined;
  readonly partition_key?: string | undefined;
  readonly scope_key?: string | undefined;
}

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
