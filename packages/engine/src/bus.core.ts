import {
  DiagCode,
  type IpcMethod,
  type IpcRequestMap,
  type IpcResponseMap,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairRequest,
  type RepairResponse,
  type ServerConfig,
  type ServerHealth,
  type ServerKind,
  type VaultMethod,
  failCore,
  matchPermitRightCore,
  optField,
  registeredViewKeyCore,
  unknownArrayOf,
} from "@capcli/protocol";
import type { IpcHandlerTable } from "@capcli/wire";
import type { ServerEntry } from "./store-rows.types.js";

export type EmbeddedServerHandler = Partial<IpcHandlerTable<IpcMethod>>;

export type VaultMethodCaller = <M extends VaultMethod>(
  method: M,
  req: IpcRequestMap[M],
  rights: readonly string[],
) => Promise<IpcResponseMap[M]>;

export interface BusLifecycle {
  readonly queryRoute: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly health: (server_id?: string) => Promise<ServerHealth>;
  readonly repair: (req: RepairRequest) => Promise<RepairResponse>;
  readonly registerEmbedded: (server_id: string, handler: EmbeddedServerHandler) => void;
  readonly restartServer: (server_id: string) => Promise<void>;
  readonly stop: () => Promise<void>;
}

const RIGHTS_BY_KIND: Readonly<Record<ServerKind, readonly string[]>> = {
  io: ["outbox:claim:*", "webhook:admit"],
  sql_view: ["view:journal"],
  view: ["view:journal"],
  sink: ["view:journal"],
};

export const rightsForServerKindCore = (kind: ServerKind): readonly string[] => RIGHTS_BY_KIND[kind];

export const normalizeRegisteredViewsCore = (server_id: string, views: readonly string[]): readonly string[] => [
  ...new Set(views.map((view) => (view.includes(".") ? view : registeredViewKeyCore(server_id, view)))),
];

type RightResolver = (params: Readonly<Record<string, unknown>>) => string | null;

const claimRight: RightResolver = (params) => {
  const first: unknown = unknownArrayOf(params["resource_ids"])[0];
  return typeof first === "string" ? `outbox:claim:${first}` : "outbox:claim:*";
};

const queryRight: RightResolver = (params) => {
  const provider: unknown = params["provider"];
  const view: unknown = params["view"];
  return typeof provider === "string" && typeof view === "string" ? `view:${provider}.${view}` : "view:*.*";
};

const fixedRight =
  (right: string | null): RightResolver =>
  () =>
    right;

const REQUIRED_RIGHT_BY_METHOD: Readonly<Record<IpcMethod, RightResolver>> = {
  "log.snapshot": fixedRight("view:journal"),
  "log.tail": fixedRight("view:journal"),
  "outbox.claim": claimRight,
  "outbox.complete": fixedRight("outbox:claim:*"),
  "outbox.authorize": fixedRight(null),
  "server.register": fixedRight(null),
  "query.route": queryRight,
  health: fixedRight(null),
  repair: fixedRight(null),
  "vault.scan": fixedRight("vault:*"),
  "vault.secret_set": fixedRight("vault:*"),
  "vault.reload": fixedRight("vault:*"),
  "vault.check": fixedRight("vault:*"),
  "webhook.admit": fixedRight("webhook:admit"),
};

export const hasOutboxClaimRightCore = (grantedRights: readonly string[], resourceId: string): boolean =>
  matchPermitRightCore(grantedRights, `outbox:claim:${resourceId}`);

const requiredRightForMethodCore = (method: IpcMethod, params: Readonly<Record<string, unknown>>): string | null =>
  REQUIRED_RIGHT_BY_METHOD[method](params);

export const assertBusRightCore = (
  grantedRights: readonly string[],
  method: IpcMethod,
  params: Readonly<Record<string, unknown>>,
): void => {
  const required = requiredRightForMethodCore(method, params);
  if (required === null) return;
  if (method === "outbox.claim") {
    for (const id of unknownArrayOf(params["resource_ids"])) {
      if (typeof id === "string" && !hasOutboxClaimRightCore(grantedRights, id))
        failCore(DiagCode.E_PERMISSION_DENIED, `bus caller missing right outbox:claim:${id}`, "caller");
    }
    return;
  }
  if (!matchPermitRightCore(grantedRights, required))
    failCore(DiagCode.E_PERMISSION_DENIED, `bus caller missing right ${required} for ${method}`, "caller");
};

export const propagateMinCommitSeqCore = (req: QueryRouteRequest, server: ServerConfig, kernelCommitSeq: number): QueryRouteRequest => {
  if (!server.read_after_write) return req;
  const min = Math.max(req.min_commit_seq ?? 0, kernelCommitSeq);
  return { ...req, min_commit_seq: min };
};

export const checkQueryResultCore = (req: QueryRouteRequest, result: QueryRouteResult): QueryRouteResult => {
  if (req.max_taint === "clean" && result.taint === "untrusted")
    failCore(DiagCode.E_TAINT_REJECTED, `view ${req.provider}.${req.view} returned untrusted taint above max_taint clean`, "engine");
  const belowMin = req.min_commit_seq !== undefined && result.read_epoch < req.min_commit_seq;
  if (!belowMin) return result;
  return { ...result, degraded: true, stale_snapshot: true };
};

export const restartBackoffMsCore = (attempt: number): number => Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt));

export const initialServerEntryCore = (config: ServerConfig): ServerEntry => ({
  config,
  status: "down",
  health: null,
  registered_at_ms: null,
  restart_attempts: 0,
  views: [],
  last_exit_code: null,
  last_crash_at: null,
});

export const markServerRegisteredCore = (entry: ServerEntry, views: readonly string[] | undefined, nowMs: number): ServerEntry => ({
  ...entry,
  status: "up",
  registered_at_ms: nowMs,
  views: views === undefined ? entry.views : normalizeRegisteredViewsCore(entry.config.id, views),
});

const crashFieldsCore = (
  last_exit_code: number | null | undefined,
  last_crash_at: number | null | undefined,
): { readonly last_exit_code?: number; readonly last_crash_at?: number } => ({
  ...optField("last_exit_code", last_exit_code ?? undefined),
  ...optField("last_crash_at", last_crash_at ?? undefined),
});

export const downHealthOfCore = (entry: ServerEntry, kernelCommitSeq: number): ServerHealth => {
  const highWater = entry.health?.high_water_commit_seq ?? 0;
  return {
    id: entry.config.id,
    status: "down",
    ok: false,
    high_water_commit_seq: highWater,
    lag_commit_seq: Math.max(0, kernelCommitSeq - highWater),
    ...optField("quarantined_count", entry.health?.quarantined_count),
    degraded: true,
    rebuilding: false,
    ...crashFieldsCore(entry.last_exit_code, entry.last_crash_at),
  };
};

export const healthAtKernelSeqCore = (
  health: ServerHealth,
  server_id: string,
  kernelCommitSeq: number,
  entry: ServerEntry,
): ServerHealth => {
  const lag = Math.max(0, kernelCommitSeq - health.high_water_commit_seq);
  if (health.status === "down")
    return {
      ...health,
      id: server_id,
      lag_commit_seq: lag,
      degraded: true,
      rebuilding: false,
      ...crashFieldsCore(entry.last_exit_code ?? health.last_exit_code, entry.last_crash_at ?? health.last_crash_at),
    };
  return { ...health, id: server_id, lag_commit_seq: lag };
};

export const aggregateHealthCore = (all: readonly ServerHealth[], kernelCommitSeq: number): ServerHealth => {
  const lag = all.reduce(
    (max, health) => Math.max(max, health.lag_commit_seq ?? Math.max(0, kernelCommitSeq - health.high_water_commit_seq)),
    0,
  );
  const quarantined = all.reduce((sum, health) => sum + (health.quarantined_count ?? 0), 0);
  const ok = all.every((health) => health.ok);
  const degraded = all.some((health) => health.status === "down" || health.degraded === true);
  if (all.some((health) => health.status === "rebuilding"))
    return {
      status: "rebuilding",
      ok,
      high_water_commit_seq: kernelCommitSeq,
      lag_commit_seq: lag,
      quarantined_count: quarantined,
      degraded,
      rebuilding: true,
    };
  if (degraded)
    return {
      status: "degraded",
      ok,
      high_water_commit_seq: kernelCommitSeq,
      lag_commit_seq: lag,
      quarantined_count: quarantined,
      degraded: true,
      rebuilding: false,
    };
  return {
    status: "up",
    ok: true,
    high_water_commit_seq: kernelCommitSeq,
    lag_commit_seq: lag,
    quarantined_count: quarantined,
    degraded: false,
    rebuilding: false,
  };
};

export const markServerDownCore = (entry: ServerEntry, exitCode?: number, crashAtMs?: number): ServerEntry => {
  const crashed = exitCode !== undefined && exitCode !== 0;
  const last_exit_code = crashed ? exitCode : entry.last_exit_code;
  const last_crash_at = crashed ? (crashAtMs ?? entry.last_crash_at) : entry.last_crash_at;
  const prior = entry.health;
  const health: ServerHealth | null =
    prior === null
      ? null
      : {
          ...optField("id", prior.id),
          status: "down",
          ok: false,
          high_water_commit_seq: prior.high_water_commit_seq,
          ...optField("lag_commit_seq", prior.lag_commit_seq),
          ...optField("quarantined_count", prior.quarantined_count),
          degraded: true,
          rebuilding: false,
          ...crashFieldsCore(
            last_exit_code ?? (prior.status === "down" ? prior.last_exit_code : undefined),
            last_crash_at ?? (prior.status === "down" ? prior.last_crash_at : undefined),
          ),
        };
  return {
    ...entry,
    status: "down",
    health,
    ...(crashed ? { last_exit_code, last_crash_at } : {}),
  };
};
