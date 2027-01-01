import {
  CapcliDomainError,
  DIAGNOSTIC_CODES,
  DiagCode,
  type DiagnosticCode,
  type IpcMethod,
  type IpcRequestMap,
  type IpcResponseMap,
  type IsolationProfile,
  type JcsValue,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairRequest,
  type RepairResponse,
  SOCKET_PATH_MAX_BYTES,
  type ServerConfig,
  type ServerHealth,
  contractError,
  createCapcliError,
  decodeIpcFrames,
  decodeUtf8Lossy,
  encodeIpcFrame,
  errorMessageOfCore,
  ioUpstreamRetryableError,
  isJcsObject,
  registeredViewKeyCore,
  toJcsValue,
} from "@capcli/protocol";
import {
  type SpawnedProcess,
  ensureDir,
  ensurePrivateSocketDir,
  ipcSocketRequest,
  lstat,
  nowMs,
  prepareServerSpawn,
  randomBytes,
  serveIpcSocket,
  sleepMs,
  spawnProcess,
  writeStderrJsonLog,
} from "@capcli/runtime";
import {
  type BusLifecycle,
  type EmbeddedServerHandler,
  aggregateHealthCore,
  assertSocketPathFitsCore,
  busSocketPath,
  chanSocketPath,
  checkQueryResultCore,
  decodeIpcResponseOrUpstreamCore,
  downHealthOfCore,
  healthAtKernelSeqCore,
  initialServerEntryCore,
  ipcParamsOfCore,
  markServerDownCore,
  markServerRegisteredCore,
  propagateMinCommitSeqCore,
  restartBackoffMsCore,
} from "./bus.core.js";
import { resolveServerCmd } from "./server-bin.wire.js";
import { assertServerDataDirCore, envForServerKind, serverDataDirCore, spawnPolicyForServerKind } from "./server-launch.core.js";
import type { EngineStore, ServerEntry } from "./store.types.js";
import { readStoreCommitSeq } from "./store.wire.js";

export interface BusPeersOptions {
  readonly stateDir: string;
  readonly profile: IsolationProfile;
  readonly servers: readonly ServerConfig[];
  readonly defaultServerCmd?: ((server: ServerConfig) => readonly string[] | null) | undefined;
  readonly extraEnv?: Readonly<Record<string, string>> | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly selfExe?: string | undefined;
}

interface BusPeers extends BusLifecycle {
  readonly entries: Map<string, ServerEntry>;
  readonly embedded: Map<string, EmbeddedServerHandler>;
  readonly tokens: Map<string, string>;
  readonly kernelSocketPath: string;
  readonly now: () => number;
  readonly entryOf: (serverId: string) => ServerEntry;
  readonly peerRequest: <M extends IpcMethod>(server: ServerConfig, method: M, req: IpcRequestMap[M]) => Promise<IpcResponseMap[M]>;
  readonly start: (handleFrame: (frame: Uint8Array) => Promise<Uint8Array>) => Promise<void>;
}

interface PeerProcess {
  readonly proc: SpawnedProcess;
  readonly token: string;
  readonly cleanup: () => void;
  readonly startedAtMs: number;
}

const STABLE_UPTIME_MS = 60_000;

export function createBusPeers(store: EngineStore, options: BusPeersOptions): BusPeers {
  const now = options.nowMs ?? nowMs;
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
  const chanSocketOf = (server: ServerConfig): string => chanSocketPath(options.stateDir, server.id);

  const assertDataDirContained = (server: ServerConfig): string => {
    const dir = serverDataDirCore(options.stateDir, server);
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
    if (entry === undefined)
      throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `unknown server ${serverId}`, culprit: "engine", retryable: true });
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
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `no view server registered for provider ${provider}`,
      culprit: "engine",
      retryable: true,
    });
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
      throw ioUpstreamRetryableError(`${describe}: ${errorMessageOfCore(err)}`);
    }
  };

  const decodePeerResponse = <M extends IpcMethod>(server: ServerConfig, method: M, raw: JcsValue): IpcResponseMap[M] =>
    decodeIpcResponseOrUpstreamCore(method, raw, `server ${server.id} ${method}`);

  const peerRequest = async <M extends IpcMethod>(server: ServerConfig, method: M, req: IpcRequestMap[M]): Promise<IpcResponseMap[M]> => {
    const handler = options.profile === "isolated" ? undefined : embedded.get(server.id);
    if (handler !== undefined) {
      const fn = handler[method];
      if (fn === undefined)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `server ${server.id} embedded handler does not serve ${method}`,
          culprit: "engine",
          retryable: true,
        });
      const result = await guardPeerCall(`server ${server.id} ${method} failed`, () => fn(req, []));
      return decodePeerResponse(server, method, toJcsValue(result));
    }
    if (server.kind === "sink")
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: `server ${server.id} kind sink has no listening channel socket`,
        culprit: "engine",
        retryable: true,
      });
    const peer = processes.get(server.id);
    nextFrameId += 1;
    const frameId = String(nextFrameId);
    const frame = encodeIpcFrame({
      id: frameId,
      method,
      ...(peer !== undefined ? { token: peer.token } : {}),
      params: ipcParamsOfCore(method, req),
    });
    const raw = await guardPeerCall(`server ${server.id} unreachable`, () => ipcSocketRequest(chanSocketOf(server), frame, timeoutMs));
    const decoded = decodeIpcFrames(raw);
    const value = decoded.values[0];
    if (!isJcsObject(value) || decoded.values.length !== 1 || decoded.rest.byteLength > 0 || value["id"] !== frameId)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: `server ${server.id} returned a malformed frame`,
        culprit: "engine",
        retryable: true,
      });
    if (value["ok"] === true) return decodePeerResponse(server, method, value["result"] ?? null);
    if (value["ok"] === false) throw peerError(server, method, value["error"]);
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `server ${server.id} returned a frame without boolean ok`,
      culprit: "engine",
      retryable: true,
    });
  };

  const queryRoute = async (req: QueryRouteRequest): Promise<QueryRouteResult> => {
    const entry = findProvider(req.provider, req.view);
    const propagated = propagateMinCommitSeqCore(req, entry.config, readStoreCommitSeq(store));
    const result = await peerRequest(entry.config, "query.route", propagated);
    return checkQueryResultCore(propagated, result);
  };

  const healthOf = async (entry: ServerEntry): Promise<ServerHealth> => {
    const kernelSeq = readStoreCommitSeq(store);
    const current = entryOf(entry.config.id);
    if (current.config.kind === "sink") {
      if (current.status === "down" || current.health === null) return downHealthOfCore(current, kernelSeq);
      return healthAtKernelSeqCore(current.health, current.config.id, kernelSeq, current);
    }
    try {
      const reported = await peerRequest(current.config, "health", { server_id: current.config.id });
      if (reported.id !== undefined && reported.id !== current.config.id)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `server ${current.config.id} health id ${reported.id} does not match`,
          culprit: "engine",
          retryable: true,
        });
      const latest = entryOf(current.config.id);
      const health = healthAtKernelSeqCore(reported, current.config.id, kernelSeq, latest);
      entries.set(current.config.id, { ...latest, status: health.status, health });
      return health;
    } catch {
      const latest = entryOf(current.config.id);
      const health = downHealthOfCore(latest, kernelSeq);
      entries.set(current.config.id, { ...markServerDownCore(latest), health });
      return health;
    }
  };

  const health = async (serverId?: string): Promise<ServerHealth> => {
    if (serverId !== undefined) return healthOf(entryOf(serverId));
    const all = await Promise.all([...entries.values()].map(healthOf));
    return aggregateHealthCore(all, readStoreCommitSeq(store));
  };

  const repair = async (req: RepairRequest): Promise<RepairResponse> => {
    const entry = findProvider(req.provider, "");
    return peerRequest(entry.config, "repair", req);
  };

  const ensureServerDirs = (server: ServerConfig): void => {
    if (server.kind === "io" || server.kind === "sql_view") ensureDir(`${options.stateDir}/public/bundles`, { mode: 0o755 });
    if (server.kind === "io") {
      ensureDir(`${options.stateDir}/private/keys`, { mode: 0o700 });
      ensureDir(`${options.stateDir}/private/vault`, { mode: 0o700 });
    }
    if (server.kind === "view" || server.kind === "sink") ensureDir(`${options.stateDir}/private/extensions/${server.id}`, { mode: 0o700 });
  };

  const spawnServer = async (server: ServerConfig): Promise<void> => {
    if (stopped) return;
    const cmd =
      options.defaultServerCmd?.(server) ??
      (server.bin !== undefined && server.bin.length > 0
        ? resolveServerCmd({ stateDir: options.stateDir, profile: options.profile, selfExe: options.selfExe }, server)
        : null);
    if (cmd === null) return;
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
        ...envForServerKind(server.kind, options.extraEnv, server.env),
        ...(server.kind === "sink" ? {} : { CAPCLI_CHAN_SOCKET: chanSocketOf(server) }),
        CAPCLI_CHAN_TOKEN: token,
        CAPCLI_SERVER_DATA_DIR: dataDir,
        CAPCLI_KERNEL_SOCKET: kernelSocketPath,
        CAPCLI_STATE_DIR: options.stateDir,
        CAPCLI_SERVER_ID: server.id,
        ...(cmd.length === 2 && /\.(?:js|mjs)$/i.test(cmd[1] ?? "") ? { BUN_BE_BUN: "1" } : {}),
      },
    });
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
      writeStderrJsonLog("server_exited", {
        server: server.id,
        code,
        ...(outputTail.text.trim().length > 0 ? { output_tail: outputTail.text.trim().slice(-1024) } : {}),
      });
      if (intentional) return;
      const attempts = (now() - startedAtMs >= STABLE_UPTIME_MS ? 0 : entry.restartAttempts) + 1;
      entries.set(server.id, { ...entryOf(server.id), restartAttempts: attempts });
      if (attempts > server.max_restart_attempts) {
        writeStderrJsonLog("server_restart_exhausted", { server: server.id, attempts });
        return;
      }
      void sleepMs(restartBackoffMsCore(attempts - 1))
        .then(() => spawnServer(server))
        .catch((err: unknown) => {
          writeStderrJsonLog("server_respawn_failed", { server: server.id, error: errorMessageOfCore(err) });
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
      const current = await healthOf(entryOf(serverId));
      if (current.ok) return;
      if (now() >= deadline)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `server ${serverId} did not become healthy after restart; is capcli up?`,
          culprit: "engine",
          retryable: true,
        });
      await sleepMs(50);
    }
  };

  return {
    entries,
    embedded,
    tokens,
    kernelSocketPath,
    now,
    entryOf,
    peerRequest,
    queryRoute,
    health,
    repair,
    registerEmbedded: (serverId, handler) => {
      if (options.profile === "isolated")
        throw contractError(`registerEmbedded(${serverId}) is embedded-only; profile isolated spawns a peer process for every server`);
      const entry = entryOf(serverId);
      embedded.set(serverId, handler);
      entries.set(serverId, markServerRegisteredCore(entry, undefined, now()));
    },
    restartServer,
    start: async (handleFrame) => {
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
    },
    stop: async () => {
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
    },
  };
}
