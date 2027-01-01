import {
  DiagCode,
  type IpcMethod,
  type IpcRequestMap,
  type IpcResponseMap,
  type JcsObject,
  type JcsValue,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairRequest,
  type RepairResponse,
  type ServerConfig,
  type ServerHealth,
  type ServerKind,
  contractFail,
  createCapcliError,
  decodeIpcResponse,
  errorMessageOfCore,
  ioUpstreamRetryableError,
  isJcsObject,
  optField,
  registeredViewKeyCore,
  toJcsValue,
  unknownArrayOf,
  utf8Bytes,
} from "@capcli/protocol";
import { matchPermitRightCore } from "./permit.core.js";
import type { ServerEntry } from "./store.types.js";

type IpcHandlerTableOf<Methods extends IpcMethod> = {
  readonly [M in Methods]: (req: IpcRequestMap[M], rights: readonly string[]) => Promise<IpcResponseMap[M]>;
};

export type IpcHandlerTable = IpcHandlerTableOf<IpcMethod>;

export type EmbeddedServerHandler = Partial<IpcHandlerTable>;

export type VaultIpcMethod = "health" | "vault.scan" | "vault.secret_set" | "vault.reload" | "vault.check";

export type KernelBusHandler = IpcHandlerTableOf<VaultIpcMethod>;

export type VaultMethodCaller = <M extends VaultIpcMethod>(
  method: M,
  req: IpcRequestMap[M],
  rights: readonly string[],
) => Promise<IpcResponseMap[M]>;

export interface BusLifecycle {
  readonly queryRoute: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly health: (serverId?: string) => Promise<ServerHealth>;
  readonly repair: (req: RepairRequest) => Promise<RepairResponse>;
  readonly registerEmbedded: (serverId: string, handler: EmbeddedServerHandler) => void;
  readonly restartServer: (serverId: string) => Promise<void>;
  readonly stop: () => Promise<void>;
}

export const decodeIpcResponseOrUpstreamCore = <M extends IpcMethod>(method: M, raw: JcsValue, describe: string): IpcResponseMap[M] => {
  try {
    return decodeIpcResponse(method, raw);
  } catch (err) {
    throw ioUpstreamRetryableError(`${describe} returned a malformed result: ${errorMessageOfCore(err)}`);
  }
};

export const ipcParamsOfCore = <M extends IpcMethod>(method: M, req: IpcRequestMap[M]): JcsObject => {
  const params = toJcsValue(req);
  if (!isJcsObject(params)) return contractFail(`ipc ${method} params must be an object`);
  return params;
};

const RIGHTS_BY_KIND: Readonly<Record<ServerKind, readonly string[]>> = {
  io: ["outbox:claim:*", "webhook:admit"],
  sql_view: ["view:journal"],
  view: ["view:journal"],
  sink: ["view:journal"],
};

export const rightsForServerKindCore = (kind: ServerKind): readonly string[] => RIGHTS_BY_KIND[kind];

export const normalizeRegisteredViewsCore = (serverId: string, views: readonly string[]): readonly string[] => [
  ...new Set(views.map((view) => (view.includes(".") ? view : registeredViewKeyCore(serverId, view)))),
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
  "bundle.swap": fixedRight("bundle:swap"),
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
        throw createCapcliError({
          code: DiagCode.E_PERMISSION_DENIED,
          remedy: `bus caller missing right outbox:claim:${id}`,
          culprit: "caller",
        });
    }
    return;
  }
  if (!matchPermitRightCore(grantedRights, required))
    throw createCapcliError({
      code: DiagCode.E_PERMISSION_DENIED,
      remedy: `bus caller missing right ${required} for ${method}`,
      culprit: "caller",
    });
};

export const propagateMinCommitSeqCore = (req: QueryRouteRequest, server: ServerConfig, kernelCommitSeq: number): QueryRouteRequest => {
  if (!server.read_after_write) return req;
  const min = Math.max(req.min_commit_seq ?? 0, kernelCommitSeq);
  return { ...req, min_commit_seq: min };
};

export const checkQueryResultCore = (req: QueryRouteRequest, result: QueryRouteResult): QueryRouteResult => {
  if (req.max_taint === "clean" && result.taint === "untrusted")
    throw createCapcliError({
      code: DiagCode.E_TAINT_REJECTED,
      remedy: `view ${req.provider}.${req.view} returned untrusted taint above max_taint clean`,
      culprit: "engine",
    });
  const belowMin = req.min_commit_seq !== undefined && result.read_epoch < req.min_commit_seq;
  if (!belowMin) return result;
  return { ...result, degraded: true, stale_snapshot: true };
};

export const restartBackoffMsCore = (attempt: number): number => Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt));

export const initialServerEntryCore = (config: ServerConfig): ServerEntry => ({
  config,
  status: "down",
  health: null,
  registeredAtMs: null,
  restartAttempts: 0,
  views: [],
  lastExitCode: null,
  lastCrashAt: null,
});

export const markServerRegisteredCore = (entry: ServerEntry, views: readonly string[] | undefined, nowMs: number): ServerEntry => ({
  ...entry,
  status: "up",
  registeredAtMs: nowMs,
  views: views === undefined ? entry.views : normalizeRegisteredViewsCore(entry.config.id, views),
});

const crashFieldsCore = (
  lastExitCode: number | null | undefined,
  lastCrashAt: number | null | undefined,
): { readonly last_exit_code?: number; readonly last_crash_at?: number } => ({
  ...optField("last_exit_code", lastExitCode ?? undefined),
  ...optField("last_crash_at", lastCrashAt ?? undefined),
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
    ...crashFieldsCore(entry.lastExitCode, entry.lastCrashAt),
  };
};

export const healthAtKernelSeqCore = (
  health: ServerHealth,
  serverId: string,
  kernelCommitSeq: number,
  entry: ServerEntry,
): ServerHealth => {
  const lag = Math.max(0, kernelCommitSeq - health.high_water_commit_seq);
  if (health.status === "down")
    return {
      ...health,
      id: serverId,
      lag_commit_seq: lag,
      degraded: true,
      rebuilding: false,
      ...crashFieldsCore(entry.lastExitCode ?? health.last_exit_code, entry.lastCrashAt ?? health.last_crash_at),
    };
  return { ...health, id: serverId, lag_commit_seq: lag };
};

export const rebuildingHealthCore = (health: ServerHealth): ServerHealth =>
  health.status === "down" ? health : { ...health, status: "rebuilding", rebuilding: true };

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
  const lastExitCode = crashed ? exitCode : entry.lastExitCode;
  const lastCrashAt = crashed ? (crashAtMs ?? entry.lastCrashAt) : entry.lastCrashAt;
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
            lastExitCode ?? (prior.status === "down" ? prior.last_exit_code : undefined),
            lastCrashAt ?? (prior.status === "down" ? prior.last_crash_at : undefined),
          ),
        };
  return {
    ...entry,
    status: "down",
    health,
    ...(crashed ? { lastExitCode, lastCrashAt } : {}),
  };
};

export const busSocketPath = (stateDir: string): string => `${stateDir}/private/bus.sock`;

export const busTokenPath = (stateDir: string): string => `${stateDir}/private/bus.token`;

export const chanSocketPath = (stateDir: string, serverId: string): string => `${stateDir}/private/servers/${serverId}/chan.sock`;

export const assertSocketPathFitsCore = (path: string, capBytes: number): void => {
  const bytes = utf8Bytes(path).byteLength;
  if (bytes > capBytes)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unix socket path is ${bytes} bytes, over the ${capBytes}-byte cap: ${path}; use a shorter state dir (long macOS /var/folders tmp state dirs exceed the cap; place state under a short path such as /tmp)`,
      culprit: "caller",
    });
};
