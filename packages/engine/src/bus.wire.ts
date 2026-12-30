import {
  type BundleSwapRequest,
  type BundleSwapResponse,
  CapcliDomainError,
  DIAGNOSTIC_CODES,
  DiagCode,
  type DiagnosticCode,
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
  contractError,
  contractFail,
  createCapcliError,
  decodeIpcFrames,
  decodeIpcRequestFrame,
  decodeUtf8Lossy,
  encodeIpcFrame,
  isJcsObject,
  optField,
  optNum,
  optStr,
  optStrArr,
  queryRouteRequestOfParamsCore,
  registeredViewKeyCore,
  reqStr,
  serverHealthOfRawCore,
  stripUndefined,
  toJcsValue,
  unknownArrayOf,
  utf8Bytes,
} from "@capcli/protocol";
import {
  SOCKET_PATH_MAX_BYTES,
  type SpawnedProcess,
  currentExecPath,
  currentPlatform,
  ensureDir,
  ensurePrivateSocketDir,
  ipcSocketRequest,
  lstat,
  prepareServerSpawn,
  randomBytes,
  readEnvVar,
  readFileBytes,
  readOptionalTextFile,
  nowMs as runtimeNowMs,
  serveIpcSocket,
  sha256Bytes,
  sleepMs,
  spawnProcess,
  stderrLog,
  timingSafeTokenEq,
  writeAtomicBytes,
} from "@capcli/runtime";
import { defaultBundleSwap, webhookAdmitMethod } from "./bus-admin.wire.js";
import { assertSocketPathFitsCore, busSocketPath, busTokenPath, chanSocketPath } from "./bus.core.js";
import {
  assertBusRightCore,
  checkQueryResultCore,
  hasOutboxClaimRightCore,
  initialServerEntryCore,
  markServerDownCore,
  markServerRegisteredCore,
  propagateMinCommitSeqCore,
  restartBackoffMsCore,
  rightsForServerKindCore,
} from "./bus.core.js";
import type { EngineHandleOptions, MirrorBinding } from "./driver.types.js";
import { errMessageCore, ipcErrorPayloadCore, upstreamErrorCore } from "./fault.core.js";
import { handleLogSnapshot, handleLogTail } from "./log.wire.js";
import { shipMirrorForWrite } from "./mirror.wire.js";
import { authorizeOutbox, claimOutboxLeases, completeOutboxRequest } from "./outbox.wire.js";
import {
  type ServerBinCmdInput,
  type ServerBinStat,
  assertServerDataDirCore,
  envForServerKind,
  serverBinCmdCore,
  serverBinPathCore,
  serverDataDirCore,
  spawnPolicyForServerKind,
} from "./server-policy.core.js";
import type { EngineStore, ServerEntry } from "./store.types.js";
import { readActiveRegistry, readStoreCommitSeq } from "./store.wire.js";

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
  readonly mirror?: MirrorBinding | undefined;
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
  readonly health: (serverId?: string) => Promise<ServerHealth>;
  readonly repair: (req: RepairRequest) => Promise<RepairResponse>;
  readonly peerRequest: (serverId: string, method: IpcMethod, params: JcsObject) => Promise<JcsValue>;
  readonly restartServer: (serverId: string) => Promise<void>;
}

export function verifyServerBinSha(server: ServerConfig, binPath: string): void {
  if (server.bin_sha256 === undefined) return;
  const actual = sha256Bytes(readFileBytes(binPath, { noFollow: false }));
  if (!timingSafeTokenEq(actual, server.bin_sha256.toLowerCase()))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `server ${server.id} bin_sha256 mismatch: configured ${server.bin_sha256}, actual ${actual}`,
      culprit: "caller",
    });
}

export function readBusToken(stateDir: string): string | undefined {
  const raw = readOptionalTextFile(busTokenPath(stateDir))?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

export function writeBusToken(stateDir: string, token: string): void {
  writeAtomicBytes(busTokenPath(stateDir), utf8Bytes(`${token}\n`), { mode: 0o600, dirMode: 0o700 });
}

const healthStatusOf = (raw: JcsObject): "up" | "degraded" | "rebuilding" => {
  if (raw["rebuilding"] === true) return "rebuilding";
  return raw["degraded"] === true || raw["ok"] === false ? "degraded" : "up";
};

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
  const values = optStrArr(params, "outcomes");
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

export function resolveServerBinCmd(
  binPath: string,
  selfExe?: string,
  opts?: Partial<Pick<ServerBinCmdInput, "platform" | "serverId" | "stat">>,
): readonly string[] {
  return serverBinCmdCore({
    binPath,
    selfExe: selfExe ?? currentExecPath(),
    platform: opts?.platform ?? currentPlatform(),
    comspec: readEnvVar("COMSPEC"),
    ...(opts?.serverId !== undefined ? { serverId: opts.serverId } : {}),
    ...(opts?.stat !== undefined ? { stat: opts.stat } : {}),
  });
}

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
  const kernelSocketPath = busSocketPath(options.stateDir);
  const dataDirOf = (server: ServerConfig): string => serverDataDirCore(options.stateDir, server);
  const chanSocketOf = (server: ServerConfig): string => chanSocketPath(options.stateDir, server.id);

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
    if (entry === undefined) throw upstreamErrorCore(`unknown server ${serverId}`);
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
    throw upstreamErrorCore(`no view server registered for provider ${provider}`);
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

  const guardPeerCall = async <T>(describe: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof CapcliDomainError) throw err;
      throw upstreamErrorCore(`${describe}: ${errMessageCore(err)}`);
    }
  };

  const embeddedRequest = (server: ServerConfig, handler: EmbeddedServerHandler, method: IpcMethod, params: JcsObject): Promise<JcsValue> =>
    guardPeerCall(`server ${server.id} ${method} failed`, () => handler(method, params));

  const peerRequest = async (server: ServerConfig, method: IpcMethod, params: JcsObject): Promise<JcsValue> => {
    const handler = options.profile === "isolated" ? undefined : embedded.get(server.id);
    if (handler !== undefined) return embeddedRequest(server, handler, method, params);
    if (server.kind === "sink") throw upstreamErrorCore(`server ${server.id} kind sink has no listening channel socket`);
    const peer = processes.get(server.id);
    nextFrameId += 1;
    const frame = encodeIpcFrame({
      id: String(nextFrameId),
      method,
      ...(peer !== undefined ? { token: peer.token } : {}),
      params,
    });
    const raw = await guardPeerCall(`server ${server.id} unreachable`, () => ipcSocketRequest(chanSocketOf(server), frame, timeoutMs));
    const value = decodeIpcFrames(raw).values[0];
    if (!isJcsObject(value)) throw upstreamErrorCore(`server ${server.id} returned a non-object frame`);
    if (value["ok"] === true) return value["result"] ?? null;
    throw peerError(server, method, value["error"]);
  };

  const vaultMethod = async (method: IpcMethod, params: JcsObject): Promise<JcsValue> => {
    if (options.profile !== "isolated" && options.vaultHandler !== undefined) return options.vaultHandler(method, params);
    const io = [...entries.values()].find((entry) => entry.config.kind === "io");
    if (io === undefined) throw upstreamErrorCore("no io-server registered for vault operation");
    return peerRequest(io.config, method, params);
  };

  const mirrorState = options.mirror === undefined ? undefined : { lease: options.mirror.lease };
  const busMirror: MirrorBinding | undefined =
    options.mirror === undefined || mirrorState === undefined
      ? undefined
      : {
          config: options.mirror.config,
          s3: options.mirror.s3,
          get lease() {
            return mirrorState.lease;
          },
          onLease: (lease) => {
            mirrorState.lease = lease;
            options.mirror?.onLease?.(lease);
          },
        };
  const engineOptions: EngineHandleOptions = {
    ...(busMirror !== undefined ? { mirror: busMirror } : {}),
    vaultScan: async (text) => {
      const raw = await vaultMethod("vault.scan", { text });
      const obj = isJcsObject(raw) ? raw : {};
      return {
        leaked: obj["leaked"] === true,
        ...(typeof obj["redacted"] === "string" ? { redacted: obj["redacted"] } : {}),
        ...(obj["confidence"] === "high" || obj["confidence"] === "low" ? { confidence: obj["confidence"] } : {}),
        ...(typeof obj["kind"] === "string" ? { kind: obj["kind"] } : {}),
      };
    },
  };

  const queryRoute = async (req: QueryRouteRequest): Promise<QueryRouteResult> => {
    const entry = findProvider(req.provider, req.view);
    const propagated = propagateMinCommitSeqCore(req, entry.config, readStoreCommitSeq(store));
    const raw = await peerRequest(
      entry.config,
      "query.route",
      stripUndefined({ ...propagated, ...(propagated.def !== undefined ? { def: toJcsValue(propagated.def) } : {}) }),
    );
    return checkQueryResultCore(propagated, queryResultOf(raw, entry.config.id));
  };

  const itemsRawOf = (raw: JcsObject): JcsValue => raw["items"] ?? null;

  const queryResultOf = (raw: JcsValue, serverId: string): QueryRouteResult => {
    if (!isJcsObject(raw)) throw upstreamErrorCore(`server ${serverId} query.route returned a non-object result`);
    const pagination = raw["pagination"];
    if (!Array.isArray(raw["items"]) || !isJcsObject(pagination) || typeof raw["read_epoch"] !== "number")
      throw upstreamErrorCore(`server ${serverId} query.route returned a malformed result`);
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
    const kernelSeq = readStoreCommitSeq(store);
    const current = entryOf(entry.config.id);
    if (current.config.kind === "sink") return sinkHealthOf(current, kernelSeq);
    try {
      const raw = await peerRequest(current.config, "health", { server_id: current.config.id });
      if (!isJcsObject(raw)) throw upstreamErrorCore(`server ${current.config.id} health malformed`);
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

  const health = async (serverId?: string): Promise<ServerHealth> => {
    if (serverId !== undefined) return healthOf(entryOf(serverId));
    const all = await Promise.all([...entries.values()].map(healthOf));
    return {
      ok: all.every((h) => h.ok),
      status: all.some((h) => h.status === "down") ? "degraded" : "up",
      high_water_commit_seq: readStoreCommitSeq(store),
      lag_commit_seq: all.reduce((max, h) => Math.max(max, h.lag_commit_seq ?? 0), 0),
      quarantined_count: all.reduce((sum, h) => sum + (h.quarantined_count ?? 0), 0),
      degraded: all.some((h) => h.degraded === true || h.status === "down"),
    };
  };

  const repair = async (req: RepairRequest): Promise<RepairResponse> => {
    const entry = findProvider(req.provider, "");
    const raw = await peerRequest(entry.config, "repair", stripUndefined({ ...req }));
    if (!isJcsObject(raw)) throw upstreamErrorCore(`server ${entry.config.id} repair returned a non-object result`);
    return {
      rebuilt: raw["rebuilt"] === true,
      high_water_commit_seq: typeof raw["high_water_commit_seq"] === "number" ? raw["high_water_commit_seq"] : 0,
      quarantined_count: typeof raw["quarantined_count"] === "number" ? raw["quarantined_count"] : 0,
    };
  };

  const logFilterParams = (params: JcsObject) => {
    const cellTypes = optStrArr(params, "cell_types");
    const scopeKeys = optStrArr(params, "scope_keys");
    const metaTags = metaTagsOf(params["meta_tags"]);
    return {
      ...(cellTypes !== undefined ? { cell_types: cellTypes } : {}),
      ...(scopeKeys !== undefined ? { scope_keys: scopeKeys } : {}),
      ...(metaTags !== undefined ? { meta_tags: metaTags } : {}),
    };
  };

  const logSnapshot = (params: JcsObject): JcsValue => {
    const limit = optNum(params, "limit");
    const afterKey = optStr(params, "after_key");
    const maxTaintRaw = optStr(params, "max_taint");
    if (maxTaintRaw !== undefined && maxTaintRaw !== "clean" && maxTaintRaw !== "untrusted")
      throw contractError(`log.snapshot max_taint ${JSON.stringify(maxTaintRaw)} must be clean or untrusted`);
    const maxTaint = maxTaintRaw;
    return toJcsValue(
      handleLogSnapshot(store, {
        mode: logModeOf(params),
        ...logFilterParams(params),
        ...optField("limit", limit),
        ...optField("after_key", afterKey),
        ...optField<"max_taint", "clean" | "untrusted">("max_taint", maxTaint),
      }),
    );
  };

  const logTail = (params: JcsObject): JcsValue => {
    const outcomes = outcomesParam(params);
    return toJcsValue(
      handleLogTail(store, {
        after_seq: optNum(params, "after_seq") ?? 0,
        limit: optNum(params, "limit") ?? 100,
        mode: logModeOf(params),
        ...logFilterParams(params),
        ...(outcomes !== undefined ? { outcomes } : {}),
      }),
    );
  };

  const outboxClaim = async (params: JcsObject): Promise<JcsValue> => {
    const req: OutboxClaimRequest = {
      resource_ids: optStrArr(params, "resource_ids") ?? [],
      limit: optNum(params, "limit") ?? 1,
    };
    const registry = readActiveRegistry(store);
    const flushMirror =
      options.flushMirror ??
      (busMirror !== undefined
        ? async (): Promise<void> => {
            await shipMirrorForWrite(store, busMirror, now());
          }
        : undefined);
    const leases = await claimOutboxLeases(store, req.resource_ids, req.limit, now(), {
      ...(flushMirror !== undefined ? { flushMirror } : {}),
      deliveryOf: (resourceId, op) => registry?.resources[resourceId]?.operations[op]?.delivery,
      rateLimitOf: (resourceId) => registry?.resources[resourceId]?.http.rate_limit,
    });
    return toJcsValue({ leases });
  };

  const outboxComplete = async (params: JcsObject): Promise<JcsValue> =>
    completeOutboxRequest(store, params, {
      mirror: busMirror,
      nowMs: now(),
      ...(options.flushMirror !== undefined ? { flushMirror: options.flushMirror } : {}),
    });

  const bundleSwap = async (params: JcsObject): Promise<JcsValue> => {
    const req: BundleSwapRequest = {
      bundle_sha256: reqStr(params, "bundle_sha256"),
      direction: params["direction"] === "rollback" ? "rollback" : "forward",
      schema_hash: reqStr(params, "schema_hash"),
    };
    return toJcsValue(
      options.onBundleSwap !== undefined ? await options.onBundleSwap(req) : await defaultBundleSwap(store, entries, now, req, busMirror),
    );
  };

  const serverRegister = (params: JcsObject): JcsValue => {
    const reqId = reqStr(params, "id");
    const reqKind = reqStr(params, "kind");
    const entry = entryOf(reqId);
    if (entry.config.kind !== reqKind)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `server ${reqId} registered kind ${reqKind} != configured ${entry.config.kind}`,
        culprit: "caller",
      });
    const views = optStrArr(params, "views");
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
    const res: ServerRegisterResponse = { registered: true, commit_seq: readStoreCommitSeq(store) };
    return toJcsValue(res);
  };

  const queryRouteMethod = async (params: JcsObject): Promise<JcsValue> =>
    toJcsValue(await queryRoute(queryRouteRequestOfParamsCore(params)));

  type MethodHandler = (params: JcsObject, rights: readonly string[]) => Promise<JcsValue>;
  const handlers: Readonly<Record<IpcMethod, MethodHandler>> = {
    "log.snapshot": async (params) => logSnapshot(params),
    "log.tail": async (params) => logTail(params),
    "outbox.claim": outboxClaim,
    "outbox.complete": outboxComplete,
    "outbox.authorize": async (params, rights) => {
      const result = authorizeOutbox(store, reqStr(params, "io_id"), now());
      if (result.resource_id !== null && !hasOutboxClaimRightCore(rights, result.resource_id))
        throw createCapcliError({
          code: DiagCode.E_PERMISSION_DENIED,
          remedy: `bus caller missing right outbox:claim:${result.resource_id}`,
          culprit: "caller",
        });
      return toJcsValue({
        authorized: result.authorized,
        ...(result.error_code !== undefined ? { error_code: result.error_code } : {}),
      });
    },
    "bundle.swap": bundleSwap,
    "server.register": async (params) => serverRegister(params),
    "query.route": queryRouteMethod,
    health: async (params) => toJcsValue(await health(optStr(params, "server_id"))),
    repair: async (params) =>
      toJcsValue(await repair({ provider: reqStr(params, "provider"), ...(params["drop_poison"] === true ? { drop_poison: true } : {}) })),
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
    return handlers[method](params, rights);
  };

  const callerContextOf = (request: IpcRequestFrame): BusCallerContext => {
    if (request.token === undefined) {
      if (options.busToken !== undefined || tokens.size > 0)
        throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "ipc channel token required", culprit: "caller" });
      return {};
    }
    const busMatch = options.busToken !== undefined && timingSafeTokenEq(options.busToken, request.token);
    let owner: string | undefined;
    for (const [token, serverId] of tokens) {
      if (timingSafeTokenEq(token, request.token)) owner = serverId;
    }
    if (busMatch) return { rights: ["*"] };
    if (owner !== undefined) return { serverId: owner };
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "ipc channel token mismatch", culprit: "caller" });
  };

  const handleFrame = async (frame: Uint8Array): Promise<Uint8Array> => {
    let id = "";
    let response: JcsValue;
    try {
      const decoded = decodeIpcFrames(frame);
      const value = decoded.values[0];
      if (value === undefined || decoded.rest.byteLength > 0) contractFail("ipc transport must carry exactly one frame");
      const request: IpcRequestFrame = decodeIpcRequestFrame(value);
      id = request.id;
      response = { id, ok: true, result: await handle(request.method, request.params, callerContextOf(request)) };
    } catch (err) {
      response = { id, ok: false, error: ipcErrorPayloadCore(err) };
    }
    return encodeIpcFrame(response);
  };

  const statBin = (server: ServerConfig, binPath: string): ServerBinStat => {
    if ((options.profile === "isolated" || server.kind === "view" || server.kind === "sink") && server.bin_sha256 === undefined)
      throw contractError(`server ${server.id} bin requires bin_sha256 under profile isolated and for kind view|sink`);
    let stat: ReturnType<typeof lstat>;
    try {
      stat = lstat(binPath);
    } catch {
      throw upstreamErrorCore(`server ${server.id} bin not found: ${binPath}`);
    }
    if (stat.isSymbolicLink || !stat.isFile) throw contractError(`server ${server.id} bin must be a regular non-symlink file: ${binPath}`);
    return stat;
  };

  const resolveSpawnCmd = (server: ServerConfig, binPath: string | null, stat: ServerBinStat | null): readonly string[] | null => {
    if (binPath === null || stat === null) return null;
    return resolveServerBinCmd(binPath, options.selfExe, { serverId: server.id, stat });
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

  const prepareSpawnPlan = async (server: ServerConfig, cmd: readonly string[], dataDir: string, token: string) => {
    const policy = spawnPolicyForServerKind(server.kind, options.stateDir, server.id);
    return prepareServerSpawn({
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
  };

  const spawnServer = async (server: ServerConfig): Promise<void> => {
    if (stopped) return;
    const fromDefault = options.defaultServerCmd?.(server) ?? null;
    const binPath = fromDefault !== null ? null : serverBinPathCore(options.stateDir, server);
    const stat = binPath === null ? null : statBin(server, binPath);
    const cmd = fromDefault ?? resolveSpawnCmd(server, binPath, stat);
    if (cmd === null) return;
    if (binPath !== null) verifyServerBinSha(server, binPath);
    const dataDir = assertDataDirContained(server);
    const token = [...randomBytes(32)].map((b) => b.toString(16).padStart(2, "0")).join("");
    ensureServerDirs(server);
    const plan = await prepareSpawnPlan(server, cmd, dataDir, token);
    const proc = spawnProcess({ cmd: plan.cmd, cwd: plan.cwd, env: plan.env });
    const outputTail = { text: "" };
    const drain = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
      try {
        for await (const chunk of stream) outputTail.text = (outputTail.text + decodeUtf8Lossy(chunk)).slice(-4096);
      } catch {
        return;
      }
    };
    void drain(proc.stdout);
    void drain(proc.stderr);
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
      stderrLog("server_exited", {
        server: server.id,
        code,
        ...(outputTail.text.trim().length > 0 ? { output_tail: outputTail.text.trim().slice(-1024) } : {}),
      });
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
          stderrLog("server_respawn_failed", { server: server.id, error: errMessageCore(err) });
        });
    });
  };

  const killPeer = async (peer: PeerProcess, waitAfterKill: boolean): Promise<void> => {
    peer.proc.kill(15);
    const exited = await Promise.race([peer.proc.exited.then(() => true), sleepMs(2_000).then(() => false)]);
    if (exited) return;
    peer.proc.kill(9);
    if (waitAfterKill) await Promise.race([peer.proc.exited.then(() => true), sleepMs(2_000).then(() => false)]);
  };

  const restartServer = async (serverId: string): Promise<void> => {
    const entry = entryOf(serverId);
    if (options.profile !== "isolated" && embedded.has(serverId)) return;
    const peer = processes.get(serverId);
    if (peer !== undefined) {
      restarting.add(serverId);
      try {
        await killPeer(peer, true);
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
      if (now() >= deadline) throw upstreamErrorCore(`server ${serverId} did not become healthy after restart; is capcli up?`);
      await sleepMs(50);
    }
  };

  const start = async (): Promise<void> => {
    stopped = false;
    assertSocketPathFitsCore(kernelSocketPath, SOCKET_PATH_MAX_BYTES);
    for (const entry of entries.values()) {
      if (entry.config.kind !== "sink") assertSocketPathFitsCore(chanSocketOf(entry.config), SOCKET_PATH_MAX_BYTES);
    }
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
      await killPeer(peer, false);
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
