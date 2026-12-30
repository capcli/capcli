import {
  DiagCode,
  type IpcMethod,
  type JcsObject,
  type JcsValue,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairRequest,
  type RepairResponse,
  type ServerConfig,
  type ServerProjection,
  type VaultRef,
  type ViewEnvelope,
  WEBHOOK_ALLOW_PLAINTEXT_ENV,
  contractError,
  createCapcliError,
  isExtensionBinPathCore,
  isJcsObject,
  viewEnvelopeOfQueryResultCore,
} from "@capcli/protocol";
import { currentExecPath, ensureDir, isAbsolute, join, lstat, newTraceId, nowMs, readEnvMap } from "@capcli/runtime";
import { createKernelBus, readBusToken, resolveServerBinCmd, verifyServerBinSha, writeBusToken } from "./bus.wire.js";
import type { SqlViewQueryInput } from "./driver.types.js";
import { type ServerBinStat, assertServerDataDirCore } from "./server-policy.core.js";
import { openEngineStore } from "./store-boot.wire.js";
import { seedRuntimeMeta } from "./store-meta.wire.js";
import type { EngineStore } from "./store.types.js";

export type KernelBusHandler = (method: IpcMethod, params: JcsObject) => Promise<JcsValue>;

export interface SupervisorWebhookInput {
  readonly addr: string;
  readonly metricsToken?: string | undefined;
  readonly allowPlaintextNonLoopback?: boolean | undefined;
}

export interface SupervisorInput {
  readonly stateDir: string;
  readonly workspaceDir: string;
  readonly profile: "embedded" | "isolated";
  readonly servers: readonly ServerConfig[];
  readonly spawnDefaults: boolean;
  readonly spawnDefaultKinds?: readonly ServerConfig["kind"][] | undefined;
  readonly webhook?: SupervisorWebhookInput | undefined;
  readonly store?: EngineStore | undefined;
  readonly vaultHandler?: KernelBusHandler | undefined;
  readonly bundlePublicKey?: string | undefined;
  readonly commitSeq: () => number;
  readonly selfExe?: string | undefined;
}

export interface ServerSupervisor {
  readonly stateDir: string;
  readonly token: string;
  readonly profile: "embedded" | "isolated";
  readonly projections: () => Promise<readonly ServerProjection[]>;
  readonly queryRoute: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly sqlViewQuery: (input: SqlViewQueryInput) => Promise<ViewEnvelope>;
  readonly repair: (req: RepairRequest) => Promise<RepairResponse>;
  readonly vaultScan: (text: string) => Promise<{
    readonly leaked: boolean;
    readonly redacted?: string | undefined;
    readonly confidence?: "high" | "low" | undefined;
    readonly kind?: string | undefined;
  }>;
  readonly vaultSecretSet: (vaultRef: VaultRef, secret: string) => Promise<JcsObject>;
  readonly vaultReload: (vaultRefs: readonly VaultRef[]) => Promise<JcsObject>;
  readonly vaultCheck: (vaultRefs: readonly VaultRef[]) => Promise<void>;
  readonly serverConfig: (id: string) => ServerConfig | undefined;
  readonly restartServer: (id: string) => Promise<void>;
  readonly stop: () => Promise<void>;
}

const DEFAULT_SERVERS: readonly ServerConfig[] = [
  { id: "io", kind: "io", data_dir: "private/servers/io", read_after_write: false, max_restart_attempts: 5 },
  { id: "sql_view", kind: "sql_view", data_dir: "private/servers/sql_view", read_after_write: false, max_restart_attempts: 5 },
];

const SVC_BY_KIND: Readonly<Record<ServerConfig["kind"], string | undefined>> = {
  io: "io",
  sql_view: "view",
  view: undefined,
  sink: undefined,
};

function assertExactDataDir(config: ServerConfig): void {
  if (config.data_dir !== `private/servers/${config.id}`)
    throw contractError(`server ${config.id} data_dir must be private/servers/${config.id} inside the state dir; got ${config.data_dir}`);
  assertServerDataDirCore(config.id, config.data_dir);
}

function assertBinFile(config: ServerConfig, binPath: string): ServerBinStat {
  let stat: ReturnType<typeof lstat>;
  try {
    stat = lstat(binPath);
  } catch {
    throw contractError(`server ${config.id} bin not found: ${binPath}`);
  }
  if (stat.isSymbolicLink || !stat.isFile) throw contractError(`server ${config.id} bin must be a regular non-symlink file: ${binPath}`);
  return stat;
}

function assertExtensionBinConfined(
  input: SupervisorInput,
  config: ServerConfig,
  bin: string,
): { readonly binPath: string; readonly stat: ServerBinStat } {
  const segments = bin.split("/");
  let cursor = input.stateDir;
  let stat: ReturnType<typeof lstat> | undefined;
  for (const [index, segment] of segments.entries()) {
    cursor = join(cursor, segment);
    try {
      stat = lstat(cursor);
    } catch {
      throw contractError(`server ${config.id} bin not found: ${join(input.stateDir, bin)}`);
    }
    if (stat.isSymbolicLink) throw contractError(`server ${config.id} bin path component is a symlink: ${cursor}`);
    const last = index === segments.length - 1;
    if (last ? !stat.isFile : !stat.isDirectory)
      throw contractError(`server ${config.id} bin path component is not a ${last ? "regular file" : "directory"}: ${cursor}`);
  }
  if (stat === undefined) throw contractError(`server ${config.id} bin not found: ${join(input.stateDir, bin)}`);
  return { binPath: cursor, stat };
}

function resolveBinCmd(input: SupervisorInput, config: ServerConfig, bin: string): readonly string[] {
  if ((input.profile === "isolated" || config.kind === "view" || config.kind === "sink") && !config.bin_sha256)
    throw contractError(`server ${config.id} bin requires bin_sha256 under profile isolated and for kind view|sink`);
  let binPath: string;
  let stat: ServerBinStat;
  if (isAbsolute(bin)) {
    binPath = bin;
    stat = assertBinFile(config, binPath);
  } else if (isExtensionBinPathCore(config.id, bin)) {
    ({ binPath, stat } = assertExtensionBinConfined(input, config, bin));
  } else {
    throw contractError(
      `server ${config.id} bin ${JSON.stringify(bin)} must be an absolute path or strictly inside private/extensions/${config.id}/; bare package specifiers are rejected`,
    );
  }
  verifyServerBinSha(config, binPath);
  return resolveServerBinCmd(binPath, input.selfExe, { serverId: config.id, stat });
}

function resolveServerCmd(input: SupervisorInput, config: ServerConfig): readonly string[] {
  if (config.bin !== undefined && config.bin.length > 0) return resolveBinCmd(input, config, config.bin);
  const svc = SVC_BY_KIND[config.kind];
  if (svc === undefined) throw contractError(`server ${config.id} kind ${config.kind} requires an external bin`);
  const selfExe = input.selfExe ?? currentExecPath();
  const cmd = resolveServerBinCmd(selfExe, currentExecPath());
  return [...cmd, "__svc", svc];
}

const PASSTHROUGH_ENV_KEYS: readonly string[] = ["PATH", "CAPCLI_WEBHOOK_ADDR", "CAPCLI_METRICS_TOKEN"];
const passthroughEnvKeyCore = (upper: string): boolean =>
  upper.startsWith("CAPCLI_VAULT_") || upper.startsWith("CAPCLI_SECRET_") || PASSTHROUGH_ENV_KEYS.includes(upper);

const passthroughEnv = (webhook: SupervisorWebhookInput | undefined, bundlePublicKey: string | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(readEnvMap())) {
    const upper = key.toUpperCase();
    if (value !== undefined && passthroughEnvKeyCore(upper)) out[upper] = value;
  }
  out["CAPCLI_WEBHOOK_ADDR"] = webhook?.addr ?? out["CAPCLI_WEBHOOK_ADDR"] ?? "127.0.0.1:0";
  if (webhook?.metricsToken !== undefined) out["CAPCLI_METRICS_TOKEN"] = webhook.metricsToken;
  if (webhook?.allowPlaintextNonLoopback === true) out[WEBHOOK_ALLOW_PLAINTEXT_ENV] = "1";
  if (bundlePublicKey !== undefined) out["CAPCLI_BUNDLE_PUBKEY"] = bundlePublicKey;
  return out;
};

const mergeServerConfigs = (input: SupervisorInput): readonly ServerConfig[] => {
  const configuredIds = new Set(input.servers.map((server) => server.id));
  const configuredKinds = new Set(input.servers.map((server) => server.kind));
  const defaults = input.spawnDefaults
    ? DEFAULT_SERVERS.filter(
        (server) =>
          (input.spawnDefaultKinds === undefined || input.spawnDefaultKinds.includes(server.kind)) &&
          !configuredIds.has(server.id) &&
          !configuredKinds.has(server.kind),
      )
    : [];
  return [...defaults, ...input.servers];
};

const validateConfigs = (input: SupervisorInput, configs: readonly ServerConfig[]): Map<string, ServerConfig> => {
  const byId = new Map<string, ServerConfig>();
  for (const config of configs) {
    if (byId.has(config.id)) throw contractError(`duplicate server id ${config.id}`);
    assertExactDataDir(config);
    resolveServerCmd(input, config);
    byId.set(config.id, config);
  }
  return byId;
};

const openSupervisorStore = (input: SupervisorInput): { store: EngineStore; scratchStore: EngineStore | undefined } => {
  const scratchStore =
    input.store === undefined
      ? openEngineStore({ dbPath: join(input.stateDir, "private", "supervisor-scratch.db"), policy: { kind: "bootstrap" } })
      : undefined;
  const store = input.store ?? scratchStore;
  if (store === undefined) throw contractError("supervisor requires an engine store");
  try {
    if (scratchStore !== undefined) seedRuntimeMeta(scratchStore, "supervisor-scratch", "{}", nowMs());
  } catch (err) {
    scratchStore?.close();
    throw err;
  }
  return { store, scratchStore };
};

const createSupervisorBus = (input: SupervisorInput, store: EngineStore, configs: readonly ServerConfig[], token: string) => {
  const kernelBus = createKernelBus(store, {
    stateDir: input.stateDir,
    profile: input.profile,
    servers: configs,
    busToken: token,
    extraEnv: passthroughEnv(input.webhook, input.bundlePublicKey),
    ...(input.selfExe !== undefined ? { selfExe: input.selfExe } : {}),
    defaultServerCmd: (server) => resolveServerCmd(input, server),
    ...(input.profile === "embedded" && input.vaultHandler !== undefined ? { vaultHandler: input.vaultHandler } : {}),
  });
  for (const config of configs) {
    if (input.profile === "embedded" && input.vaultHandler !== undefined && config.kind === "io")
      kernelBus.registerEmbedded(config.id, input.vaultHandler);
  }
  return kernelBus;
};

export async function startServerSupervisor(input: SupervisorInput): Promise<ServerSupervisor> {
  if (input.profile === "isolated" && input.vaultHandler !== undefined)
    throw contractError("vaultHandler is embedded-only; profile isolated routes vault operations to the io peer process");
  const configs = mergeServerConfigs(input);
  const byId = validateConfigs(input, configs);
  ensureDir(join(input.stateDir, "private"), { mode: 0o700 });
  const token = readBusToken(input.stateDir) ?? `${newTraceId().replaceAll("-", "")}${newTraceId().replaceAll("-", "")}`;
  writeBusToken(input.stateDir, token);
  const { store, scratchStore } = openSupervisorStore(input);
  let kernelBus: ReturnType<typeof createSupervisorBus>;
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

  const projectionOf = async (config: ServerConfig): Promise<ServerProjection> => {
    const health = await kernelBus.health(config.id);
    const quarantined = health.quarantined_count ?? 0;
    const degraded = health.degraded === true || quarantined > 0;
    const status = health.status ?? "down";
    return {
      id: config.id,
      status: status === "up" && degraded ? "degraded" : status,
      lag_commit_seq: Math.max(0, input.commitSeq() - health.high_water_commit_seq),
      quarantined_count: quarantined,
      degraded,
      ...(health.last_exit_code !== undefined ? { last_exit_code: health.last_exit_code } : {}),
      ...(health.last_crash_at !== undefined ? { last_crash_at: health.last_crash_at } : {}),
    };
  };

  const vaultVia = async (method: IpcMethod, params: JcsObject): Promise<JcsObject> => {
    if (input.profile !== "isolated" && input.vaultHandler !== undefined) {
      const raw = await input.vaultHandler(method, params);
      return isJcsObject(raw) ? raw : {};
    }
    const raw = await kernelBus.handle(method, params, { rights: ["*"] });
    return isJcsObject(raw) ? raw : {};
  };

  const sqlViewQuery = async (query: SqlViewQueryInput): Promise<ViewEnvelope> => {
    const server = configs.find((config) => config.kind === "sql_view");
    if (server === undefined)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy:
          "no sql_view server is configured for internal view SQL; run capcli up with profile isolated defaults or configure a sql_view server",
        culprit: "engine",
        retryable: true,
      });
    const result = await kernelBus.queryRoute({
      provider: server.id,
      view: query.def.id,
      scope_key: query.scope_key,
      params: query.params,
      def: query.def,
      ...(query.after_key !== undefined ? { after_key: query.after_key } : {}),
      ...(query.cut_key !== undefined ? { cut_key: query.cut_key } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return viewEnvelopeOfQueryResultCore(result, `sql_view server ${server.id} returned a view envelope without view_sha256/result_sha256`);
  };

  return {
    stateDir: input.stateDir,
    token,
    profile: input.profile,
    serverConfig: (id) => byId.get(id),
    restartServer: (id) => kernelBus.restartServer(id),
    projections: async () => Promise.all(configs.map(projectionOf)),
    sqlViewQuery,
    queryRoute: async (req) => {
      if (!byId.has(req.provider))
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `view provider ${req.provider} is not a configured server`,
          culprit: "engine",
          retryable: true,
        });
      return kernelBus.queryRoute(req);
    },
    repair: async (req) => {
      if (!byId.has(req.provider))
        throw contractError(`unknown view provider ${req.provider}; data repair expects a cell ref or configured provider`);
      return kernelBus.repair(req);
    },
    vaultScan: async (text) => {
      const raw = await vaultVia("vault.scan", { text });
      return {
        leaked: raw["leaked"] === true,
        ...(typeof raw["redacted"] === "string" ? { redacted: raw["redacted"] } : {}),
        ...(raw["confidence"] === "high" || raw["confidence"] === "low" ? { confidence: raw["confidence"] } : {}),
        ...(typeof raw["kind"] === "string" ? { kind: raw["kind"] } : {}),
      };
    },
    vaultSecretSet: async (vaultRef, secret) => vaultVia("vault.secret_set", { vault_ref: vaultRef, secret }),
    vaultReload: async (vaultRefs) => vaultVia("vault.reload", { vault_refs: [...vaultRefs] }),
    vaultCheck: async (vaultRefs) => {
      await vaultVia("vault.check", { vault_refs: [...vaultRefs] });
    },
    stop: async () => {
      try {
        await kernelBus.stop();
      } finally {
        scratchStore?.close();
      }
    },
  };
}
