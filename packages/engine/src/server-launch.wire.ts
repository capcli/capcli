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
  type VaultScanResponse,
  type ViewEnvelope,
  WEBHOOK_ALLOW_PLAINTEXT_ENV,
  contractError,
  createCapcliError,
  isJcsObject,
  viewEnvelopeOfQueryResultCore,
} from "@capcli/protocol";
import { ensureDir, joinPath, newTraceId, nowMs, readEnvMap } from "@capcli/runtime";
import { createKernelBus } from "./bus-router.wire.js";
import { readBusToken, writeBusToken } from "./bus-token.wire.js";
import type { SqlViewQueryInput } from "./driver.types.js";
import { type ServerLaunchInput, resolveServerCmd } from "./server-bin.wire.js";
import { assertServerDataDirCore } from "./server-launch.core.js";
import { openEngineStore } from "./store-boot.wire.js";
import { seedRuntimeMeta } from "./store-meta.wire.js";
import type { EngineStore } from "./store.types.js";

type KernelBusHandler = (method: IpcMethod, params: JcsObject) => Promise<JcsValue>;

interface SupervisorWebhookInput {
  readonly addr: string;
  readonly metrics_token?: string | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
}

interface SupervisorInput {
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
  readonly vaultScan: (text: string) => Promise<VaultScanResponse>;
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

const PASSTHROUGH_ENV_KEYS: readonly string[] = ["PATH", "CAPCLI_WEBHOOK_ADDR", "CAPCLI_METRICS_TOKEN"];

const passthroughEnv = (webhook: SupervisorWebhookInput | undefined, bundlePublicKey: string | undefined): Record<string, string> => {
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
      ? openEngineStore(joinPath(input.stateDir, "private", "supervisor-scratch.db"), { kind: "bootstrap" })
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
  const byId = assertServerLaunchSpec(input, configs);
  ensureDir(joinPath(input.stateDir, "private"), { mode: 0o700 });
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
