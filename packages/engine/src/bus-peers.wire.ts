import {
  DiagCode,
  type IpcMethod,
  type IpcRequestMap,
  type IpcResponseMap,
  type IsolationProfile,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairRequest,
  type RepairResponse,
  SOCKET_PATH_MAX_BYTES,
  type ServerConfig,
  type ServerHealth,
  contractError,
  decodeUtf8Lossy,
  errorMessageOfCore,
  failCore,
  isExtensionBinPathCore,
  registeredViewKeyCore,
  utf8Bytes,
} from "@capcli/protocol";
import {
  type FileStat,
  type SpawnedProcess,
  bunExecutableOrThrow,
  currentPlatform,
  ensureDir,
  ensurePrivateSocketDir,
  ipcSocketRequest,
  isAbsolutePath,
  joinPath,
  lstat,
  nowMs,
  prepareServerSpawn,
  randomBytes,
  readEnvVar,
  readFileBytes,
  readOptionalTextFile,
  serveIpcSocket,
  sha256Bytes,
  sleepMs,
  spawnProcess,
  timingSafeTokenEq,
  writeAtomicBytes,
  writeStderrJsonLog,
} from "@capcli/runtime";
import { type IpcMethodHandler, type IpcServerRouter, callIpcPeer, createIpcFrameCodec, createIpcServerRouter } from "@capcli/wire";
import {
  type ServerBinCmdInput,
  type ServerBinStat,
  assertServerDataDirCore,
  assertSocketPathFitsCore,
  busSocketPath,
  busTokenPath,
  chanSocketPath,
  envForServerKind,
  serverBinCmdCore,
  serverDataDirCore,
  spawnPolicyForServerKind,
} from "./bus-launch.core.js";
import {
  type BusLifecycle,
  type EmbeddedServerHandler,
  aggregateHealthCore,
  checkQueryResultCore,
  downHealthOfCore,
  healthAtKernelSeqCore,
  initialServerEntryCore,
  markServerDownCore,
  markServerRegisteredCore,
  propagateMinCommitSeqCore,
  restartBackoffMsCore,
} from "./bus.core.js";

import type { EngineStore } from "./engine.types.js";
import type { ServerEntry } from "./store-rows.types.js";
import { readStoreCommitSeq } from "./store.wire.js";

export interface BusPeersOptions {
  readonly state_dir: string;
  readonly profile: IsolationProfile;
  readonly servers: readonly ServerConfig[];
  readonly default_server_cmd?: ((server: ServerConfig) => readonly string[] | null) | undefined;
  readonly extra_env?: Readonly<Record<string, string>> | undefined;
  readonly request_timeout_ms?: number | undefined;
  readonly now_ms?: (() => number) | undefined;
  readonly self_exe?: string | undefined;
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
  const now = options.now_ms ?? nowMs;
  const codec = createIpcFrameCodec();
  const timeoutMs = options.request_timeout_ms ?? 10_000;
  const entries = new Map<string, ServerEntry>();
  const embedded = new Map<string, EmbeddedServerHandler>();
  const embeddedRouters = new Map<string, IpcServerRouter<IpcMethod>>();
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

  const serversRoot = `${options.state_dir}/private/servers`;
  const kernelSocketPath = busSocketPath(options.state_dir);
  const chanSocketOf = (server: ServerConfig): string => chanSocketPath(options.state_dir, server.id);

  const assertDataDirContained = (server: ServerConfig): string => {
    const dir = serverDataDirCore(options.state_dir, server);
    ensurePrivateSocketDir(`${options.state_dir}/private`);
    ensurePrivateSocketDir(serversRoot);
    ensurePrivateSocketDir(`${serversRoot}/${server.id}`);
    ensureDir(dir, { mode: 0o700 });
    let cursor = options.state_dir;
    for (const segment of assertServerDataDirCore(server.id, server.data_dir)) {
      cursor = `${cursor}/${segment}`;
      const st = lstat(cursor);
      if (st.isSymbolicLink || !st.isDirectory)
        failCore(DiagCode.E_CONTRACT_VIOLATION, `server data_dir component is not a real directory: ${cursor}`, "caller");
    }
    return dir;
  };

  const entryOf = (serverId: string): ServerEntry => {
    const entry = entries.get(serverId);
    if (entry === undefined) failCore(DiagCode.E_IO_UPSTREAM, `unknown server ${serverId}`, "engine", { retryable: true });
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
    failCore(DiagCode.E_IO_UPSTREAM, `no view server registered for provider ${provider}`, "engine", { retryable: true });
  };

  const missingEmbedded =
    <M extends IpcMethod>(serverId: string, method: M): IpcMethodHandler<M> =>
    () => {
      failCore(DiagCode.E_IO_UPSTREAM, `server ${serverId} embedded handler does not serve ${method}`, "engine", { retryable: true });
    };

  const embeddedRouterOf = (serverId: string, handler: EmbeddedServerHandler): IpcServerRouter<IpcMethod> => {
    const cached = embeddedRouters.get(serverId);
    if (cached !== undefined) return cached;
    const router = createIpcServerRouter(
      {
        "log.snapshot": handler["log.snapshot"] ?? missingEmbedded(serverId, "log.snapshot"),
        "log.tail": handler["log.tail"] ?? missingEmbedded(serverId, "log.tail"),
        "outbox.claim": handler["outbox.claim"] ?? missingEmbedded(serverId, "outbox.claim"),
        "outbox.complete": handler["outbox.complete"] ?? missingEmbedded(serverId, "outbox.complete"),
        "outbox.authorize": handler["outbox.authorize"] ?? missingEmbedded(serverId, "outbox.authorize"),
        "server.register": handler["server.register"] ?? missingEmbedded(serverId, "server.register"),
        "query.route": handler["query.route"] ?? missingEmbedded(serverId, "query.route"),
        health: handler.health ?? missingEmbedded(serverId, "health"),
        repair: handler.repair ?? missingEmbedded(serverId, "repair"),
        "vault.scan": handler["vault.scan"] ?? missingEmbedded(serverId, "vault.scan"),
        "vault.secret_set": handler["vault.secret_set"] ?? missingEmbedded(serverId, "vault.secret_set"),
        "vault.reload": handler["vault.reload"] ?? missingEmbedded(serverId, "vault.reload"),
        "vault.check": handler["vault.check"] ?? missingEmbedded(serverId, "vault.check"),
        "webhook.admit": handler["webhook.admit"] ?? missingEmbedded(serverId, "webhook.admit"),
      },
      { server_label: `server ${serverId} embedded handler` },
    );
    embeddedRouters.set(serverId, router);
    return router;
  };

  const peerRequest = async <M extends IpcMethod>(server: ServerConfig, method: M, req: IpcRequestMap[M]): Promise<IpcResponseMap[M]> => {
    nextFrameId += 1;
    const frameId = String(nextFrameId);
    const handler = options.profile === "isolated" ? undefined : embedded.get(server.id);
    if (handler !== undefined) {
      const router = embeddedRouterOf(server.id, handler);
      return callIpcPeer({ request: (frame) => router.handle_frame(frame) }, method, req, {
        id: frameId,
        label: `server ${server.id}`,
      });
    }
    if (server.kind === "sink")
      failCore(DiagCode.E_IO_UPSTREAM, `server ${server.id} kind sink has no listening channel socket`, "engine", { retryable: true });
    const peer = processes.get(server.id);
    return callIpcPeer(
      {
        request: (frame) => ipcSocketRequest(chanSocketOf(server), frame, codec, timeoutMs),
        ...(peer !== undefined ? { token: peer.token } : {}),
      },
      method,
      req,
      { id: frameId, label: `server ${server.id}` },
    );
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
        failCore(DiagCode.E_IO_UPSTREAM, `server ${current.config.id} health id ${reported.id} does not match`, "engine", {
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
    if (server.kind === "io" || server.kind === "sql_view") ensureDir(`${options.state_dir}/public/bundles`, { mode: 0o755 });
    if (server.kind === "io") {
      ensureDir(`${options.state_dir}/private/keys`, { mode: 0o700 });
      ensureDir(`${options.state_dir}/private/vault`, { mode: 0o700 });
    }
    if (server.kind === "view" || server.kind === "sink")
      ensureDir(`${options.state_dir}/private/extensions/${server.id}`, { mode: 0o700 });
  };

  const spawnServer = async (server: ServerConfig): Promise<void> => {
    if (stopped) return;
    const cmd =
      options.default_server_cmd?.(server) ??
      (server.bin !== undefined && server.bin.length > 0
        ? resolveServerCmd({ state_dir: options.state_dir, profile: options.profile, self_exe: options.self_exe }, server)
        : null);
    if (cmd === null) return;
    const dataDir = assertDataDirContained(server);
    const token = [...randomBytes(32)].map((b) => b.toString(16).padStart(2, "0")).join("");
    ensureServerDirs(server);
    const policy = spawnPolicyForServerKind(server.kind, options.state_dir, server.id);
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
        ...envForServerKind(server.kind, options.extra_env, server.env),
        ...(server.kind === "sink" ? {} : { CAPCLI_CHAN_SOCKET: chanSocketOf(server) }),
        CAPCLI_CHAN_TOKEN: token,
        CAPCLI_SERVER_DATA_DIR: dataDir,
        CAPCLI_KERNEL_SOCKET: kernelSocketPath,
        CAPCLI_STATE_DIR: options.state_dir,
        CAPCLI_SERVER_ID: server.id,
        ...(cmd.length === 2 && /\.(?:js|mjs)$/i.test(cmd[1] ?? "") ? { BUN_BE_BUN: "1" } : {}),
      },
    });
    if (server.bin !== undefined && server.bin.length > 0) {
      const reverified = resolveServerCmd({ state_dir: options.state_dir, profile: options.profile, self_exe: options.self_exe }, server);
      if (reverified.length !== cmd.length || reverified.some((part, idx) => part !== cmd[idx]))
        failCore(DiagCode.E_CONTRACT_VIOLATION, `server ${server.id} bin changed between verification and spawn`, "caller");
    }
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
      const attempts = (now() - startedAtMs >= STABLE_UPTIME_MS ? 0 : entry.restart_attempts) + 1;
      entries.set(server.id, { ...entryOf(server.id), restart_attempts: attempts });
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
    entries.set(serverId, { ...entryOf(serverId), restart_attempts: 0 });
    await spawnServer(entry.config);
    const deadline = now() + 10_000;
    for (;;) {
      const current = await healthOf(entryOf(serverId));
      if (current.ok) return;
      if (now() >= deadline)
        failCore(DiagCode.E_IO_UPSTREAM, `server ${serverId} did not become healthy after restart; is capcli up?`, "engine", {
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
      embeddedRouters.delete(serverId);
      entries.set(serverId, markServerRegisteredCore(entry, undefined, now()));
    },
    restartServer,
    start: async (handleFrame) => {
      stopped = false;
      assertSocketPathFitsCore(kernelSocketPath, SOCKET_PATH_MAX_BYTES);
      for (const entry of entries.values()) {
        if (entry.config.kind !== "sink") assertSocketPathFitsCore(chanSocketOf(entry.config), SOCKET_PATH_MAX_BYTES);
      }
      ensurePrivateSocketDir(`${options.state_dir}/private`);
      ensurePrivateSocketDir(serversRoot);
      for (const entry of entries.values()) assertDataDirContained(entry.config);
      listener = await serveIpcSocket(kernelSocketPath, handleFrame, codec);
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

export function readBusToken(state_dir: string): string | undefined {
  const raw = readOptionalTextFile(busTokenPath(state_dir))?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

export function writeBusToken(state_dir: string, token: string): void {
  writeAtomicBytes(busTokenPath(state_dir), utf8Bytes(`${token}\n`), { mode: 0o600, dirMode: 0o700 });
}

export interface ServerLaunchInput {
  readonly state_dir: string;
  readonly profile: "embedded" | "isolated";
  readonly self_exe?: string | undefined;
}

function verifyServerBinSha(server: ServerConfig, bin_path: string): void {
  if (server.bin_sha256 === undefined) return;
  const actual = sha256Bytes(readFileBytes(bin_path, { noFollow: true }));
  if (!timingSafeTokenEq(actual, server.bin_sha256.toLowerCase()))
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `server ${server.id} bin_sha256 mismatch: configured ${server.bin_sha256}, actual ${actual}`,
      "caller",
    );
}

function resolveServerBinCmd(
  bin_path: string,
  self_exe?: string,
  opts?: Partial<Pick<ServerBinCmdInput, "platform" | "server_id" | "stat">>,
): readonly string[] {
  return serverBinCmdCore({
    bin_path,
    self_exe: self_exe ?? bunExecutableOrThrow(),
    platform: opts?.platform ?? currentPlatform(),
    comspec: readEnvVar("COMSPEC"),
    ...(opts?.server_id !== undefined ? { server_id: opts.server_id } : {}),
    ...(opts?.stat !== undefined ? { stat: opts.stat } : {}),
  });
}

const SVC_BY_KIND: Readonly<Record<ServerConfig["kind"], string | undefined>> = {
  io: "io",
  sql_view: "view",
  view: undefined,
  sink: undefined,
};

function assertBinFile(config: ServerConfig, bin_path: string): ServerBinStat {
  let stat: FileStat;
  try {
    stat = lstat(bin_path);
  } catch {
    throw contractError(`server ${config.id} bin not found: ${bin_path}`);
  }
  if (stat.isSymbolicLink || !stat.isFile) throw contractError(`server ${config.id} bin must be a regular non-symlink file: ${bin_path}`);
  return stat;
}

function assertExtensionBinConfined(
  input: ServerLaunchInput,
  config: ServerConfig,
  bin: string,
): { readonly bin_path: string; readonly stat: ServerBinStat } {
  const segments = bin.split("/");
  let cursor = input.state_dir;
  let stat: FileStat | undefined;
  for (const [index, segment] of segments.entries()) {
    cursor = joinPath(cursor, segment);
    try {
      stat = lstat(cursor);
    } catch {
      throw contractError(`server ${config.id} bin not found: ${joinPath(input.state_dir, bin)}`);
    }
    if (stat.isSymbolicLink) throw contractError(`server ${config.id} bin path component is a symlink: ${cursor}`);
    const last = index === segments.length - 1;
    if (last ? !stat.isFile : !stat.isDirectory)
      throw contractError(`server ${config.id} bin path component is not a ${last ? "regular file" : "directory"}: ${cursor}`);
  }
  if (stat === undefined) throw contractError(`server ${config.id} bin not found: ${joinPath(input.state_dir, bin)}`);
  return { bin_path: cursor, stat };
}

function resolveBinCmd(input: ServerLaunchInput, config: ServerConfig, bin: string): readonly string[] {
  if ((input.profile === "isolated" || config.kind === "view" || config.kind === "sink") && !config.bin_sha256)
    throw contractError(`server ${config.id} bin requires bin_sha256 under profile isolated and for kind view|sink`);
  let bin_path: string;
  let stat: ServerBinStat;
  if (isAbsolutePath(bin)) {
    bin_path = bin;
    stat = assertBinFile(config, bin_path);
  } else if (isExtensionBinPathCore(config.id, bin)) {
    ({ bin_path, stat } = assertExtensionBinConfined(input, config, bin));
  } else {
    throw contractError(
      `server ${config.id} bin ${JSON.stringify(bin)} must be an absolute path or strictly inside private/extensions/${config.id}/; bare package specifiers are rejected`,
    );
  }
  verifyServerBinSha(config, bin_path);
  return resolveServerBinCmd(bin_path, input.self_exe, { server_id: config.id, stat });
}

export function resolveServerCmd(input: ServerLaunchInput, config: ServerConfig): readonly string[] {
  if (config.bin !== undefined && config.bin.length > 0) return resolveBinCmd(input, config, config.bin);
  const svc = SVC_BY_KIND[config.kind];
  if (svc === undefined) throw contractError(`server ${config.id} kind ${config.kind} requires an external bin`);
  const self_exe = input.self_exe ?? bunExecutableOrThrow();
  const cmd = resolveServerBinCmd(self_exe, bunExecutableOrThrow());
  return [...cmd, "__svc", svc];
}
