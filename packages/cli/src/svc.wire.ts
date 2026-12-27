import { EXIT_CODES, type ExitCode, FROZEN_LIMITS, WEBHOOK_ALLOW_PLAINTEXT_ENV } from "@capcli/protocol";
import { readEnvVar, sleepMs, writeStderrText } from "@capcli/runtime";
import { type SurfaceContext, loadSvcRuntime, renderSvcMetrics } from "@capcli/surface";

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

const stayAlive = async (): Promise<never> => {
  for (;;) await sleepMs(60_000);
};

async function runIoSvc(env: SvcEnv): Promise<ExitCode> {
  const { createIoKernelClient, createIoVaultContext, createIsolatedWebhookHost, resolveVaultSecrets, startIoServer } = await import(
    "@capcli/io-server"
  );
  const runtime = loadSvcRuntime(env.stateDir);
  const client = createIoKernelClient({
    kernelSocketPath: env.kernelSocket,
    dataDir: env.dataDir,
    ...(env.chanToken.length > 0 ? { token: env.chanToken } : {}),
  });
  const vault = createIoVaultContext({
    stateDir: env.stateDir,
    backend: runtime.vaultBackend,
    vaultRefs: () => runtime.vaultRefs,
  });
  await startIoServer({
    vault,
    resourcesOf: () => runtime.resources,
    endpointsOf: () => runtime.endpoints,
    simModeOf: () => runtime.simMode,
    limitsOf: () => runtime.limits,
    envOf: () => runtime.env,
    maxWorkersOf: () => runtime.maxWorkers,
    client,
    chanSocketPath: env.chanSocket,
    ...(env.chanToken.length > 0 ? { chanToken: env.chanToken } : {}),
    dataDir: env.dataDir,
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
        renderMetrics: () => renderSvcMetrics(env.stateDir),
        ...(readEnvVar("CAPCLI_METRICS_TOKEN") !== undefined ? { metricsBearerToken: readEnvVar("CAPCLI_METRICS_TOKEN") } : {}),
        ...(readEnvVar(WEBHOOK_ALLOW_PLAINTEXT_ENV) === "1" ? { allowPlaintextNonLoopback: true } : {}),
      },
    },
  });
  await client.serverRegister({ id: env.serverId || "io", kind: "io" }).catch(() => undefined);
  return stayAlive();
}

async function runViewSvc(env: SvcEnv): Promise<ExitCode> {
  const { createSqlViewKernelClient, startSqlViewServer } = await import("@capcli/sql-view-server");
  const runtime = loadSvcRuntime(env.stateDir);
  const client = createSqlViewKernelClient({
    kernelSocketPath: env.kernelSocket,
    dataDir: env.dataDir,
    ...(env.chanToken.length > 0 ? { token: env.chanToken } : {}),
  });
  await startSqlViewServer({
    dbPath: runtime.dbPath,
    defs: () => runtime.viewDefs,
    client,
    serverId: env.serverId || "view",
    chanSocketPath: env.chanSocket,
    ...(env.chanToken.length > 0 ? { chanToken: env.chanToken } : {}),
    dataDir: env.dataDir,
  });
  return stayAlive();
}

export async function runSvcMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  const name = argv[1] ?? "";
  if (!SVC_NAMES.includes(name)) {
    writeStderrText(
      `! err=E_CONTRACT_VIOLATION msg=${JSON.stringify(`unknown __svc ${name}; expected io|view|surface; governance runs embedded in the daemon (capcli up)`)}\n`,
    );
    return EXIT_CODES.ERROR;
  }
  if (name === "surface") {
    writeStderrText(`! err=E_CONTRACT_VIOLATION msg=${JSON.stringify("__svc surface is capcli up")}\n`);
    return EXIT_CODES.ERROR;
  }
  const env = readSvcEnv(ctx.stateDir);
  if (name === "io") return runIoSvc(env);
  return runViewSvc(env);
}
