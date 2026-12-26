import {
  DiagCode,
  type IpcMethod,
  type JcsObject,
  type QueryRouteRequest,
  type QueryRouteResult,
  type ServerConfig,
  type ServerKind,
  createCapcliError,
  unknownArrayOf,
} from "@capcli/protocol";
import { matchPermitRightCore } from "./permit.core.js";
import type { ServerEntry } from "./store.types.js";

const RIGHTS_BY_KIND: Readonly<Record<ServerKind, readonly string[]>> = {
  io: ["outbox:claim:*", "webhook:admit"],
  sql_view: ["view:journal"],
  view: ["view:journal"],
  gov: ["bundle:swap", "view:journal"],
  surface: ["*"],
};

export const strParamCore = (params: JcsObject, key: string): string => (typeof params[key] === "string" ? params[key] : "");
export const optStrParamCore = (params: JcsObject, key: string): string | undefined =>
  typeof params[key] === "string" ? params[key] : undefined;
export const numParamCore = (params: JcsObject, key: string, fallback: number): number =>
  typeof params[key] === "number" ? params[key] : fallback;
export const optNumParamCore = (params: JcsObject, key: string): number | undefined =>
  typeof params[key] === "number" ? params[key] : undefined;
export const strArrayParamCore = (params: JcsObject, key: string): readonly string[] | undefined => {
  const raw: unknown = params[key];
  return Array.isArray(raw) ? unknownArrayOf(params[key]).filter((v): v is string => typeof v === "string") : undefined;
};

export const rightsForServerKindCore = (kind: ServerKind): readonly string[] => RIGHTS_BY_KIND[kind];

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
  "bundle.swap": fixedRight("bundle:swap"),
  "server.register": fixedRight(null),
  "query.route": queryRight,
  health: fixedRight(null),
  repair: fixedRight(null),
  "vault.scan": fixedRight("vault:*"),
  "vault.secret_set": fixedRight("vault:*"),
  "vault.reload": fixedRight("vault:*"),
  "webhook.admit": fixedRight("webhook:admit"),
};

export const requiredRightForMethodCore = (method: IpcMethod, params: Readonly<Record<string, unknown>>): string | null =>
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
      if (typeof id === "string" && !matchPermitRightCore(grantedRights, `outbox:claim:${id}`))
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

const assertDataDirSegmentCore = (segment: string, fail: (why: string) => never): void => {
  if (segment.length === 0 || segment === ".") fail("contains an empty or dot segment");
  if (segment === "..") fail("escapes via ..");
};

export const assertServerDataDirCore = (serverId: string, dataDir: string): readonly string[] => {
  const fail = (why: string): never => {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `servers[${serverId}].data_dir ${JSON.stringify(dataDir)} ${why}; must be private/servers/${serverId} or nested inside it`,
      culprit: "caller",
    });
  };
  if (dataDir.length === 0) fail("is empty");
  if (dataDir.startsWith("/") || dataDir.startsWith("\\") || /^[a-zA-Z]:/.test(dataDir)) fail("is absolute");
  if (dataDir.includes("\\")) fail("contains backslash separators");
  if (dataDir.includes("\0")) fail("contains NUL");
  const segments = dataDir.split("/");
  for (const segment of segments) assertDataDirSegmentCore(segment, fail);
  if (segments[0] !== "private" || segments[1] !== "servers" || segments[2] !== serverId) fail(`is outside private/servers/${serverId}/`);
  return segments;
};

export const restartBackoffMsCore = (attempt: number): number => Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt));

export const initialServerEntryCore = (config: ServerConfig): ServerEntry => ({
  config,
  status: "down",
  health: null,
  registeredAtMs: null,
  restartAttempts: 0,
  views: [],
});

export const markServerRegisteredCore = (entry: ServerEntry, views: readonly string[] | undefined, nowMs: number): ServerEntry => ({
  ...entry,
  status: "up",
  registeredAtMs: nowMs,
  restartAttempts: 0,
  views: views ?? entry.views,
});

export const markServerDownCore = (entry: ServerEntry): ServerEntry => ({
  ...entry,
  status: "down",
  health: entry.health === null ? null : { ...entry.health, ok: false, status: "down" },
});
