import { createKernelBus, openEngineStore } from "@capcli/engine";
import {
  DiagCode,
  type IpcMethod,
  type JcsObject,
  type JcsValue,
  type ServerConfig,
  type ServerHealth,
  createCapcliError,
  isJcsObject,
  serverHealthOfRawCore,
  stripUndefined,
} from "@capcli/protocol";
import {
  currentExecPath,
  ensureDir,
  isAbsolutePath,
  join,
  newTraceId,
  readEnvMap,
  readFileBytes,
  resolve,
  sha256Bytes,
  timingSafeTokenEq,
} from "@capcli/runtime";
import { ipcErrorCode, readBusToken, serverDataDir, writeBusToken } from "./bus-client.wire.js";
import type { SurfaceStore } from "./store.wire.js";

/**
 * Server supervision adapter (surface-server role). The engine KernelBus is
 * the single owner of spawning, the kernel bus socket
 * (`<state>/private/bus.sock`), per-server chan sockets
 * (`<state>/private/servers/<id>/chan.sock`), and kernel RPC dispatch.
 * This adapter adds surface composition: default `__svc io|view` children,
 * embedded io vault handler, bus token file, and health projections.
 * gov/surface run embedded in the daemon process.
 */

export type ServerProjection = {
  readonly [K in "id" | "status" | "lag_commit_seq" | "quarantined_count" | "degraded"]-?: NonNullable<ServerHealth[K]>;
};

/** Injected RPC handler (embedded io vault, or test kernel handler). */
export type KernelBusHandler = (method: IpcMethod, params: JcsObject) => Promise<JcsValue>;

export interface SupervisorInput {
  readonly stateDir: string;
  readonly workspaceDir: string;
  readonly profile: "embedded" | "isolated";
  readonly servers: readonly ServerConfig[];
  /** Spawn default `__svc io|view` children. Off while io/view run embedded. */
  readonly spawnDefaults: boolean;
  /** Engine store for the kernel bus; a scratch store is opened when absent. */
  readonly store?: SurfaceStore | undefined;
  readonly kernelHandler?: KernelBusHandler | undefined;
  /** Embedded io-server vault handler; when set, io is not spawned as a child. */
  readonly vaultHandler?: KernelBusHandler | undefined;
  readonly commitSeq: () => number;
  readonly selfExe?: string | undefined;
}

export interface ServerSupervisor {
  /** State dir this supervisor serves; registry key for active lookup. */
  readonly stateDir: string;
  readonly token: string;
  readonly projections: () => Promise<readonly ServerProjection[]>;
  readonly queryRoute: (provider: string, view: string, scopeKey: string, params: JcsObject, minCommitSeq?: number) => Promise<JcsObject>;
  readonly repair: (provider: string, dropPoison?: boolean) => Promise<JcsObject>;
  readonly vaultScan: (text: string) => Promise<{ readonly leaked: boolean; readonly redacted?: string | undefined }>;
  readonly vaultSecretSet: (vaultRef: string, secret: string) => Promise<JcsObject>;
  readonly vaultReload: (vaultRefs: readonly string[]) => Promise<JcsObject>;
  readonly serverConfig: (id: string) => ServerConfig | undefined;
  readonly stop: () => Promise<void>;
}

/**
 * Active supervisors keyed by state dir. Multiple embedded daemons /
 * workspaces can coexist in one process; a supervisor must only serve
 * its own state dir, never hijack another workspace's vault/query RPCs.
 * The empty key is the legacy unscoped slot (set/get without a state dir).
 */
const activeSupervisors: Record<string, ServerSupervisor | undefined> = {};

export function setActiveSupervisor(supervisor: ServerSupervisor | undefined, stateDir?: string): void {
  const key = stateDir ?? supervisor?.stateDir ?? "";
  activeSupervisors[key] = supervisor;
}

export function getActiveSupervisor(stateDir?: string): ServerSupervisor | undefined {
  return activeSupervisors[stateDir ?? ""];
}

const DEFAULT_SERVERS: readonly ServerConfig[] = [
  { id: "io", kind: "io", data_dir: "private/servers/io", read_after_write: false, max_restart_attempts: 5 },
  { id: "sql_view", kind: "sql_view", data_dir: "private/servers/sql_view", read_after_write: false, max_restart_attempts: 5 },
];

const SVC_BY_KIND: Readonly<Record<ServerConfig["kind"], string | undefined>> = {
  io: "io",
  sql_view: "view",
  gov: "gov",
  surface: "surface",
  view: undefined,
};

const contractError = (remedy: string): Error => createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy, culprit: "caller" });

/** Surface law: data_dir is exactly `private/servers/<id>` inside state. */
function assertExactDataDir(stateDir: string, config: ServerConfig): void {
  const expected = serverDataDir(stateDir, config.id);
  const resolved = isAbsolutePath(config.data_dir) ? resolve(config.data_dir) : resolve(stateDir, config.data_dir);
  if (resolved !== expected)
    throw contractError(`server ${config.id} data_dir must be private/servers/${config.id} inside the state dir; got ${config.data_dir}`);
}

function resolveServerCmd(input: SupervisorInput, config: ServerConfig): readonly string[] {
  if (config.bin !== undefined && config.bin.length > 0) {
    const binPath = isAbsolutePath(config.bin) ? config.bin : resolve(input.workspaceDir, config.bin);
    if (input.profile === "isolated" && (config.bin_sha256 === undefined || config.bin_sha256.length === 0))
      throw contractError(`server ${config.id} requires bin_sha256 under profile isolated`);
    if (config.bin_sha256 !== undefined && config.bin_sha256.length > 0) {
      const actual = sha256Bytes(readFileBytes(binPath));
      if (!timingSafeTokenEq(actual, config.bin_sha256.toLowerCase()))
        throw contractError(`server ${config.id} bin_sha256 mismatch for ${binPath}`);
    }
    return [binPath];
  }
  const svc = SVC_BY_KIND[config.kind];
  if (svc === undefined) throw contractError(`server ${config.id} kind view requires an external bin`);
  return [input.selfExe ?? currentExecPath(), "__svc", svc];
}

const passthroughEnv = (): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(readEnvMap())) {
    if (
      value !== undefined &&
      (key.startsWith("CAPCLI_VAULT_") || key.startsWith("CAPCLI_SECRET_") || key === "PATH" || key === "CAPCLI_WEBHOOK_ADDR")
    )
      out[key] = value;
  }
  return out;
};

const providerDownError = (provider: string, err: unknown): Error => {
  const code = ipcErrorCode(err);
  if (code !== undefined && code !== DiagCode.E_IO_UPSTREAM) return err instanceof Error ? err : new Error(String(err));
  return createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `view provider ${provider} unavailable: ${err instanceof Error ? err.message : String(err)}`,
    culprit: "engine",
    retryable: true,
  });
};

const validateConfigs = (input: SupervisorInput, configs: readonly ServerConfig[]): Map<string, ServerConfig> => {
  const byId = new Map<string, ServerConfig>();
  for (const config of configs) {
    if (byId.has(config.id)) throw contractError(`duplicate server id ${config.id}`);
    assertExactDataDir(input.stateDir, config);
    resolveServerCmd(input, config);
    byId.set(config.id, config);
  }
  return byId;
};

const strParamOf = (params: JcsObject, key: string, fallback = ""): string => (typeof params[key] === "string" ? params[key] : fallback);

const kernelOverrideOf = async (
  input: SupervisorInput,
  byId: ReadonlyMap<string, ServerConfig>,
  method: IpcMethod,
  params: JcsObject,
): Promise<JcsValue | undefined> => {
  if (
    input.kernelHandler !== undefined &&
    method !== "health" &&
    method !== "query.route" &&
    method !== "repair" &&
    !method.startsWith("vault.")
  )
    return input.kernelHandler(method, params);
  if (method === "health" && typeof params["server_id"] !== "string") return { ok: true, high_water_commit_seq: input.commitSeq() };
  if (method === "server.register" && typeof params["id"] === "string" && !byId.has(params["id"]))
    return { registered: true, commit_seq: input.commitSeq() };
  return undefined;
};

const peerOverrideOf = async (supervisor: ServerSupervisor, method: IpcMethod, params: JcsObject): Promise<JcsValue | undefined> => {
  if (method === "query.route") {
    const queryParams = isJcsObject(params["params"]) ? params["params"] : {};
    const minCommitSeq = typeof params["min_commit_seq"] === "number" ? params["min_commit_seq"] : undefined;
    return supervisor.queryRoute(
      strParamOf(params, "provider"),
      strParamOf(params, "view"),
      strParamOf(params, "scope_key", "*"),
      queryParams,
      minCommitSeq,
    );
  }
  if (method === "repair") return supervisor.repair(strParamOf(params, "provider"), params["drop_poison"] === true);
  return undefined;
};

const buildMethodOverride =
  (input: SupervisorInput, byId: ReadonlyMap<string, ServerConfig>, supervisorRef: { current: ServerSupervisor | undefined }) =>
  async (method: IpcMethod, params: JcsObject): Promise<JcsValue | undefined> => {
    const kernel = await kernelOverrideOf(input, byId, method, params);
    if (kernel !== undefined) return kernel;
    const supervisor = supervisorRef.current;
    return supervisor === undefined ? undefined : peerOverrideOf(supervisor, method, params);
  };

const healthOfRaw = (config: ServerConfig, raw: JcsValue): ServerHealth => {
  if (!isJcsObject(raw)) throw contractError(`server ${config.id} health malformed`);
  return serverHealthOfRawCore(config.id, raw);
};

const projectionStatusOf = (health: ServerHealth | undefined, degraded: boolean): ServerProjection["status"] => {
  if (health === undefined) return "down";
  if (health.rebuilding === true) return "rebuilding";
  return degraded ? "degraded" : "up";
};

export async function startServerSupervisor(input: SupervisorInput): Promise<ServerSupervisor> {
  const configs = [...(input.spawnDefaults ? DEFAULT_SERVERS : []), ...input.servers];
  const byId = validateConfigs(input, configs);
  ensureDir(join(input.stateDir, "private"), { mode: 0o700 });
  const token = readBusToken(input.stateDir) ?? `${newTraceId().replaceAll("-", "")}${newTraceId().replaceAll("-", "")}`;
  writeBusToken(input.stateDir, token);

  const scratchStore =
    input.store === undefined
      ? openEngineStore({ dbPath: join(input.stateDir, "private", "supervisor-scratch.db"), policy: { kind: "bootstrap" } })
      : undefined;
  const store = input.store ?? scratchStore;
  if (store === undefined) throw contractError("supervisor requires an engine store");

  const supervisorRef: { current: ServerSupervisor | undefined } = { current: undefined };

  const methodOverride = buildMethodOverride(input, byId, supervisorRef);

  const kernelBus = createKernelBus(store, {
    stateDir: input.stateDir,
    profile: input.profile,
    servers: configs,
    busToken: token,
    extraEnv: passthroughEnv(),
    defaultServerCmd: (server) => resolveServerCmd(input, server),
    ...(input.vaultHandler !== undefined ? { vaultHandler: input.vaultHandler } : {}),
    methodOverride,
  });
  for (const config of configs) {
    if (input.vaultHandler !== undefined && config.kind === "io") kernelBus.registerEmbedded(config.id, input.vaultHandler);
  }
  await kernelBus.start();

  const lastHealth = new Map<string, ServerHealth>();
  const projectionOf = async (config: ServerConfig): Promise<ServerProjection> => {
    // Embedded io serves vault RPCs in-process; it has no chan health peer.
    if (input.vaultHandler !== undefined && config.kind === "io")
      return { id: config.id, status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false };
    let health: ServerHealth | undefined;
    try {
      health = healthOfRaw(config, await kernelBus.peerRequest(config.id, "health", { server_id: config.id }));
      lastHealth.set(config.id, health);
    } catch {
      health = undefined;
    }
    const quarantined = health?.quarantined_count ?? lastHealth.get(config.id)?.quarantined_count ?? 0;
    const degraded = health?.degraded === true || quarantined > 0;
    return {
      id: config.id,
      status: projectionStatusOf(health, degraded),
      lag_commit_seq: health === undefined ? input.commitSeq() : Math.max(0, input.commitSeq() - health.high_water_commit_seq),
      quarantined_count: quarantined,
      degraded,
    };
  };

  const vaultVia = async (method: IpcMethod, params: JcsObject): Promise<JcsObject> => {
    if (input.vaultHandler !== undefined) {
      const raw = await input.vaultHandler(method, params);
      return isJcsObject(raw) ? raw : {};
    }
    const raw = await kernelBus.handle(method, params, { rights: ["*"] });
    return isJcsObject(raw) ? raw : {};
  };

  const supervisor: ServerSupervisor = {
    stateDir: input.stateDir,
    token,
    serverConfig: (id) => byId.get(id),
    projections: async () => [
      { id: "gov", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false },
      { id: "surface", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false },
      ...(await Promise.all(configs.map(projectionOf))),
    ],
    queryRoute: async (provider, view, scopeKey, params, minCommitSeq) => {
      if (!byId.has(provider))
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `view provider ${provider} is not a configured server`,
          culprit: "engine",
          retryable: true,
        });
      try {
        const raw = await kernelBus.peerRequest(provider, "query.route", {
          provider,
          view,
          scope_key: scopeKey,
          params,
          ...(minCommitSeq !== undefined ? { min_commit_seq: minCommitSeq } : {}),
        });
        return isJcsObject(raw) ? stripUndefined({ ...raw }) : {};
      } catch (err) {
        throw providerDownError(provider, err);
      }
    },
    repair: async (provider, dropPoison) => {
      if (!byId.has(provider))
        throw contractError(`unknown view provider ${provider}; data repair expects a cell ref or configured provider`);
      try {
        const raw = await kernelBus.peerRequest(provider, "repair", {
          provider,
          ...(dropPoison !== undefined ? { drop_poison: dropPoison } : {}),
        });
        return isJcsObject(raw) ? { ...raw } : {};
      } catch (err) {
        throw providerDownError(provider, err);
      }
    },
    vaultScan: async (text) => {
      const raw = await vaultVia("vault.scan", { text });
      return {
        leaked: raw["leaked"] === true,
        ...(typeof raw["redacted"] === "string" ? { redacted: raw["redacted"] } : {}),
      };
    },
    vaultSecretSet: async (vaultRef, secret) => {
      const ref: `vault://${string}` = vaultRef.startsWith("vault://") ? `vault://${vaultRef.slice(8)}` : `vault://${vaultRef}`;
      return vaultVia("vault.secret_set", { vault_ref: ref, secret });
    },
    vaultReload: async (vaultRefs) => {
      const refs = vaultRefs.map((ref): `vault://${string}` => (ref.startsWith("vault://") ? `vault://${ref.slice(8)}` : `vault://${ref}`));
      return vaultVia("vault.reload", { vault_refs: refs });
    },
    stop: async () => {
      await kernelBus.stop();
      scratchStore?.close();
      if (activeSupervisors[input.stateDir] === supervisor) activeSupervisors[input.stateDir] = undefined;
    },
  };
  supervisorRef.current = supervisor;
  setActiveSupervisor(supervisor);
  return supervisor;
}
