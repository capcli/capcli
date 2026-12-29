import { createIoVaultContext, createIsolatedWebhookHost, resolveVaultSecrets, startIoServer } from "@capcli/io-server";
import { DiagCode, EXIT_CODES, type ExitCode, FROZEN_LIMITS, WEBHOOK_ALLOW_PLAINTEXT_ENV, createCapcliError } from "@capcli/protocol";
import {
  awaitShutdownStop,
  createIpcSocketTransport,
  openSqliteDatabase,
  pathExists,
  readEnvVar,
  readFileSize,
  readFreeDiskPct,
  writeStderrText,
} from "@capcli/runtime";
import { startSqlViewServer } from "@capcli/sql-view-server";
import { type SurfaceContext, loadSvcRuntime, renderPrometheusMetrics } from "@capcli/surface";
import { type WireClient, createWireClient } from "@capcli/wire";

export const SVC_NAMES: readonly string[] = ["io", "view", "surface"];

interface SvcEnv {
  readonly chanSocket: string;
  readonly chanToken: string;
  readonly dataDir: string;
  readonly kernelSocket: string;
  readonly stateDir: string;
  readonly serverId: string;
}

export function readSvcEnv(stateDir: string): SvcEnv {
  return {
    chanSocket: readEnvVar("CAPCLI_CHAN_SOCKET") ?? "",
    chanToken: readEnvVar("CAPCLI_CHAN_TOKEN") ?? "",
    dataDir: readEnvVar("CAPCLI_SERVER_DATA_DIR") ?? "",
    kernelSocket: readEnvVar("CAPCLI_KERNEL_SOCKET") ?? "",
    stateDir: readEnvVar("CAPCLI_STATE_DIR") ?? stateDir,
    serverId: readEnvVar("CAPCLI_SERVER_ID") ?? "",
  };
}

interface CountRow {
  readonly cnt: number;
}

const METRIC_QUERIES = {
  quarantinedCells: "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL",
  dlqDepth: "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'",
  ambiguousIo: "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'",
  secretLeaks: "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'",
} as const;

export function renderReadonlySvcMetrics(dbPath: string): string {
  if (!pathExists(dbPath))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `svc metrics snapshot unavailable: daemon store ${dbPath} does not exist; run capcli init and capcli up`,
      culprit: "engine",
      retryable: true,
      nextCommand: "capcli up",
    });
  const db = openSqliteDatabase(dbPath, { readonly: true, pragmas: { queryOnly: true, busyTimeoutMs: 500 } });
  try {
    const counts = Object.fromEntries(
      Object.entries(METRIC_QUERIES).map(([field, sql]) => [field, db.session.get<CountRow>(sql)?.cnt ?? 0]),
    );
    return renderPrometheusMetrics({
      quarantinedCells: counts["quarantinedCells"] ?? 0,
      dlqDepth: counts["dlqDepth"] ?? 0,
      ambiguousIo: counts["ambiguousIo"] ?? 0,
      secretLeaks: counts["secretLeaks"] ?? 0,
      walBytes: readFileSize(`${dbPath}-wal`),
      freeDiskPct: readFreeDiskPct(dbPath),
    });
  } finally {
    db.close();
  }
}

interface SvcHandle {
  readonly stop: () => Promise<void>;
}

const loadSvc = (env: SvcEnv) => {
  const chan = createIpcSocketTransport({
    kernelSocketPath: env.kernelSocket,
    ...(env.chanSocket.length > 0 ? { chanSocketPath: env.chanSocket } : {}),
    dataDir: env.dataDir,
    ...(env.chanToken.length > 0 ? { token: env.chanToken } : {}),
  });
  const client: WireClient = createWireClient(chan);
  return { runtime: loadSvcRuntime(env.stateDir), client, chan };
};

async function startIoSvc(env: SvcEnv): Promise<SvcHandle> {
  const { runtime, client, chan } = loadSvc(env);
  const vault = createIoVaultContext({
    stateDir: env.stateDir,
    backend: runtime.vaultBackend,
    vaultRefs: () => runtime.vaultRefs,
  });
  const server = await startIoServer({
    vault,
    resourcesOf: () => runtime.resources,
    endpointsOf: () => runtime.endpoints,
    simModeOf: () => runtime.simMode,
    limitsOf: () => runtime.limits,
    envOf: () => runtime.env,
    maxWorkersOf: () => runtime.maxWorkers,
    client,
    chan,
    webhook: {
      addr: readEnvVar("CAPCLI_WEBHOOK_ADDR") ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
      entries: () => runtime.webhooks,
      host: createIsolatedWebhookHost({
        client,
        vaultSecrets: (refs) => resolveVaultSecrets(refs, env.stateDir, { backend: runtime.vaultBackend }, vault.cache),
        maxWebhookBytes: () => runtime.limits.max_webhook_payload_bytes,
      }),
      options: {
        maxWebhookBytes: runtime.limits.max_webhook_payload_bytes,
        renderMetrics: () => renderReadonlySvcMetrics(runtime.dbPath),
        ...(readEnvVar("CAPCLI_METRICS_TOKEN") !== undefined ? { metricsBearerToken: readEnvVar("CAPCLI_METRICS_TOKEN") } : {}),
        ...(readEnvVar(WEBHOOK_ALLOW_PLAINTEXT_ENV) === "1" ? { allowPlaintextNonLoopback: true } : {}),
      },
    },
  });
  try {
    await client.serverRegister({ id: env.serverId || "io", kind: "io" }).catch(() => undefined);
  } catch (err) {
    await server.stop().catch(() => undefined);
    throw err;
  }
  return { stop: () => server.stop() };
}

async function startViewSvc(env: SvcEnv): Promise<SvcHandle> {
  const { runtime, client, chan } = loadSvc(env);
  const server = await startSqlViewServer({
    dbPath: runtime.dbPath,
    defs: () => runtime.viewDefs,
    client,
    serverId: env.serverId || "view",
    chan,
  });
  return { stop: () => server.stop() };
}

export async function startSvcMain(argv: readonly string[], ctx: SurfaceContext): Promise<{ readonly stop: () => Promise<void> } | null> {
  const name = argv[1] ?? "";
  if (!SVC_NAMES.includes(name)) {
    writeStderrText(
      `! err=E_CONTRACT_VIOLATION msg=${JSON.stringify(`unknown __svc ${name}; expected io|view|surface; governance runs embedded in the daemon (capcli up)`)}\n`,
    );
    return null;
  }
  if (name === "surface") {
    writeStderrText(`! err=E_CONTRACT_VIOLATION msg=${JSON.stringify("__svc surface is capcli up")}\n`);
    return null;
  }
  const env = readSvcEnv(ctx.stateDir);
  if (name === "io") return startIoSvc(env);
  return startViewSvc(env);
}

export async function runSvcMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  const handle = await startSvcMain(argv, ctx);
  if (handle === null) return EXIT_CODES.ERROR;
  await awaitShutdownStop(handle);
  return EXIT_CODES.OK;
}
