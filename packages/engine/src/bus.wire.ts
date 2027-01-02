import {
  DiagCode,
  type InstanceConfig,
  type IpcMethod,
  type IpcRequestFrame,
  type IpcRequestMap,
  type IpcResponseMap,
  type JcsObject,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairRequest,
  type RepairResponse,
  type ServerConfig,
  type ServerHealth,
  type ServerProjection,
  type ServerRegisterResponse,
  type VaultCheckResponse,
  type VaultMethod,
  type VaultRef,
  type VaultReloadResponse,
  type VaultScanResponse,
  type VaultSecretSetResponse,
  type ViewEnvelope,
  WEBHOOK_ALLOW_PLAINTEXT_ENV,
  canonicalizeJcs,
  contractError,
  failCore,
  optField,
  parseSignalTarget,
  projectServerHealthCore,
  viewEnvelopeOfQueryResultCore,
} from "@capcli/protocol";
import { ensureDir, joinPath, newTraceId, nowMs, readEnvMap, timingSafeTokenEq } from "@capcli/runtime";
import { type IpcHandlerTable, type IpcPeerIdentity, callIpcPeer, createIpcServerRouter } from "@capcli/wire";
import { admitSignal } from "./admit.wire.js";
import { assertServerDataDirCore } from "./bus-launch.core.js";
import {
  type BusPeersOptions,
  type ServerLaunchInput,
  createBusPeers,
  readBusToken,
  resolveServerCmd,
  writeBusToken,
} from "./bus-peers.wire.js";
import {
  type BusLifecycle,
  type VaultMethodCaller,
  assertBusRightCore,
  hasOutboxClaimRightCore,
  markServerRegisteredCore,
  rightsForServerKindCore,
} from "./bus.core.js";
import { requireRegistryMessageSpecCore } from "./dispatch.core.js";
import type { EngineExecDeps, EngineStore, MirrorBinding, SqlViewQueryInput } from "./engine.types.js";
import { seedRuntimeMeta } from "./instance.wire.js";
import { openEngineStore, readActiveRegistry } from "./instance.wire.js";
import { handleLogSnapshot, handleLogTail } from "./log.wire.js";
import { shipMirrorForWrite } from "./mirror.wire.js";
import { claimOutboxLeases, completeOutboxRequest } from "./outbox.wire.js";
import { authorizeOutbox } from "./permit-authorize.wire.js";
import { assertPermitRowActiveCore, readWebhookPermit } from "./permit.wire.js";
import type { ServerEntry } from "./store-rows.types.js";
import { readStoreCommitSeq } from "./store.wire.js";

export interface KernelBusOptions extends BusPeersOptions {
  readonly flush_mirror?: (() => Promise<void>) | undefined;
  readonly vault_handler?: IpcHandlerTable<VaultMethod> | undefined;
  readonly bus_token?: string | undefined;
  readonly mirror?: MirrorBinding | undefined;
}

interface BusCallerContext {
  readonly serverId?: string | undefined;
  readonly rights?: readonly string[] | undefined;
}

interface KernelBus extends BusLifecycle {
  readonly handle: <M extends IpcMethod>(method: M, params: JcsObject, ctx?: BusCallerContext) => Promise<IpcResponseMap[M]>;
  readonly call: <M extends IpcMethod>(method: M, req: IpcRequestMap[M], ctx?: BusCallerContext) => Promise<IpcResponseMap[M]>;
  readonly handleFrame: (frame: Uint8Array) => Promise<Uint8Array>;
  readonly servers: () => readonly ServerEntry[];
  readonly peerRequest: <M extends IpcMethod>(serverId: string, method: M, req: IpcRequestMap[M]) => Promise<IpcResponseMap[M]>;
  readonly sql_view_query: (input: SqlViewQueryInput) => Promise<ViewEnvelope>;
  readonly kernelSocketPath: string;
  readonly start: () => Promise<void>;
}

export async function callEmbeddedVaultHandler<M extends VaultMethod>(
  handler: IpcHandlerTable<VaultMethod>,
  method: M,
  req: IpcRequestMap[M],
  rights: readonly string[],
): Promise<IpcResponseMap[M]> {
  const router = createIpcServerRouter(handler, { authenticate: () => ({ rights }), server_label: "vault handler" });
  return callIpcPeer({ request: (frame) => router.handle_frame(frame) }, method, req, { id: "vault", label: "vault handler" });
}

export function createKernelBus(store: EngineStore, options: KernelBusOptions): KernelBus {
  if (options.profile === "isolated" && options.vault_handler !== undefined)
    throw contractError("vault_handler is embedded-only; profile isolated routes vault operations to the io peer process");
  const peers = createBusPeers(store, options);
  const { entries, tokens, now } = peers;

  const vaultMethod: VaultMethodCaller = async (method, req, rights) => {
    if (options.profile !== "isolated" && options.vault_handler !== undefined)
      return callEmbeddedVaultHandler(options.vault_handler, method, req, rights);
    const io = [...entries.values()].find((entry) => entry.config.kind === "io");
    if (io === undefined) failCore(DiagCode.E_IO_UPSTREAM, "no io-server registered for vault operation", "engine", { retryable: true });
    return peers.peerRequest(io.config, method, req);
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
          on_lease: (lease) => {
            mirrorState.lease = lease;
            options.mirror?.on_lease?.(lease);
          },
        };
  const sqlViewQuery = async (query: SqlViewQueryInput): Promise<ViewEnvelope> => {
    const server = [...entries.values()].find((entry) => entry.config.kind === "sql_view");
    if (server === undefined)
      failCore(
        DiagCode.E_IO_UPSTREAM,
        "no sql_view server is configured for internal view SQL; run capcli up with profile isolated defaults or configure a sql_view server",
        "engine",
        { retryable: true },
      );
    const result = await peers.queryRoute({
      provider: server.config.id,
      view: query.def.id,
      scope_key: query.scope_key,
      params: query.params,
      def: query.def,
      ...(query.after_key !== undefined ? { after_key: query.after_key } : {}),
      ...(query.cut_key !== undefined ? { cut_key: query.cut_key } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return viewEnvelopeOfQueryResultCore(
      result,
      `sql_view server ${server.config.id} returned a view envelope without view_sha256/result_sha256`,
    );
  };
  const engineDeps: EngineExecDeps = {
    mode: "isolated",
    mirror: busMirror ?? null,
    vault_scan: (text) => vaultMethod("vault.scan", { text }, ["vault:*"]),
    sql_view_query: sqlViewQuery,
    require_vault_scan: false,
  };

  const outboxClaim: IpcHandlerTable<IpcMethod>["outbox.claim"] = async (req) => {
    const registry = readActiveRegistry(store);
    const flushMirror =
      options.flush_mirror ??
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
    return { leases };
  };

  const serverRegister: IpcHandlerTable<IpcMethod>["server.register"] = async (req) => {
    const entry = peers.entryOf(req.id);
    if (entry.config.kind !== req.kind)
      failCore(DiagCode.E_CONTRACT_VIOLATION, `server ${req.id} registered kind ${req.kind} != configured ${entry.config.kind}`, "caller");
    if (entry.config.kind === "sink" && req.views !== undefined && req.views.length > 0)
      failCore(DiagCode.E_CONTRACT_VIOLATION, `server ${req.id} kind sink must not register views`, "caller");
    if (req.health !== undefined && req.health.id !== undefined && req.health.id !== req.id)
      failCore(DiagCode.E_CONTRACT_VIOLATION, `server ${req.id} heartbeat health id ${req.health.id} does not match`, "caller");
    const registered = markServerRegisteredCore(entry, req.views, now());
    if (req.health !== undefined) {
      const heartbeat: ServerHealth = { ...req.health, id: req.id };
      entries.set(req.id, { ...registered, status: heartbeat.status, health: heartbeat });
    } else {
      entries.set(req.id, registered);
    }
    const res: ServerRegisterResponse = { registered: true, commit_seq: readStoreCommitSeq(store) };
    return res;
  };

  const webhookAdmit: IpcHandlerTable<IpcMethod>["webhook.admit"] = async (req) => {
    const permit = assertPermitRowActiveCore(readWebhookPermit(store, req.resource_id), "webhook permit", req.now_ms);
    const msg_spec = requireRegistryMessageSpecCore(
      readActiveRegistry(store),
      parseSignalTarget(req.target),
      `webhook.admit target ${req.target} has no registry message schema`,
    );
    return admitSignal(
      store,
      {
        target: req.target,
        payload: req.payload,
        schema: msg_spec.schema,
        permit_id: permit.id,
        signal_id: req.signal_id,
        taint: "untrusted",
        require_clean: msg_spec.require_clean,
        scope_key: req.scope_key,
        ...(req.dedup_key !== undefined ? { dedup_key: req.dedup_key, dedup_global: true } : {}),
      },
      req.now_ms,
      engineDeps,
    );
  };

  const handlers: IpcHandlerTable<IpcMethod> = {
    "log.snapshot": async (req) => handleLogSnapshot(store, req),
    "log.tail": async (req) => handleLogTail(store, req),
    "outbox.claim": outboxClaim,
    "outbox.complete": async (req) =>
      completeOutboxRequest(store, req, {
        mirror: busMirror,
        nowMs: now(),
        ...(options.flush_mirror !== undefined ? { flushMirror: options.flush_mirror } : {}),
      }),
    "outbox.authorize": async (req, ctx) => {
      const result = authorizeOutbox(store, req.io_id, now());
      if (result.resource_id !== null && !hasOutboxClaimRightCore(ctx.peer.rights, result.resource_id))
        failCore(DiagCode.E_PERMISSION_DENIED, `bus caller missing right outbox:claim:${result.resource_id}`, "caller");
      return { authorized: result.authorized, ...optField("error_code", result.error_code) };
    },
    "server.register": serverRegister,
    "query.route": async (req) => peers.queryRoute(req),
    health: async (req) => peers.health(req.server_id),
    repair: async (req) => peers.repair(req),
    "vault.scan": (req, ctx) => vaultMethod("vault.scan", req, ctx.peer.rights),
    "vault.secret_set": (req, ctx) => vaultMethod("vault.secret_set", req, ctx.peer.rights),
    "vault.reload": (req, ctx) => vaultMethod("vault.reload", req, ctx.peer.rights),
    "vault.check": (req, ctx) => vaultMethod("vault.check", req, ctx.peer.rights),
    "webhook.admit": webhookAdmit,
  };

  const authenticate = (frame: IpcRequestFrame): IpcPeerIdentity => {
    if (frame.token === undefined) {
      if (options.bus_token !== undefined || tokens.size > 0)
        failCore(DiagCode.E_PERMISSION_DENIED, "ipc channel token required", "caller");
      return { rights: ["*"] };
    }
    const busMatch = options.bus_token !== undefined && timingSafeTokenEq(options.bus_token, frame.token);
    let owner: string | undefined;
    for (const [token, serverId] of tokens) {
      if (timingSafeTokenEq(token, frame.token)) owner = serverId;
    }
    if (busMatch) return { rights: ["*"] };
    if (owner !== undefined) {
      const entry = entries.get(owner);
      if (entry !== undefined) return { server_id: owner, rights: rightsForServerKindCore(entry.config.kind) };
    }
    failCore(DiagCode.E_PERMISSION_DENIED, "ipc channel token mismatch", "caller");
  };

  const router = createIpcServerRouter(handlers, {
    server_label: "kernel bus",
    authenticate,
    authorize: (ctx, params) => assertBusRightCore(ctx.peer.rights, ctx.method, params),
  });

  const identityOf = (ctx: BusCallerContext): IpcPeerIdentity => {
    const rights =
      ctx.rights ??
      (ctx.serverId !== undefined && entries.has(ctx.serverId) ? rightsForServerKindCore(peers.entryOf(ctx.serverId).config.kind) : ["*"]);
    return { ...(ctx.serverId !== undefined ? { server_id: ctx.serverId } : {}), rights };
  };

  const handle = async <M extends IpcMethod>(method: M, params: JcsObject, ctx: BusCallerContext = {}): Promise<IpcResponseMap[M]> =>
    router.handle(method, params, identityOf(ctx));

  const call = async <M extends IpcMethod>(method: M, req: IpcRequestMap[M], ctx: BusCallerContext = {}): Promise<IpcResponseMap[M]> =>
    router.call(method, req, identityOf(ctx));

  return {
    handle,
    call,
    handleFrame: router.handle_frame,
    registerEmbedded: peers.registerEmbedded,
    start: () => peers.start(router.handle_frame),
    stop: peers.stop,
    servers: () => [...entries.values()],
    kernelSocketPath: peers.kernelSocketPath,
    queryRoute: peers.queryRoute,
    health: peers.health,
    repair: peers.repair,
    peerRequest: (serverId, method, req) => peers.peerRequest(peers.entryOf(serverId).config, method, req),
    sql_view_query: sqlViewQuery,
    restartServer: peers.restartServer,
  };
}

interface SupervisorWebhookInput {
  readonly addr: string;
  readonly metrics_token?: string | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
}

interface SupervisorInput {
  readonly state_dir: string;
  readonly workspace_dir: string;
  readonly profile: "embedded" | "isolated";
  readonly servers: readonly ServerConfig[];
  readonly spawn_defaults: boolean;
  readonly spawn_default_kinds?: readonly ServerConfig["kind"][] | undefined;
  readonly webhook?: SupervisorWebhookInput | undefined;
  readonly store?: EngineStore | undefined;
  readonly vault_handler?: IpcHandlerTable<VaultMethod> | undefined;
  readonly bundle_public_key?: string | undefined;
  readonly commit_seq: () => number;
  readonly self_exe?: string | undefined;
}

export interface ServerSupervisor {
  readonly state_dir: string;
  readonly token: string;
  readonly profile: "embedded" | "isolated";
  readonly projections: () => Promise<readonly ServerProjection[]>;
  readonly query_route: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly sql_view_query: (input: SqlViewQueryInput) => Promise<ViewEnvelope>;
  readonly repair: (req: RepairRequest) => Promise<RepairResponse>;
  readonly vault_scan: (text: string) => Promise<VaultScanResponse>;
  readonly vault_secret_set: (vaultRef: VaultRef, secret: string) => Promise<VaultSecretSetResponse>;
  readonly vault_reload: (vault_refs: readonly VaultRef[]) => Promise<VaultReloadResponse>;
  readonly vault_check: (vault_refs: readonly VaultRef[]) => Promise<VaultCheckResponse>;
  readonly server_config: (id: string) => ServerConfig | undefined;
  readonly restart_server: (id: string) => Promise<void>;
  readonly stop: () => Promise<void>;
}

const SCRATCH_INSTANCE_CONFIG: InstanceConfig = {
  env: "sim",
  profile: "embedded",
  servers: [],
  mirror_sync: false,
  topology_mode: "standalone",
  journal_archive_mode: "disabled",
  sim: { mode: "mock" },
  endpoints: {},
  vault: { backend: "plaintext" },
  max_workers: 2,
};

const DEFAULT_SERVERS: readonly ServerConfig[] = [
  { id: "io", kind: "io", data_dir: "private/servers/io", read_after_write: false, max_restart_attempts: 5 },
  { id: "sql_view", kind: "sql_view", data_dir: "private/servers/sql_view", read_after_write: false, max_restart_attempts: 5 },
];

const PASSTHROUGH_ENV_KEYS: readonly string[] = ["PATH", "CAPCLI_WEBHOOK_ADDR", "CAPCLI_METRICS_TOKEN"];

const passthroughEnv = (webhook: SupervisorWebhookInput | undefined, bundle_public_key: string | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(readEnvMap())) {
    const upper = key.toUpperCase();
    if (
      value !== undefined &&
      (upper.startsWith("CAPCLI_VAULT_") || upper.startsWith("CAPCLI_SECRET_") || PASSTHROUGH_ENV_KEYS.includes(upper))
    )
      out[upper] = value;
  }
  out["CAPCLI_WEBHOOK_ADDR"] = webhook?.addr ?? out["CAPCLI_WEBHOOK_ADDR"] ?? "127.0.0.1:0";
  if (webhook?.metrics_token !== undefined) out["CAPCLI_METRICS_TOKEN"] = webhook.metrics_token;
  if (webhook?.allow_plaintext_non_loopback === true) out[WEBHOOK_ALLOW_PLAINTEXT_ENV] = "1";
  if (bundle_public_key !== undefined) out["CAPCLI_BUNDLE_PUBKEY"] = bundle_public_key;
  return out;
};

const mergeServerConfigs = (input: SupervisorInput): readonly ServerConfig[] => {
  const configuredIds = new Set(input.servers.map((server) => server.id));
  const configuredKinds = new Set(input.servers.map((server) => server.kind));
  const defaults = input.spawn_defaults
    ? DEFAULT_SERVERS.filter(
        (server) =>
          (input.spawn_default_kinds === undefined || input.spawn_default_kinds.includes(server.kind)) &&
          !configuredIds.has(server.id) &&
          !configuredKinds.has(server.kind),
      )
    : [];
  return [...defaults, ...input.servers];
};

function assertServerLaunchSpec(input: ServerLaunchInput, configs: readonly ServerConfig[]): Map<string, ServerConfig> {
  const byId = new Map<string, ServerConfig>();
  for (const config of configs) {
    if (byId.has(config.id)) throw contractError(`duplicate server id ${config.id}`);
    if (config.data_dir !== `private/servers/${config.id}`)
      throw contractError(`server ${config.id} data_dir must be private/servers/${config.id} inside the state dir; got ${config.data_dir}`);
    assertServerDataDirCore(config.id, config.data_dir);
    resolveServerCmd(input, config);
    byId.set(config.id, config);
  }
  return byId;
}

const openSupervisorStore = (input: SupervisorInput): { store: EngineStore; scratchStore: EngineStore | undefined } => {
  const scratchStore =
    input.store === undefined
      ? openEngineStore(joinPath(input.state_dir, "private", "supervisor-scratch.db"), { kind: "bootstrap" })
      : undefined;
  const store = input.store ?? scratchStore;
  if (store === undefined) throw contractError("supervisor requires an engine store");
  try {
    if (scratchStore !== undefined) seedRuntimeMeta(scratchStore, "supervisor-scratch", canonicalizeJcs(SCRATCH_INSTANCE_CONFIG), nowMs());
  } catch (err) {
    scratchStore?.close();
    throw err;
  }
  return { store, scratchStore };
};

const createSupervisorBus = (input: SupervisorInput, store: EngineStore, configs: readonly ServerConfig[], token: string) => {
  const kernelBus = createKernelBus(store, {
    state_dir: input.state_dir,
    profile: input.profile,
    servers: configs,
    bus_token: token,
    extra_env: passthroughEnv(input.webhook, input.bundle_public_key),
    ...(input.self_exe !== undefined ? { self_exe: input.self_exe } : {}),
    default_server_cmd: (server) => resolveServerCmd(input, server),
    ...(input.profile === "embedded" && input.vault_handler !== undefined ? { vault_handler: input.vault_handler } : {}),
  });
  for (const config of configs) {
    if (input.profile === "embedded" && input.vault_handler !== undefined && config.kind === "io")
      kernelBus.registerEmbedded(config.id, input.vault_handler);
  }
  return kernelBus;
};

export async function startServerSupervisor(input: SupervisorInput): Promise<ServerSupervisor> {
  if (input.profile === "isolated" && input.vault_handler !== undefined)
    throw contractError("vault_handler is embedded-only; profile isolated routes vault operations to the io peer process");
  const configs = mergeServerConfigs(input);
  const byId = assertServerLaunchSpec(input, configs);
  ensureDir(joinPath(input.state_dir, "private"), { mode: 0o700 });
  const token = readBusToken(input.state_dir) ?? `${newTraceId().replaceAll("-", "")}${newTraceId().replaceAll("-", "")}`;
  writeBusToken(input.state_dir, token);
  const { store, scratchStore } = openSupervisorStore(input);
  let kernelBus: KernelBus;
  try {
    kernelBus = createSupervisorBus(input, store, configs, token);
  } catch (err) {
    scratchStore?.close();
    throw err;
  }
  try {
    await kernelBus.start();
  } catch (err) {
    await kernelBus.stop().catch(() => undefined);
    scratchStore?.close();
    throw err;
  }

  const projectionOf = async (config: ServerConfig): Promise<ServerProjection> =>
    projectServerHealthCore(config.id, await kernelBus.health(config.id), input.commit_seq());

  const vaultVia = async <M extends VaultMethod>(method: M, req: IpcRequestMap[M]): Promise<IpcResponseMap[M]> => {
    if (input.profile !== "isolated" && input.vault_handler !== undefined)
      return callEmbeddedVaultHandler(input.vault_handler, method, req, ["vault:*"]);
    return kernelBus.call(method, req, { rights: ["*"] });
  };

  return {
    state_dir: input.state_dir,
    token,
    profile: input.profile,
    server_config: (id) => byId.get(id),
    restart_server: (id) => kernelBus.restartServer(id),
    projections: async () => Promise.all(configs.map(projectionOf)),
    sql_view_query: kernelBus.sql_view_query,
    query_route: async (req) => {
      if (!byId.has(req.provider))
        failCore(DiagCode.E_IO_UPSTREAM, `view provider ${req.provider} is not a configured server`, "engine", { retryable: true });
      return kernelBus.queryRoute(req);
    },
    repair: async (req) => {
      if (!byId.has(req.provider))
        throw contractError(`unknown view provider ${req.provider}; data repair expects a cell ref or configured provider`);
      return kernelBus.repair(req);
    },
    vault_scan: async (text) => vaultVia("vault.scan", { text }),
    vault_secret_set: async (vaultRef, secret) => vaultVia("vault.secret_set", { vault_ref: vaultRef, secret }),
    vault_reload: async (vault_refs) => vaultVia("vault.reload", { vault_refs: vault_refs }),
    vault_check: async (vault_refs) => vaultVia("vault.check", { vault_refs: vault_refs }),
    stop: async () => {
      try {
        await kernelBus.stop();
      } finally {
        scratchStore?.close();
      }
    },
  };
}
