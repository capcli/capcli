import { renderReadonlySvcMetrics } from "@capcli/engine";
import { type RuntimeSnapshot, loadRuntimeSnapshotFromStateDir } from "@capcli/governance";
import { createIoVaultContext, createIsolatedWebhookHost, resolveVaultSecrets, startIoServer } from "@capcli/io-server";
import { EXIT_CODES, type ExitCode, FROZEN_LIMITS, WEBHOOK_ALLOW_PLAINTEXT_ENV } from "@capcli/protocol";
import { awaitShutdownStop, createIpcSocketTransport, readEnvVar, writeStderrText } from "@capcli/runtime";
import { startSqlViewServer } from "@capcli/sql-view-server";
import { type WireClient, createIpcFrameCodec, createWireClient } from "@capcli/wire";

export const SVC_NAMES: readonly string[] = ["io", "view"];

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

interface SvcHandle {
  readonly stop: () => Promise<void>;
}

const loadSvc = (env: SvcEnv) => {
  const chan = createIpcSocketTransport({
    codec: createIpcFrameCodec(),
    kernelSocketPath: env.kernelSocket,
    ...(env.chanSocket.length > 0 ? { chanSocketPath: env.chanSocket } : {}),
    dataDir: env.dataDir,
    ...(env.chanToken.length > 0 ? { token: env.chanToken } : {}),
  });
  const client: WireClient = createWireClient(chan);
  const runtime: RuntimeSnapshot = loadRuntimeSnapshotFromStateDir(env.stateDir);
  return { runtime, client, chan };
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
        ...(readEnvVar("CAPCLI_METRICS_TOKEN") !== undefined ? { metrics_token: readEnvVar("CAPCLI_METRICS_TOKEN") } : {}),
        ...(readEnvVar(WEBHOOK_ALLOW_PLAINTEXT_ENV) === "1" ? { allow_plaintext_non_loopback: true } : {}),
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

export async function startSvcMain(
  argv: readonly string[],
  ctx: { readonly stateDir: string },
): Promise<{ readonly stop: () => Promise<void> } | null> {
  const name = argv[1] ?? "";
  if (!SVC_NAMES.includes(name)) {
    writeStderrText(
      `! err=E_CONTRACT_VIOLATION msg=${JSON.stringify(`unknown __svc ${name}; expected io|view; governance runs embedded in the daemon (capcli up)`)}\n`,
    );
    return null;
  }
  const env = readSvcEnv(ctx.stateDir);
  if (name === "io") return startIoSvc(env);
  return startViewSvc(env);
}

export async function runSvcMain(argv: readonly string[], ctx: { readonly stateDir: string }): Promise<ExitCode> {
  const handle = await startSvcMain(argv, ctx);
  if (handle === null) return EXIT_CODES.ERROR;
  await awaitShutdownStop(handle);
  return EXIT_CODES.OK;
}
