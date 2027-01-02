import type {
  ChangefeedBundleChangedEntry,
  ChangefeedEntry,
  ChangefeedRowEntry,
  IpcMethod,
  IpcRequestFrame,
  IpcRequestMap,
  IpcResponseMap,
  JcsObject,
  JournalOutcome,
  LogSnapshotRequest,
  LogSnapshotResponse,
  LogTailRequest,
  LogTailResponse,
} from "@capcli/protocol";

export type SerialQueue = <T>(fn: () => Promise<T>) => Promise<T>;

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

export interface IpcPeerIdentity {
  readonly server_id?: string | undefined;
  readonly rights: readonly string[];
}

export interface IpcCallContext {
  readonly method: IpcMethod;
  readonly request_id: string;
  readonly peer: IpcPeerIdentity;
}

export type IpcMethodHandler<M extends IpcMethod> = (
  req: IpcRequestMap[M],
  ctx: IpcCallContext,
) => Promise<IpcResponseMap[M]> | IpcResponseMap[M];

export type IpcHandlerTable<TMethods extends IpcMethod> = {
  readonly [M in TMethods]: IpcMethodHandler<M>;
};

export interface IpcServerRouterOptions {
  readonly token?: string | undefined;
  readonly compare_token?: ((expected: string, presented: string) => boolean) | undefined;
  readonly authenticate?: ((frame: IpcRequestFrame) => Promise<IpcPeerIdentity> | IpcPeerIdentity) | undefined;
  readonly authorize?: ((ctx: IpcCallContext, params: JcsObject) => Promise<void> | void) | undefined;
  readonly server_label?: string | undefined;
}

export interface IpcServerRouter<TMethods extends IpcMethod> {
  readonly methods: readonly TMethods[];
  readonly handle_frame: (frame: Uint8Array) => Promise<Uint8Array>;
  readonly handle: <M extends TMethods>(method: M, params: JcsObject, peer?: IpcPeerIdentity) => Promise<IpcResponseMap[M]>;
  readonly call: <M extends TMethods>(method: M, req: IpcRequestMap[M], peer?: IpcPeerIdentity) => Promise<IpcResponseMap[M]>;
}

export interface IpcPeerTransport {
  readonly request: (frame: Uint8Array) => Promise<Uint8Array>;
  readonly token?: string | undefined;
}

export interface CallIpcPeerOptions {
  readonly id?: string | undefined;
  readonly token?: string | undefined;
  readonly label?: string | undefined;
}

export type SnapshotPageFetcher = (req: LogSnapshotRequest) => Promise<LogSnapshotResponse>;

export interface SnapshotPullOptions {
  readonly page_limit?: number | undefined;
  readonly max_pages?: number | undefined;
  readonly max_entries?: number | undefined;
  readonly expected_bundle_sha?: string | null | undefined;
  readonly on_page?: ((page: LogSnapshotResponse, page_index: number) => Promise<void> | void) | undefined;
}

export type TailPageFetcher = (req: LogTailRequest) => Promise<LogTailResponse>;

export interface ChangefeedRequest extends Omit<LogSnapshotRequest, "limit" | "after_key"> {
  readonly outcomes?: readonly JournalOutcome[] | undefined;
}

export interface ChangefeedBatchContext {
  readonly from_seq: number;
  readonly to_seq: number;
  readonly snapshot: boolean;
}

export interface ChangefeedSnapshotContext extends ChangefeedBatchContext {
  readonly snapshot: true;
  readonly bundle_sha: string | null;
}

export type ChangefeedBundleDecision = "rebuild" | "noop" | "halt";

export interface ChangefeedPollerHandlers {
  readonly on_snapshot: (entries: readonly ChangefeedRowEntry[], ctx: ChangefeedSnapshotContext) => Promise<boolean> | boolean;
  readonly on_entries: (entries: readonly ChangefeedEntry[], ctx: ChangefeedBatchContext) => Promise<boolean> | boolean;
  readonly on_bundle_changed: (
    entry: ChangefeedBundleChangedEntry,
    ctx: { readonly cursor: CursorState },
  ) => Promise<ChangefeedBundleDecision> | ChangefeedBundleDecision;
  readonly on_cursor?: ((cursor: CursorState) => Promise<void> | void) | undefined;
  readonly on_cursor_expired?: (() => Promise<"rebuild" | "halt"> | "rebuild" | "halt") | undefined;
  readonly on_error?: ((err: unknown) => Promise<void> | void) | undefined;
}

export interface ChangefeedPollerOptions {
  readonly fetch_snapshot: SnapshotPageFetcher;
  readonly fetch_tail: TailPageFetcher;
  readonly request: ChangefeedRequest;
  readonly snapshot_request?: LogSnapshotRequest | undefined;
  readonly snapshot_options?: SnapshotPullOptions | undefined;
  readonly tail_limit: number;
  readonly initial_cursor?: CursorState | undefined;
  readonly poll_ms?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly handlers: ChangefeedPollerHandlers;
}

export interface ChangefeedPollResult {
  readonly entries: number;
  readonly after_seq: number;
  readonly high_water_commit_seq: number;
  readonly rebuilt: boolean;
  readonly halted: boolean;
  readonly steps: number;
}

export interface ChangefeedPoller {
  readonly cursor: () => CursorState;
  readonly high_water_commit_seq: () => number;
  readonly halted: () => boolean;
  readonly bootstrap: () => Promise<ChangefeedPollResult>;
  readonly poll_once: () => Promise<ChangefeedPollResult>;
  readonly catch_up: (max_steps?: number) => Promise<ChangefeedPollResult>;
  readonly reset: (cursor: CursorState) => Promise<void>;
  readonly start: () => void;
  readonly stop: () => Promise<void>;
}
