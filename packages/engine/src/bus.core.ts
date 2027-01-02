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
  WEBHOOK_ALLOW_PLAINTEXT_ENV,
  failCore,
  isBannedServerEnvKeyCore,
  optField,
  registeredViewKeyCore,
  unknownArrayOf,
  utf8Bytes,
} from "@capcli/protocol";
import type { IpcHandlerTable } from "@capcli/wire";
import type { ServerEntry } from "./engine.types.js";
import { matchPermitRightCore } from "./permit.wire.js";

export type EmbeddedServerHandler = Partial<IpcHandlerTable<IpcMethod>>;

export type KernelBusHandler = IpcHandlerTable<VaultMethod>;

export type VaultMethodCaller = <M extends VaultMethod>(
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
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `unix socket path is ${bytes} bytes, over the ${capBytes}-byte cap: ${path}; use a shorter state dir (long macOS /var/folders tmp state dirs exceed the cap; place state under a short path such as /tmp)`,
      "caller",
    );
};

const dataDirSegmentViolationCore = (segment: string): string | null => {
  if (segment.length === 0 || segment === ".") return "contains an empty or dot segment";
  if (segment === "..") return "escapes via ..";
  return null;
};

const dataDirShapeViolationCore = (dataDir: string): string | null => {
  if (dataDir.length === 0) return "is empty";
  if (dataDir.startsWith("/") || dataDir.startsWith("\\") || /^[a-zA-Z]:/.test(dataDir)) return "is absolute";
  if (dataDir.includes("\\")) return "contains backslash separators";
  if (dataDir.includes("\0")) return "contains NUL";
  return null;
};

const dataDirViolationCore = (serverId: string, dataDir: string, segments: readonly string[]): string | null => {
  const shapeViolation = dataDirShapeViolationCore(dataDir);
  if (shapeViolation !== null) return shapeViolation;
  for (const segment of segments) {
    const violation = dataDirSegmentViolationCore(segment);
    if (violation !== null) return violation;
  }
  if (segments[0] !== "private" || segments[1] !== "servers" || segments[2] !== serverId) return `is outside private/servers/${serverId}/`;
  if (segments.length !== 3) return `must equal private/servers/${serverId} exactly`;
  return null;
};

export const assertServerDataDirCore = (serverId: string, dataDir: string): readonly string[] => {
  const segments = dataDir.split("/");
  const why = dataDirViolationCore(serverId, dataDir, segments);
  if (why !== null)
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `servers[${serverId}].data_dir ${JSON.stringify(dataDir)} ${why}; must be private/servers/${serverId}`,
      "caller",
    );
  return segments;
};

export interface ServerBinStat {
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode: number;
}

export interface ServerBinCmdInput {
  readonly binPath: string;
  readonly selfExe: string;
  readonly platform: string;
  readonly comspec?: string | undefined;
  readonly serverId?: string | undefined;
  readonly stat?: ServerBinStat | null | undefined;
}

const assertServerBinStatCore = (input: ServerBinCmdInput): void => {
  const { binPath, stat } = input;
  if (stat === undefined) return;
  const label = input.serverId === undefined ? "server" : `server ${input.serverId}`;
  if (stat === null) failCore(DiagCode.E_IO_UPSTREAM, `${label} bin not found: ${binPath}`, "caller", { retryable: true });
  if (stat.isSymbolicLink || !stat.isFile)
    failCore(DiagCode.E_CONTRACT_VIOLATION, `${label} bin must be a regular non-symlink file: ${binPath}`, "caller");
};

const isJsBinCore = (binPath: string): boolean => binPath.endsWith(".js") || binPath.endsWith(".mjs");

const posixServerBinCmdCore = (input: ServerBinCmdInput): readonly string[] => {
  const { binPath, selfExe } = input;
  if (isJsBinCore(binPath)) return [selfExe, binPath];
  if (input.stat !== undefined && input.stat !== null && (input.stat.mode & 0o111) === 0)
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `server bin ${JSON.stringify(binPath)} is not executable; chmod +x it or use a .js or .mjs bin`,
      "caller",
    );
  return [binPath];
};

const winServerBinCmdCore = (input: ServerBinCmdInput): readonly string[] => {
  const { binPath, selfExe } = input;
  const lower = binPath.toLowerCase();
  if (isJsBinCore(lower)) return [selfExe, binPath];
  if (lower.endsWith(".exe") || lower.endsWith(".com")) return [binPath];
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) return [input.comspec ?? "cmd.exe", "/c", binPath];
  failCore(
    DiagCode.E_CONTRACT_VIOLATION,
    `server bin ${JSON.stringify(binPath)} is not executable on win32; use a .exe, .com, .cmd, .bat, .js, or .mjs bin`,
    "caller",
  );
};

export const serverBinCmdCore = (input: ServerBinCmdInput): readonly string[] => {
  assertServerBinStatCore(input);
  return input.platform === "win32" ? winServerBinCmdCore(input) : posixServerBinCmdCore(input);
};

export const serverDataDirCore = (stateDir: string, config: ServerConfig): string =>
  `${stateDir}/${assertServerDataDirCore(config.id, config.data_dir).join("/")}`;

const IO_ENV_KEYS: readonly string[] = ["CAPCLI_WEBHOOK_ADDR", "CAPCLI_METRICS_TOKEN", WEBHOOK_ALLOW_PLAINTEXT_ENV];
const SVC_ENV_KEYS: readonly string[] = ["CAPCLI_BUNDLE_PUBKEY"];

const extraEnvAllowedCore = (kind: ServerConfig["kind"], upper: string): boolean =>
  upper === "PATH" ||
  ((kind === "io" || kind === "sql_view") && SVC_ENV_KEYS.includes(upper)) ||
  (kind === "io" && (upper.startsWith("CAPCLI_VAULT_") || upper.startsWith("CAPCLI_SECRET_") || IO_ENV_KEYS.includes(upper)));

export function envForServerKind(
  kind: ServerConfig["kind"],
  extraEnv: Readonly<Record<string, string>> | undefined,
  serverEnv?: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(extraEnv ?? {})) {
    const upper = key.toUpperCase();
    if (extraEnvAllowedCore(kind, upper)) out[upper] = value;
  }
  for (const [key, value] of Object.entries(serverEnv ?? {})) {
    if (isBannedServerEnvKeyCore(key)) failCore(DiagCode.E_CONTRACT_VIOLATION, `server env key ${key} is banned`, "caller");
    out[key] = value;
  }
  return out;
}

interface ServerSpawnPolicy {
  readonly readOnlyPaths: readonly string[];
  readonly writePaths: readonly string[];
  readonly network: "none" | "host";
}

export function spawnPolicyForServerKind(kind: ServerConfig["kind"], stateDir: string, serverId: string): ServerSpawnPolicy {
  const priv = `${stateDir}/private`;
  const db = `${priv}/capcli.db`;
  const stateReads: readonly string[] = [db, `${db}-wal`, `${db}-shm`, `${priv}/instance.json`, `${stateDir}/public/bundles`];
  if (kind === "io") return { readOnlyPaths: stateReads, writePaths: [`${priv}/keys/vault.key`, `${priv}/vault`], network: "host" };
  if (kind === "sql_view") return { readOnlyPaths: stateReads, writePaths: [], network: "none" };
  const extensionPaths = {
    readOnlyPaths: [`${priv}/extensions/${serverId}`],
    writePaths: [`${priv}/servers/${serverId}`],
  };
  if (kind === "sink") return { ...extensionPaths, network: "host" };
  return { ...extensionPaths, network: "none" };
}
