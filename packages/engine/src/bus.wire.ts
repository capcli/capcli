import {
  type BundleSwapRequest,
  type BundleSwapResponse,
  CapcliDomainError,
  DIAGNOSTIC_CODES,
  DiagCode,
  type DiagnosticCode,
  type HealthResponse,
  type IoReply,
  type IpcMethod,
  type IpcRequestFrame,
  type IsolationProfile,
  type JcsObject,
  type JcsValue,
  type JournalOutcome,
  type OutboxClaimRequest,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairRequest,
  type RepairResponse,
  type ServerConfig,
  type ServerHealth,
  type ServerRegisterResponse,
  WEBHOOK_ALLOW_PLAINTEXT_ENV,
  createCapcliError,
  decodeIpcFrames,
  decodeIpcRequestFrame,
  encodeIpcFrame,
  isJcsObject,
  numParamOfCore,
  optNumParamOfCore,
  optStrParamOfCore,
  queryRouteRequestOfParamsCore,
  serverHealthOfRawCore,
  strArrayParamOfCore,
  strParamOfCore,
  stripUndefined,
  toJcsValue,
  unknownArrayOf,
} from "@capcli/protocol";
import {
  type SpawnedProcess,
  currentExecPath,
  currentPlatform,
  ensureDir,
  ensurePrivateSocketDir,
  ipcSocketRequest,
  lstat,
  prepareServerSpawn,
  randomBytes,
  readBytesFile,
  readEnvVar,
  nowMs as runtimeNowMs,
  serveIpcSocket,
  sha256Bytes,
  sleepMs,
  spawnProcess,
  stderrLog,
  timingSafeTokenEq,
} from "@capcli/runtime";
import { defaultBundleSwap, webhookAdmitMethod } from "./bus-admin.wire.js";
import {
  assertBusRightCore,
  assertServerDataDirCore,
  checkQueryResultCore,
  initialServerEntryCore,
  markServerDownCore,
  markServerRegisteredCore,
  propagateMinCommitSeqCore,
  registeredViewKeyCore,
  restartBackoffMsCore,
  rightsForServerKindCore,
  serverBinCmdCore,
} from "./bus.core.js";
import type { EngineHandleOptions } from "./driver.types.js";
import { isAbsoluteBinPathCore, isBannedServerEnvKeyCore, isExtensionBinPathCore } from "./instance-config.core.js";
import { handleLogSnapshot, handleLogTail } from "./log.wire.js";
import { claimOutboxLeases, settleOutboxFromServer } from "./outbox.wire.js";
import { readRuntimeMeta } from "./store-meta.wire.js";
import type { EngineStore, ServerEntry } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";

export interface KernelBusOptions {
  readonly stateDir: string;
  readonly profile: IsolationProfile;
  readonly servers: readonly ServerConfig[];
  readonly onBundleSwap?: ((req: BundleSwapRequest) => Promise<BundleSwapResponse>) | undefined;
  readonly flushMirror?: (() => Promise<void>) | undefined;
  readonly vaultHandler?: ((method: IpcMethod, params: JcsObject) => Promise<JcsValue>) | undefined;
  readonly defaultServerCmd?: ((server: ServerConfig) => readonly string[] | null) | undefined;
  readonly extraEnv?: Readonly<Record<string, string>> | undefined;
  readonly busToken?: string | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly selfExe?: string | undefined;
}

export interface BusCallerContext {
  readonly serverId?: string | undefined;
  readonly rights?: readonly string[] | undefined;
}

export type EmbeddedServerHandler = (method: IpcMethod, params: JcsObject) => Promise<JcsValue>;

export interface KernelBus {
  readonly handle: (method: IpcMethod, params: JcsObject, ctx?: BusCallerContext) => Promise<JcsValue>;
  readonly handleFrame: (frame: Uint8Array) => Promise<Uint8Array>;
  readonly registerEmbedded: (serverId: string, handler: EmbeddedServerHandler) => void;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly servers: () => readonly ServerEntry[];
  readonly kernelSocketPath: string;
  readonly queryRoute: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly health: (serverId?: string) => Promise<HealthResponse>;
  readonly repair: (req: RepairRequest) => Promise<RepairResponse>;
  readonly peerRequest: (serverId: string, method: IpcMethod, params: JcsObject) => Promise<JcsValue>;
  readonly restartServer: (serverId: string) => Promise<void>;
}

const contractError = (remedy: string): Error => createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy, culprit: "caller" });

const IO_ENV_KEYS: readonly string[] = ["CAPCLI_WEBHOOK_ADDR", "CAPCLI_METRICS_TOKEN", WEBHOOK_ALLOW_PLAINTEXT_ENV];

export function envForServerKind(
  kind: ServerConfig["kind"],
  extraEnv: Readonly<Record<string, string>> | undefined,
  serverEnv?: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(extraEnv ?? {})) {
    const upper = key.toUpperCase();
    if (upper === "PATH") out["PATH"] = value;
    else if (kind === "io" && (upper.startsWith("CAPCLI_VAULT_") || upper.startsWith("CAPCLI_SECRET_") || IO_ENV_KEYS.includes(upper)))
      out[upper] = value;
  }
  for (const [key, value] of Object.entries(serverEnv ?? {})) {
    if (isBannedServerEnvKeyCore(key)) throw contractError(`server env key ${key} is banned`);
    out[key] = value;
  }
  return out;
}

export interface ServerSpawnPolicy {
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

const healthStatusOf = (raw: JcsObject): "up" | "degraded" | "rebuilding" => {
  if (raw["rebuilding"] === true) return "rebuilding";
  return raw["degraded"] === true || raw["ok"] === false ? "degraded" : "up";
};

const upstreamError = (remedy: string): Error =>
  createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy, culprit: "engine", retryable: true });

const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
  "committed",
  "denied",
  "cell_fault",
  "engine_fault",
  "cancelled",
  "cancelled_revoked",
  "dlq",
  "expired",
  "ambiguous",
];

const outcomesParam = (params: JcsObject): readonly JournalOutcome[] | undefined => {
  const raw: JcsValue | undefined = params["outcomes"];
  if (raw === undefined) return undefined;
  const rawItems: readonly unknown[] = unknownArrayOf(raw);
  const values = strArrayParamOfCore(params, "outcomes");
  if (values === undefined || values.length !== rawItems.length)
    throw contractError("log.tail outcomes must be an array of journal outcome strings");
  for (const value of values) {
    if (!JOURNAL_OUTCOMES.some((outcome) => outcome === value))
      throw contractError(`log.tail outcomes entry ${value} is not a journal outcome`);
  }
  return JOURNAL_OUTCOMES.filter((outcome) => values.includes(outcome));
};

const metaTagsOf = (raw: JcsValue | undefined): Readonly<Record<string, string | number | boolean>> | undefined => {
  if (raw === undefined) return undefined;
  if (!isJcsObject(raw)) throw contractError("meta_tags must be an object of string, number, or boolean values");
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
      throw contractError(`meta_tags.${key} must be a string, number, or boolean`);
    out[key] = value;
  }
  return out;
};

const logModeOf = (params: JcsObject): "state" | "history" => {
  const raw = params["mode"];
  if (raw === undefined || raw === "state") return "state";
  if (raw === "history") return "history";
  throw contractError(`log mode ${JSON.stringify(raw)} must be state or history`);
};

interface PeerProcess {
  readonly proc: SpawnedProcess;
  readonly token: string;
  readonly cleanup: () => void;
  readonly startedAtMs: number;
}

const STABLE_UPTIME_MS = 60_000;

export function createKernelBus(store: EngineStore, options: KernelBusOptions): KernelBus {
  if (options.profile === "isolated" && options.vaultHandler !== undefined)
    throw contractError("vaultHandler is embedded-only; profile isolated routes vault operations to the io peer process");
  const now = options.nowMs ?? runtimeNowMs;
  const timeoutMs = options.requestTimeoutMs ?? 10_000;
  const entries = new Map<string, ServerEntry>();
  const embedded = new Map<string, EmbeddedServerHandler>();
  const processes = new Map<string, PeerProcess>();
  const tokens = new Map<string, string>();
  const restarting = new Set<string>();
  let listener: { readonly stop: (close?: boolean) => Promise<void> } | null = null;
  let stopped = false;
  let nextFrameId = 0;

  for (const server of options.servers) {
    assertServerDataDirCore(server.id, server.data_dir);
    entries.set(server.id, initialServerEntryCore(server));
  }

  const serversRoot = `${options.stateDir}/private/servers`;
  const kernelSocketPath = `${options.stateDir}/private/bus.sock`;
  const dataDirOf = (server: ServerConfig): string =>
    `${options.stateDir}/${assertServerDataDirCore(server.id, server.data_dir).join("/")}`;
  const chanSocketOf = (server: ServerConfig): string => `${dataDirOf(server)}/chan.sock`;

  const assertDataDirContained = (server: ServerConfig): string => {
    const dir = dataDirOf(server);
    ensurePrivateSocketDir(`${options.stateDir}/private`);
    ensurePrivateSocketDir(serversRoot);
    ensurePrivateSocketDir(`${serversRoot}/${server.id}`);
    ensureDir(dir, { mode: 0o700 });
    let cursor = options.stateDir;
    for (const segment of assertServerDataDirCore(server.id, server.data_dir)) {
      cursor = `${cursor}/${segment}`;
      const st = lstat(cursor);
      if (st.isSymbolicLink || !st.isDirectory)
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `server data_dir component is not a real directory: ${cursor}`,
          culprit: "caller",
        });
    }
    return dir;
  };

  const entryOf = (serverId: string): ServerEntry => {
    const entry = entries.get(serverId);
    if (entry === undefined) throw upstreamError(`unknown server ${serverId}`);
    return entry;
  };

  const findProvider = (provider: string, view: string): ServerEntry => {
    const byId = entries.get(provider);
    if (byId !== undefined && byId.config.kind !== "sink") return byId;
    const key = registeredViewKeyCore(provider, view);
    for (const entry of entries.values()) {
      if (entry.config.kind === "sink") continue;
      if (entry.views.includes(key)) return entry;
    }
    throw upstreamError(`no view server registered for provider ${provider}`);
  };

  const peerError = (server: ServerConfig, method: IpcMethod, error: JcsValue | undefined): Error => {
    const obj = isJcsObject(error) ? error : {};
    const rawCode = typeof obj["code"] === "string" ? obj["code"] : DiagCode.E_IO_UPSTREAM;
    const knownCode: DiagnosticCode | undefined = DIAGNOSTIC_CODES.find((c) => c === rawCode);
    const message = typeof obj["message"] === "string" ? obj["message"] : `server ${server.id} ${method} failed`;
    return createCapcliError({
      code: knownCode ?? DiagCode.E_CONTRACT_VIOLATION,
      remedy: knownCode !== undefined ? message : `${rawCode}: ${message}`,
      culprit: "engine",
      retryable: obj["retryable"] === true,
    });
  };

  const embeddedRequest = async (
    server: ServerConfig,
    handler: EmbeddedServerHandler,
    method: IpcMethod,
    params: JcsObject,
  ): Promise<JcsValue> => {
    try {
      return await handler(method, params);
    } catch (err) {
      if (err instanceof CapcliDomainError) throw err;
      throw upstreamError(`server ${server.id} ${method} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const peerRequest = async (server: ServerConfig, method: IpcMethod, params: JcsObject): Promise<JcsValue> => {
    const handler = options.profile === "isolated" ? undefined : embedded.get(server.id);
    if (handler !== undefined) return embeddedRequest(server, handler, method, params);
    if (server.kind === "sink") throw upstreamError(`server ${server.id} kind sink has no listening channel socket`);
    const peer = processes.get(server.id);
    nextFrameId += 1;
    const frame = encodeIpcFrame({
      id: String(nextFrameId),
      method,
      ...(peer !== undefined ? { token: peer.token } : {}),
      params,
    });
    let raw: Uint8Array;
    try {
      raw = await ipcSocketRequest(chanSocketOf(server), frame, timeoutMs);
    } catch (err) {
      if (err instanceof CapcliDomainError) throw err;
      throw upstreamError(`server ${server.id} unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
    const value = decodeIpcFrames(raw).values[0];
    if (!isJcsObject(value)) throw upstreamError(`server ${server.id} returned a non-object frame`);
    if (value["ok"] === true) return value["result"] ?? null;
    throw peerError(server, method, value["error"]);
  };

  const vaultMethod = async (method: IpcMethod, params: JcsObject): Promise<JcsValue> => {
    if (options.profile !== "isolated" && options.vaultHandler !== undefined) return options.vaultHandler(method, params);
    const io = [...entries.values()].find((entry) => entry.config.kind === "io");
    if (io === undefined) throw upstreamError("no io-server registered for vault operation");
    return peerRequest(io.config, method, params);
  };

  const engineOptions: EngineHandleOptions = {
    vaultScan: async (text) => {
      const raw = await vaultMethod("vault.scan", { text });
      const obj = isJcsObject(raw) ? raw : {};
      return {
        leaked: obj["leaked"] === true,
        ...(typeof obj["redacted"] === "string" ? { redacted: obj["redacted"] } : {}),
      };
    },
  };

  const queryRoute = async (req: QueryRouteRequest): Promise<QueryRouteResult> => {
    const entry = findProvider(req.provider, req.view);
    const propagated = propagateMinCommitSeqCore(req, entry.config, readRuntimeMeta(store).commit_seq);
    const raw = await peerRequest(
      entry.config,
      "query.route",
      stripUndefined({ ...propagated, ...(propagated.def !== undefined ? { def: toJcsValue(propagated.def) } : {}) }),
    );
    return checkQueryResultCore(propagated, queryResultOf(raw, entry.config.id));
  };

  const itemsRawOf = (raw: JcsObject): JcsValue => raw["items"] ?? null;

  const queryResultOf = (raw: JcsValue, serverId: string): QueryRouteResult => {
    if (!isJcsObject(raw)) throw upstreamError(`server ${serverId} query.route returned a non-object result`);
    const pagination = raw["pagination"];
    if (!Array.isArray(raw["items"]) || !isJcsObject(pagination) || typeof raw["read_epoch"] !== "number")
      throw upstreamError(`server ${serverId} query.route returned a malformed result`);
    return {
      items: unknownArrayOf(itemsRawOf(raw)).filter(isJcsObject),
      pagination: {
        has_more: pagination["has_more"] === true,
        next_cursor: typeof pagination["next_cursor"] === "string" ? pagination["next_cursor"] : null,
      },
      ...(typeof raw["view_sha256"] === "string" ? { view_sha256: raw["view_sha256"] } : {}),
      ...(typeof raw["result_sha256"] === "string" ? { result_sha256: raw["result_sha256"] } : {}),
      read_epoch: raw["read_epoch"],
      ...(raw["stale_snapshot"] === true ? { stale_snapshot: true } : {}),
      ...(raw["degraded"] === true ? { degraded: true } : {}),
      ...(typeof raw["quarantined_count"] === "number" ? { quarantined_count: raw["quarantined_count"] } : {}),
      taint: raw["taint"] === "untrusted" ? "untrusted" : "clean",
    };
  };

  const crashFieldsOf = (entry: ServerEntry): { readonly last_exit_code?: number; readonly last_crash_at?: number } => ({
    ...(entry.lastExitCode !== null ? { last_exit_code: entry.lastExitCode } : {}),
    ...(entry.lastCrashAt !== null ? { last_crash_at: entry.lastCrashAt } : {}),
  });

  const downHealthOf = (entry: ServerEntry, kernelSeq: number): ServerHealth => ({
    id: entry.config.id,
    status: "down",
    ok: false,
    high_water_commit_seq: entry.health?.high_water_commit_seq ?? 0,
    lag_commit_seq: Math.max(0, kernelSeq - (entry.health?.high_water_commit_seq ?? 0)),
    ...(entry.health?.quarantined_count !== undefined ? { quarantined_count: entry.health.quarantined_count } : {}),
    degraded: true,
    ...crashFieldsOf(entry),
  });

  const sinkHealthOf = (entry: ServerEntry, kernelSeq: number): ServerHealth => {
    if (entry.status === "down" || entry.health === null) return downHealthOf(entry, kernelSeq);
    const heartbeat = entry.health;
    return {
      ...heartbeat,
      id: entry.config.id,
      status: heartbeat.status ?? "up",
      lag_commit_seq: Math.max(0, kernelSeq - heartbeat.high_water_commit_seq),
      ...crashFieldsOf(entry),
    };
  };

  const healthOf = async (entry: ServerEntry): Promise<ServerHealth> => {
    const kernelSeq = readRuntimeMeta(store).commit_seq;
    const current = entryOf(entry.config.id);
    if (current.config.kind === "sink") return sinkHealthOf(current, kernelSeq);
    try {
      const raw = await peerRequest(current.config, "health", { server_id: current.config.id });
      if (!isJcsObject(raw)) throw upstreamError(`server ${current.config.id} health malformed`);
      const highWater = typeof raw["high_water_commit_seq"] === "number" ? raw["high_water_commit_seq"] : 0;
      const latest = entryOf(current.config.id);
      const health: ServerHealth = {
        ...serverHealthOfRawCore(current.config.id, raw),
        status: healthStatusOf(raw),
        lag_commit_seq: Math.max(0, kernelSeq - highWater),
        ...crashFieldsOf(latest),
      };
      entries.set(current.config.id, { ...latest, status: health.status ?? "up", health });
      return health;
    } catch {
      const latest = entryOf(current.config.id);
      const health = downHealthOf(latest, kernelSeq);
      entries.set(current.config.id, { ...markServerDownCore(latest), health });
      return health;
    }
  };

  const health = async (serverId?: string): Promise<HealthResponse> => {
    if (serverId !== undefined) return healthOf(entryOf(serverId));
    const all = await Promise.all([...entries.values()].map(healthOf));
    return {
      ok: all.every((h) => h.ok),
      status: all.some((h) => h.status === "down") ? "degraded" : "up",
      high_water_commit_seq: readRuntimeMeta(store).commit_seq,
      lag_commit_seq: all.reduce((max, h) => Math.max(max, h.lag_commit_seq ?? 0), 0),
      quarantined_count: all.reduce((sum, h) => sum + (h.quarantined_count ?? 0), 0),
      degraded: all.some((h) => h.degraded === true || h.status === "down"),
    };
  };

  const repair = async (req: RepairRequest): Promise<RepairResponse> => {
    const entry = findProvider(req.provider, "");
    const raw = await peerRequest(entry.config, "repair", stripUndefined({ ...req }));
    if (!isJcsObject(raw)) throw upstreamError(`server ${entry.config.id} repair returned a non-object result`);
    return {
      rebuilt: raw["rebuilt"] === true,
      high_water_commit_seq: typeof raw["high_water_commit_seq"] === "number" ? raw["high_water_commit_seq"] : 0,
      quarantined_count: typeof raw["quarantined_count"] === "number" ? raw["quarantined_count"] : 0,
    };
  };

  const logSnapshot = (params: JcsObject): JcsValue => {
    const cellTypes = strArrayParamOfCore(params, "cell_types");
    const scopeKeys = strArrayParamOfCore(params, "scope_keys");
    const metaTags = metaTagsOf(params["meta_tags"]);
    return toJcsValue(
      handleLogSnapshot(store, {
        mode: logModeOf(params),
        ...(cellTypes !== undefined ? { cell_types: cellTypes } : {}),
        ...(scopeKeys !== undefined ? { scope_keys: scopeKeys } : {}),
        ...(metaTags !== undefined ? { meta_tags: metaTags } : {}),
      }),
    );
  };

  const logTail = (params: JcsObject): JcsValue => {
    const cellTypes = strArrayParamOfCore(params, "cell_types");
    const scopeKeys = strArrayParamOfCore(params, "scope_keys");
    const outcomes = outcomesParam(params);
    const metaTags = metaTagsOf(params["meta_tags"]);
    return toJcsValue(
      handleLogTail(store, {
        after_seq: numParamOfCore(params, "after_seq", 0),
        limit: numParamOfCore(params, "limit", 100),
        mode: logModeOf(params),
        ...(cellTypes !== undefined ? { cell_types: cellTypes } : {}),
        ...(scopeKeys !== undefined ? { scope_keys: scopeKeys } : {}),
        ...(outcomes !== undefined ? { outcomes } : {}),
        ...(metaTags !== undefined ? { meta_tags: metaTags } : {}),
      }),
    );
  };

  const outboxClaim = async (params: JcsObject): Promise<JcsValue> => {
    const req: OutboxClaimRequest = {
      resource_ids: strArrayParamOfCore(params, "resource_ids") ?? [],
      limit: numParamOfCore(params, "limit", 1),
    };
    const registry = readActiveRegistry(store);
    const leases = await claimOutboxLeases(store, req.resource_ids, req.limit, now(), {
      ...(options.flushMirror !== undefined ? { flushMirror: options.flushMirror } : {}),
      deliveryOf: (resourceId, op) => registry?.resources[resourceId]?.operations[op]?.delivery,
      rateLimitOf: (resourceId) => registry?.resources[resourceId]?.rateLimit,
    });
    return toJcsValue({ leases });
  };

  const replyPayloadOf = (params: JcsObject): IoReply | undefined => {
    const replyRaw = params["reply_payload"];
    if (!isJcsObject(replyRaw)) return undefined;
    const httpStatus = optNumParamOfCore(replyRaw, "http_status");
    if (replyRaw["ok"] === true)
      return {
        ok: true as const,
        data: replyRaw["data"] ?? null,
        ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
      };
    return {
      ok: false as const,
      error_code: typeof replyRaw["error_code"] === "string" ? replyRaw["error_code"] : DiagCode.E_IO_UPSTREAM,
      ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    };
  };

  const outboxComplete = (params: JcsObject): JcsValue => {
    const statusRaw = params["status"];
    const status = statusRaw === "retry" || statusRaw === "ambiguous" || statusRaw === "failed" ? statusRaw : "done";
    const httpStatus = optNumParamOfCore(params, "http_status");
    const errorCode = optStrParamOfCore(params, "error_code");
    const nextDeliverAt = optNumParamOfCore(params, "next_deliver_at");
    const replyPayload = replyPayloadOf(params);
    const settled = settleOutboxFromServer(
      store,
      {
        io_id: strParamOfCore(params, "io_id"),
        status,
        ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
        ...(errorCode !== undefined ? { error_code: errorCode } : {}),
        ...(nextDeliverAt !== undefined ? { next_deliver_at: nextDeliverAt } : {}),
        ...(replyPayload !== undefined ? { reply_payload: replyPayload } : {}),
      },
      now(),
    );
    return toJcsValue({ settled });
  };

  const bundleSwap = async (params: JcsObject): Promise<JcsValue> => {
    const req: BundleSwapRequest = {
      bundle_sha256: strParamOfCore(params, "bundle_sha256"),
      direction: params["direction"] === "rollback" ? "rollback" : "forward",
      schema_hash: strParamOfCore(params, "schema_hash"),
    };
    return toJcsValue(
      options.onBundleSwap !== undefined ? await options.onBundleSwap(req) : await defaultBundleSwap(store, entries, now, req),
    );
  };

  const serverRegister = (params: JcsObject): JcsValue => {
    const reqId = strParamOfCore(params, "id");
    const reqKind = strParamOfCore(params, "kind");
    const entry = entryOf(reqId);
    if (entry.config.kind !== reqKind)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `server ${reqId} registered kind ${reqKind} != configured ${entry.config.kind}`,
        culprit: "caller",
      });
    const views = strArrayParamOfCore(params, "views");
    if (entry.config.kind === "sink" && views !== undefined && views.length > 0)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `server ${reqId} kind sink must not register views`,
        culprit: "caller",
      });
    const registered = markServerRegisteredCore(entry, views, now());
    const rawHealth = params["health"];
    if (isJcsObject(rawHealth)) {
      const heartbeat: ServerHealth = {
        ...serverHealthOfRawCore(reqId, rawHealth),
        status: healthStatusOf(rawHealth),
      };
      entries.set(reqId, { ...registered, status: heartbeat.status ?? "up", health: heartbeat });
    } else {
      entries.set(reqId, registered);
    }
    const res: ServerRegisterResponse = { registered: true, commit_seq: readRuntimeMeta(store).commit_seq };
    return toJcsValue(res);
  };

  const queryRouteMethod = async (params: JcsObject): Promise<JcsValue> =>
    toJcsValue(await queryRoute(queryRouteRequestOfParamsCore(params, false)));

  type MethodHandler = (params: JcsObject) => Promise<JcsValue>;
  const handlers: Readonly<Record<IpcMethod, MethodHandler>> = {
    "log.snapshot": async (params) => logSnapshot(params),
    "log.tail": async (params) => logTail(params),
    "outbox.claim": outboxClaim,
    "outbox.complete": async (params) => outboxComplete(params),
    "bundle.swap": bundleSwap,
    "server.register": async (params) => serverRegister(params),
    "query.route": queryRouteMethod,
    health: async (params) => toJcsValue(await health(optStrParamOfCore(params, "server_id"))),
    repair: async (params) =>
      toJcsValue(
        await repair({ provider: strParamOfCore(params, "provider"), ...(params["drop_poison"] === true ? { drop_poison: true } : {}) }),
      ),
    "vault.scan": (params) => vaultMethod("vault.scan", params),
    "vault.secret_set": (params) => vaultMethod("vault.secret_set", params),
    "vault.reload": (params) => vaultMethod("vault.reload", params),
    "vault.check": (params) => vaultMethod("vault.check", params),
    "webhook.admit": (params) => webhookAdmitMethod(store, params, engineOptions, now),
  };

  const handle = async (method: IpcMethod, params: JcsObject, ctx: BusCallerContext = {}): Promise<JcsValue> => {
    const rights =
      ctx.rights ??
      (ctx.serverId !== undefined && entries.has(ctx.serverId) ? rightsForServerKindCore(entryOf(ctx.serverId).config.kind) : ["*"]);
    assertBusRightCore(rights, method, params);
    return handlers[method](params);
  };

  const callerContextOf = (request: IpcRequestFrame): BusCallerContext => {
    if (request.token !== undefined && options.busToken !== undefined && timingSafeTokenEq(options.busToken, request.token))
      return { rights: ["*"] };
    if (request.token !== undefined) {
      for (const [token, owner] of tokens) {
        if (timingSafeTokenEq(token, request.token)) return { serverId: owner };
      }
      throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "ipc channel token mismatch", culprit: "caller" });
    }
    if (tokens.size > 0 && options.profile === "isolated")
      throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "ipc channel token required", culprit: "caller" });
    return {};
  };

  const handleFrame = async (frame: Uint8Array): Promise<Uint8Array> => {
    let id = "";
    try {
      const decoded = decodeIpcFrames(frame);
      const value = decoded.values[0];
      if (value === undefined || decoded.rest.byteLength > 0)
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: "ipc transport must carry exactly one frame",
          culprit: "caller",
        });
      const request: IpcRequestFrame = decodeIpcRequestFrame(value);
      id = request.id;
      const result = await handle(request.method, request.params, callerContextOf(request));
      return encodeIpcFrame({ id, ok: true, result });
    } catch (err) {
      const code = err instanceof CapcliDomainError ? err.diagnostic.code : DiagCode.E_IO_UPSTREAM;
      return encodeIpcFrame({
        id,
        ok: false,
        error: {
          code,
          message: err instanceof Error ? err.message : String(err),
          retryable: err instanceof CapcliDomainError ? err.diagnostic.retryable === true : true,
        },
      });
    }
  };

  const verifyBinSha = (server: ServerConfig, binPath: string): void => {
    if (server.bin === undefined) return;
    if ((options.profile === "isolated" || server.kind === "view" || server.kind === "sink") && server.bin_sha256 === undefined)
      throw contractError(`server ${server.id} bin requires bin_sha256 under profile isolated and for kind view|sink`);
    let stat: ReturnType<typeof lstat>;
    try {
      stat = lstat(binPath);
    } catch {
      throw upstreamError(`server ${server.id} bin not found: ${binPath}`);
    }
    if (stat.isSymbolicLink || !stat.isFile) throw contractError(`server ${server.id} bin must be a regular non-symlink file: ${binPath}`);
    if (server.bin_sha256 !== undefined) {
      const actual = sha256Bytes(readBytesFile(binPath));
      if (!timingSafeTokenEq(actual, server.bin_sha256.toLowerCase()))
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `server ${server.id} bin_sha256 mismatch: configured ${server.bin_sha256}, actual ${actual}`,
          culprit: "caller",
        });
    }
  };

  const resolveSpawnCmd = (server: ServerConfig): readonly string[] | null => {
    const fromDefault = options.defaultServerCmd?.(server) ?? null;
    if (fromDefault !== null) return fromDefault;
    if (server.bin === undefined) return null;
    let binPath: string;
    if (isAbsoluteBinPathCore(server.bin)) binPath = server.bin;
    else if (isExtensionBinPathCore(server.id, server.bin)) binPath = `${options.stateDir}/${server.bin}`;
    else
      throw contractError(
        `server ${server.id} bin ${JSON.stringify(server.bin)} must be an absolute path or strictly inside private/extensions/${server.id}/; bare package specifiers are rejected`,
      );
    return serverBinCmdCore({
      binPath,
      selfExe: options.selfExe ?? currentExecPath(),
      platform: currentPlatform(),
      comspec: readEnvVar("COMSPEC"),
    });
  };

  const ensureServerDirs = (server: ServerConfig): void => {
    if (server.kind === "io" || server.kind === "sql_view") ensureDir(`${options.stateDir}/public/bundles`, { mode: 0o755 });
    if (server.kind === "io") {
      ensureDir(`${options.stateDir}/private/keys`, { mode: 0o700 });
      ensureDir(`${options.stateDir}/private/vault`, { mode: 0o700 });
    }
    if (server.kind === "view" || server.kind === "sink") ensureDir(`${options.stateDir}/private/extensions/${server.id}`, { mode: 0o700 });
  };

  const spawnEnvOf = (server: ServerConfig, token: string, dataDir: string): Readonly<Record<string, string>> => ({
    ...envForServerKind(server.kind, options.extraEnv, server.env),
    ...(server.kind === "sink" ? {} : { CAPCLI_CHAN_SOCKET: chanSocketOf(server) }),
    CAPCLI_CHAN_TOKEN: token,
    CAPCLI_SERVER_DATA_DIR: dataDir,
    CAPCLI_KERNEL_SOCKET: kernelSocketPath,
    CAPCLI_STATE_DIR: options.stateDir,
    CAPCLI_SERVER_ID: server.id,
  });

  const spawnServer = async (server: ServerConfig): Promise<void> => {
    if (stopped) return;
    const cmd = resolveSpawnCmd(server);
    if (cmd === null) return;
    verifyBinSha(server, cmd[cmd.length - 1] ?? "");
    const dataDir = assertDataDirContained(server);
    const token = [...randomBytes(32)].map((b) => b.toString(16).padStart(2, "0")).join("");
    ensureServerDirs(server);
    const policy = spawnPolicyForServerKind(server.kind, options.stateDir, server.id);
    const plan = await prepareServerSpawn({
      profile: options.profile,
      serverId: server.id,
      cmd,
      cwd: dataDir,
      dataDir,
      readOnlyPaths: policy.readOnlyPaths,
      writePaths: policy.writePaths,
      network: policy.network,
      socketPaths: [kernelSocketPath],
      ...(server.max_mem_mb !== undefined ? { maxMemMb: server.max_mem_mb } : {}),
      ...(server.uid !== undefined ? { uid: server.uid } : {}),
      ...(server.gid !== undefined ? { gid: server.gid } : {}),
      env: {
        ...spawnEnvOf(server, token, dataDir),
        ...(cmd.length === 2 && /\.(?:js|mjs)$/i.test(cmd[1] ?? "") ? { BUN_BE_BUN: "1" } : {}),
      },
    });
    const proc = spawnProcess({ cmd: plan.cmd, cwd: plan.cwd, env: plan.env });
    const startedAtMs = now();
    processes.set(server.id, { proc, token, cleanup: plan.cleanup, startedAtMs });
    tokens.set(token, server.id);
    void proc.exited.then((code) => {
      const current = processes.get(server.id);
      if (current?.proc !== proc) return;
      processes.delete(server.id);
      tokens.delete(token);
      plan.cleanup();
      const entry = entryOf(server.id);
      const intentional = stopped || restarting.has(server.id);
      entries.set(server.id, intentional ? markServerDownCore(entry) : markServerDownCore(entry, code, now()));
      stderrLog("server_exited", { server: server.id, code });
      if (intentional) return;
      const attempts = (now() - startedAtMs >= STABLE_UPTIME_MS ? 0 : entry.restartAttempts) + 1;
      entries.set(server.id, { ...entryOf(server.id), restartAttempts: attempts });
      if (attempts > server.max_restart_attempts) {
        stderrLog("server_restart_exhausted", { server: server.id, attempts });
        return;
      }
      void sleepMs(restartBackoffMsCore(attempts - 1))
        .then(() => spawnServer(server))
        .catch((err: unknown) => {
          stderrLog("server_respawn_failed", { server: server.id, error: err instanceof Error ? err.message : String(err) });
        });
    });
  };

  const restartServer = async (serverId: string): Promise<void> => {
    const entry = entryOf(serverId);
    if (options.profile !== "isolated" && embedded.has(serverId)) return;
    const peer = processes.get(serverId);
    if (peer !== undefined) {
      restarting.add(serverId);
      try {
        peer.proc.kill(15);
        const exited = await Promise.race([peer.proc.exited.then(() => true), sleepMs(2_000).then(() => false)]);
        if (!exited) {
          peer.proc.kill(9);
          await Promise.race([peer.proc.exited.then(() => true), sleepMs(2_000).then(() => false)]);
        }
      } finally {
        restarting.delete(serverId);
      }
    }
    entries.set(serverId, { ...entryOf(serverId), restartAttempts: 0 });
    await spawnServer(entry.config);
    const deadline = now() + 10_000;
    for (;;) {
      const health = await healthOf(entryOf(serverId));
      if (health.ok && health.status !== "down") return;
      if (now() >= deadline) throw upstreamError(`server ${serverId} did not become healthy after restart; is capcli up?`);
      await sleepMs(50);
    }
  };

  const start = async (): Promise<void> => {
    stopped = false;
    ensurePrivateSocketDir(`${options.stateDir}/private`);
    ensurePrivateSocketDir(serversRoot);
    for (const entry of entries.values()) assertDataDirContained(entry.config);
    listener = await serveIpcSocket(kernelSocketPath, handleFrame);
    for (const entry of entries.values()) {
      if (options.profile === "isolated" || !embedded.has(entry.config.id)) await spawnServer(entry.config);
    }
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    for (const [id, peer] of processes) {
      peer.proc.kill(15);
      const exited = await Promise.race([peer.proc.exited.then(() => true), sleepMs(2_000).then(() => false)]);
      if (!exited) peer.proc.kill(9);
      peer.cleanup();
      entries.set(id, markServerDownCore(entryOf(id)));
    }
    processes.clear();
    tokens.clear();
    if (listener !== null) {
      await listener.stop(true);
      listener = null;
    }
  };

  return {
    handle,
    handleFrame,
    registerEmbedded: (serverId, handler) => {
      if (options.profile === "isolated")
        throw contractError(`registerEmbedded(${serverId}) is embedded-only; profile isolated spawns a peer process for every server`);
      embedded.set(serverId, handler);
      const entry = entries.get(serverId);
      if (entry !== undefined) entries.set(serverId, markServerRegisteredCore(entry, undefined, now()));
    },
    start,
    stop,
    servers: () => [...entries.values()],
    kernelSocketPath,
    queryRoute,
    health,
    repair,
    peerRequest: (serverId, method, params) => peerRequest(entryOf(serverId).config, method, params),
    restartServer,
  };
}
