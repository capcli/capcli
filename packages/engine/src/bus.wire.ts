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
  createCapcliError,
  decodeIpcFrames,
  decodeIpcRequestFrame,
  encodeIpcFrame,
  isJcsObject,
  queryRouteRequestOfParamsCore,
  serverHealthOfRawCore,
  stripUndefined,
  toJcsValue,
  unknownArrayOf,
} from "@capcli/protocol";
import {
  type SpawnedProcess,
  ensureDir,
  ensurePrivateSocketDir,
  ipcSocketRequest,
  lstat,
  pathExists,
  prepareServerSpawn,
  randomBytes,
  readBytesFile,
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
  restartBackoffMsCore,
  rightsForServerKindCore,
} from "./bus.core.js";
import type { EngineHandleOptions } from "./driver.types.js";
import { handleLogSnapshot, handleLogTail } from "./log.wire.js";
import { claimOutboxLeases, settleOutboxFromServer } from "./outbox.wire.js";
import { readRuntimeMeta } from "./store-meta.repo.js";
import type { EngineStore, ServerEntry } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";

/**
 * Kernel IPC broker + server supervisor (single owner).
 *
 * One framed-JSON protocol for every peer: default servers (io, sql_view,
 * gov, surface) and polyglot view providers are equal citizens. Embedded
 * peers register an in-proc handler; isolated/bin peers are spawned under
 * prepareServerSpawn with a per-boot CAPCLI_CHAN_TOKEN, listen on
 * CAPCLI_CHAN_SOCKET (`<state>/private/servers/<id>/chan.sock`), and connect
 * back to CAPCLI_KERNEL_SOCKET (`<state>/private/bus.sock`) for
 * log/outbox/register/webhook.admit calls. `data_dir` is the state-relative
 * `private/servers/<id>` (nested segments allowed) resolving inside state.
 */

export interface KernelBusOptions {
  readonly stateDir: string;
  readonly profile: IsolationProfile;
  readonly servers: readonly ServerConfig[];
  /** Governance cutover seam; default swaps an already-applied bundle pointer. */
  readonly onBundleSwap?: ((req: BundleSwapRequest) => Promise<BundleSwapResponse>) | undefined;
  /** WAL mirror flush awaited before at_most_once outbox claims. */
  readonly flushMirror?: (() => Promise<void>) | undefined;
  /** Embedded io-server vault handlers (vault.scan/secret_set/reload). */
  readonly vaultHandler?: ((method: IpcMethod, params: JcsObject) => Promise<JcsValue>) | undefined;
  /** Command for a bin-less default server (e.g. multi-call `capcli __svc io`). */
  readonly defaultServerCmd?: ((server: ServerConfig) => readonly string[] | null) | undefined;
  readonly extraEnv?: Readonly<Record<string, string>> | undefined;
  /** Surface bus token (bus.token file); callers presenting it hold surface rights. */
  readonly busToken?: string | undefined;
  /** Surface composition override; return undefined to fall through to kernel handlers. */
  readonly methodOverride?: ((method: IpcMethod, params: JcsObject) => Promise<JcsValue | undefined>) | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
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
  /** Raw framed request to one peer chan socket (per-spawn token applied). */
  readonly peerRequest: (serverId: string, method: IpcMethod, params: JcsObject) => Promise<JcsValue>;
}

const healthStatusOf = (raw: JcsObject): "up" | "degraded" | "rebuilding" => {
  if (raw["rebuilding"] === true) return "rebuilding";
  return raw["degraded"] === true ? "degraded" : "up";
};

const upstreamError = (remedy: string): Error =>
  createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy, culprit: "engine", retryable: true });

const strParam = (params: JcsObject, key: string): string => (typeof params[key] === "string" ? params[key] : "");
const optStrParam = (params: JcsObject, key: string): string | undefined => (typeof params[key] === "string" ? params[key] : undefined);
const numParam = (params: JcsObject, key: string, fallback: number): number => (typeof params[key] === "number" ? params[key] : fallback);
const optNumParam = (params: JcsObject, key: string): number | undefined => (typeof params[key] === "number" ? params[key] : undefined);
const strArrayParam = (params: JcsObject, key: string): readonly string[] | undefined => {
  const raw: unknown = params[key];
  return Array.isArray(raw) ? unknownArrayOf(params[key]).filter((v): v is string => typeof v === "string") : undefined;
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
  const raw = strArrayParam(params, "outcomes");
  return raw === undefined ? undefined : JOURNAL_OUTCOMES.filter((outcome) => raw.includes(outcome));
};

const metaTagsOf = (raw: JcsValue | undefined): Readonly<Record<string, string | number | boolean>> | undefined => {
  if (!isJcsObject(raw)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") out[key] = value;
  }
  return out;
};

interface PeerProcess {
  readonly proc: SpawnedProcess;
  readonly token: string;
  readonly cleanup: () => void;
}

export function createKernelBus(store: EngineStore, options: KernelBusOptions): KernelBus {
  const now = options.nowMs ?? runtimeNowMs;
  const timeoutMs = options.requestTimeoutMs ?? 10_000;
  const entries = new Map<string, ServerEntry>();
  const embedded = new Map<string, EmbeddedServerHandler>();
  const processes = new Map<string, PeerProcess>();
  const tokens = new Map<string, string>();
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
    if (byId !== undefined) return byId;
    for (const entry of entries.values()) {
      if (entry.views.includes(`${provider}.${view}`) || entry.views.includes(view)) return entry;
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

  /** One framed request to a peer chan socket; any transport fault is E_IO_UPSTREAM. */
  const peerRequest = async (server: ServerConfig, method: IpcMethod, params: JcsObject): Promise<JcsValue> => {
    const handler = embedded.get(server.id);
    if (handler !== undefined) {
      try {
        return await handler(method, params);
      } catch (err) {
        if (err instanceof CapcliDomainError) throw err;
        throw upstreamError(`server ${server.id} ${method} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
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
    if (options.vaultHandler !== undefined) return options.vaultHandler(method, params);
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
    const raw = await peerRequest(entry.config, "query.route", stripUndefined({ ...propagated }));
    if (!isJcsObject(raw)) throw upstreamError(`server ${entry.config.id} query.route returned a non-object result`);
    const items = raw["items"];
    const pagination = raw["pagination"];
    if (!Array.isArray(items) || !isJcsObject(pagination) || typeof raw["read_epoch"] !== "number")
      throw upstreamError(`server ${entry.config.id} query.route returned a malformed result`);
    const result: QueryRouteResult = {
      items: unknownArrayOf(raw["items"]).filter(isJcsObject),
      pagination: {
        has_more: pagination["has_more"] === true,
        next_cursor: typeof pagination["next_cursor"] === "string" ? pagination["next_cursor"] : null,
      },
      read_epoch: raw["read_epoch"],
      ...(raw["stale_snapshot"] === true ? { stale_snapshot: true } : {}),
      ...(raw["degraded"] === true ? { degraded: true } : {}),
      ...(typeof raw["quarantined_count"] === "number" ? { quarantined_count: raw["quarantined_count"] } : {}),
      taint: raw["taint"] === "untrusted" ? "untrusted" : "clean",
    };
    return checkQueryResultCore(propagated, result);
  };

  const healthOf = async (entry: ServerEntry): Promise<ServerHealth> => {
    const kernelSeq = readRuntimeMeta(store).commit_seq;
    try {
      const raw = await peerRequest(entry.config, "health", { server_id: entry.config.id });
      if (!isJcsObject(raw)) throw upstreamError(`server ${entry.config.id} health malformed`);
      const highWater = typeof raw["high_water_commit_seq"] === "number" ? raw["high_water_commit_seq"] : 0;
      const health: ServerHealth = {
        ...serverHealthOfRawCore(entry.config.id, raw),
        status: healthStatusOf(raw),
        lag_commit_seq: Math.max(0, kernelSeq - highWater),
      };
      entries.set(entry.config.id, { ...entryOf(entry.config.id), status: health.status ?? "up", health });
      return health;
    } catch {
      const health: ServerHealth = {
        id: entry.config.id,
        status: "down",
        ok: false,
        high_water_commit_seq: entry.health?.high_water_commit_seq ?? 0,
        lag_commit_seq: Math.max(0, kernelSeq - (entry.health?.high_water_commit_seq ?? 0)),
        degraded: true,
      };
      entries.set(entry.config.id, { ...markServerDownCore(entryOf(entry.config.id)), health });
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
    const cellTypes = strArrayParam(params, "cell_types");
    const scopeKeys = strArrayParam(params, "scope_keys");
    const metaTags = metaTagsOf(params["meta_tags"]);
    return toJcsValue(
      handleLogSnapshot(store, {
        mode: params["mode"] === "history" ? "history" : "state",
        ...(cellTypes !== undefined ? { cell_types: cellTypes } : {}),
        ...(scopeKeys !== undefined ? { scope_keys: scopeKeys } : {}),
        ...(metaTags !== undefined ? { meta_tags: metaTags } : {}),
      }),
    );
  };

  const logTail = (params: JcsObject): JcsValue => {
    const cellTypes = strArrayParam(params, "cell_types");
    const scopeKeys = strArrayParam(params, "scope_keys");
    const outcomes = outcomesParam(params);
    const metaTags = metaTagsOf(params["meta_tags"]);
    return toJcsValue(
      handleLogTail(store, {
        after_seq: numParam(params, "after_seq", 0),
        limit: numParam(params, "limit", 100),
        mode: params["mode"] === "history" ? "history" : "state",
        ...(cellTypes !== undefined ? { cell_types: cellTypes } : {}),
        ...(scopeKeys !== undefined ? { scope_keys: scopeKeys } : {}),
        ...(outcomes !== undefined ? { outcomes } : {}),
        ...(metaTags !== undefined ? { meta_tags: metaTags } : {}),
      }),
    );
  };

  const outboxClaim = async (params: JcsObject): Promise<JcsValue> => {
    const req: OutboxClaimRequest = {
      resource_ids: strArrayParam(params, "resource_ids") ?? [],
      limit: numParam(params, "limit", 1),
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
    const httpStatus = optNumParam(replyRaw, "http_status");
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
    const httpStatus = optNumParam(params, "http_status");
    const errorCode = optStrParam(params, "error_code");
    const nextDeliverAt = optNumParam(params, "next_deliver_at");
    const replyPayload = replyPayloadOf(params);
    const settled = settleOutboxFromServer(
      store,
      {
        io_id: strParam(params, "io_id"),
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
      bundle_sha256: strParam(params, "bundle_sha256"),
      direction: params["direction"] === "rollback" ? "rollback" : "forward",
      schema_hash: strParam(params, "schema_hash"),
    };
    return toJcsValue(
      options.onBundleSwap !== undefined ? await options.onBundleSwap(req) : await defaultBundleSwap(store, entries, now, req),
    );
  };

  const serverRegister = (params: JcsObject): JcsValue => {
    const reqId = strParam(params, "id");
    const reqKind = strParam(params, "kind");
    const entry = entryOf(reqId);
    if (entry.config.kind !== reqKind)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `server ${reqId} registered kind ${reqKind} != configured ${entry.config.kind}`,
        culprit: "caller",
      });
    entries.set(reqId, markServerRegisteredCore(entry, strArrayParam(params, "views"), now()));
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
    health: async (params) => toJcsValue(await health(optStrParam(params, "server_id"))),
    repair: async (params) =>
      toJcsValue(
        await repair({ provider: strParam(params, "provider"), ...(params["drop_poison"] === true ? { drop_poison: true } : {}) }),
      ),
    "vault.scan": (params) => vaultMethod("vault.scan", params),
    "vault.secret_set": (params) => vaultMethod("vault.secret_set", params),
    "vault.reload": (params) => vaultMethod("vault.reload", params),
    "webhook.admit": (params) => webhookAdmitMethod(store, params, engineOptions, now),
  };

  const handle = async (method: IpcMethod, params: JcsObject, ctx: BusCallerContext = {}): Promise<JcsValue> => {
    const rights =
      ctx.rights ??
      (ctx.serverId !== undefined && entries.has(ctx.serverId) ? rightsForServerKindCore(entryOf(ctx.serverId).config.kind) : ["*"]);
    assertBusRightCore(rights, method, params);
    if (options.methodOverride !== undefined) {
      const overridden = await options.methodOverride(method, params);
      if (overridden !== undefined) return overridden;
    }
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

  const verifyBinSha = (server: ServerConfig): void => {
    if (server.bin === undefined) return;
    if (!pathExists(server.bin)) throw upstreamError(`server ${server.id} bin not found: ${server.bin}`);
    if (server.bin_sha256 !== undefined) {
      const actual = sha256Bytes(readBytesFile(server.bin));
      if (actual !== server.bin_sha256)
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `server ${server.id} bin_sha256 mismatch: configured ${server.bin_sha256}, actual ${actual}`,
          culprit: "caller",
        });
    }
  };

  const spawnServer = async (server: ServerConfig): Promise<void> => {
    if (stopped) return;
    const cmd = server.bin !== undefined ? [server.bin] : (options.defaultServerCmd?.(server) ?? null);
    if (cmd === null) return;
    verifyBinSha(server);
    const dataDir = assertDataDirContained(server);
    const token = [...randomBytes(32)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const plan = await prepareServerSpawn({
      profile: options.profile,
      serverId: server.id,
      cmd,
      cwd: dataDir,
      dataDir,
      socketPaths: [chanSocketOf(server), kernelSocketPath],
      env: {
        ...(options.extraEnv ?? {}),
        CAPCLI_CHAN_SOCKET: chanSocketOf(server),
        CAPCLI_CHAN_TOKEN: token,
        CAPCLI_SERVER_DATA_DIR: dataDir,
        CAPCLI_KERNEL_SOCKET: kernelSocketPath,
        CAPCLI_STATE_DIR: options.stateDir,
        CAPCLI_SERVER_ID: server.id,
      },
    });
    const proc = spawnProcess({ cmd: plan.cmd, cwd: plan.cwd, env: plan.env });
    processes.set(server.id, { proc, token, cleanup: plan.cleanup });
    tokens.set(token, server.id);
    void proc.exited.then((code) => {
      const current = processes.get(server.id);
      if (current?.proc !== proc) return;
      processes.delete(server.id);
      tokens.delete(token);
      plan.cleanup();
      const entry = entryOf(server.id);
      entries.set(server.id, markServerDownCore(entry));
      stderrLog("server_exited", { server: server.id, code });
      if (stopped) return;
      const attempts = entry.restartAttempts + 1;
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

  const start = async (): Promise<void> => {
    stopped = false;
    ensurePrivateSocketDir(`${options.stateDir}/private`);
    ensurePrivateSocketDir(serversRoot);
    for (const entry of entries.values()) assertDataDirContained(entry.config);
    listener = await serveIpcSocket(kernelSocketPath, handleFrame);
    for (const entry of entries.values()) {
      if (!embedded.has(entry.config.id)) await spawnServer(entry.config);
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
  };
}
