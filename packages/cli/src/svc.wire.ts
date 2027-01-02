import { type RuntimeSnapshot, loadRuntimeSnapshotFromStateDir, openEngineStore, renderReadonlySvcMetrics } from "@capcli/engine";
import { createIoVaultContext, createIsolatedWebhookHost, resolveVaultSecrets, startIoServer } from "@capcli/io-server";
import { DiagCode, EXIT_CODES, type ExitCode, FROZEN_LIMITS, WEBHOOK_ALLOW_PLAINTEXT_ENV, createCapcliError } from "@capcli/protocol";
import { awaitShutdownStop, createIpcSocketTransport, fileExists, readEnvVar, writeStderrText } from "@capcli/runtime";
import { startSqlViewServer } from "@capcli/sql-view-server";
import { type WireClient, createIpcFrameCodec, createWireClient } from "@capcli/wire";

export const SVC_NAMES: readonly string[] = ["io", "view"];

export function renderSvcMetrics(db_path: string): string {
  if (!fileExists(db_path))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `svc metrics snapshot unavailable: daemon store ${db_path} does not exist; run capcli init and capcli up`,
      culprit: "engine",
      retryable: true,
      next_command: "capcli up",
    });
  const store = openEngineStore(db_path, { kind: "readonly" });
  try {
    return renderReadonlySvcMetrics(store);
  } finally {
    store.close();
  }
}

interface SvcEnv {
  readonly chan_socket: string;
  readonly chan_token: string;
  readonly data_dir: string;
  readonly kernel_socket: string;
  readonly state_dir: string;
  readonly server_id: string;
}

export function readSvcEnv(stateDir: string): SvcEnv {
  return {
    chan_socket: readEnvVar("CAPCLI_CHAN_SOCKET") ?? "",
    chan_token: readEnvVar("CAPCLI_CHAN_TOKEN") ?? "",
    data_dir: readEnvVar("CAPCLI_SERVER_DATA_DIR") ?? "",
    kernel_socket: readEnvVar("CAPCLI_KERNEL_SOCKET") ?? "",
    state_dir: readEnvVar("CAPCLI_STATE_DIR") ?? stateDir,
    server_id: readEnvVar("CAPCLI_SERVER_ID") ?? "",
  };
}

interface SvcHandle {
  readonly stop: () => Promise<void>;
}

const loadSvc = (env: SvcEnv) => {
  const chan = createIpcSocketTransport({
    codec: createIpcFrameCodec(),
    kernelSocketPath: env.kernel_socket,
    ...(env.chan_socket.length > 0 ? { chanSocketPath: env.chan_socket } : {}),
    dataDir: env.data_dir,
    ...(env.chan_token.length > 0 ? { token: env.chan_token } : {}),
  });
  const client: WireClient = createWireClient(chan);
  const runtime: RuntimeSnapshot = loadRuntimeSnapshotFromStateDir(env.state_dir);
  return { runtime, client, chan };
};

async function startIoSvc(env: SvcEnv): Promise<SvcHandle> {
  const { runtime, client, chan } = loadSvc(env);
  const vault = createIoVaultContext({
    state_dir: env.state_dir,
    backend: runtime.vault_backend,
    vaultRefs: () => runtime.vault_refs,
  });
  const server = await startIoServer({
    vault,
    resourcesOf: () => runtime.resources,
    endpointsOf: () => runtime.endpoints,
    simModeOf: () => runtime.sim_mode,
    limitsOf: () => runtime.limits,
    envOf: () => runtime.env,
    maxWorkersOf: () => runtime.max_workers,
    client,
    chan,
    webhook: {
      addr: readEnvVar("CAPCLI_WEBHOOK_ADDR") ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
      entries: () => runtime.webhooks,
      host: createIsolatedWebhookHost({
        client,
        vaultSecrets: (refs) => resolveVaultSecrets(refs, env.state_dir, { backend: runtime.vault_backend }, vault.cache).values,
        maxWebhookBytes: () => runtime.limits.max_webhook_payload_bytes,
      }),
      options: {
        max_webhook_bytes: runtime.limits.max_webhook_payload_bytes,
        render_metrics: () => renderSvcMetrics(runtime.db_path),
        ...(readEnvVar("CAPCLI_METRICS_TOKEN") !== undefined ? { metrics_token: readEnvVar("CAPCLI_METRICS_TOKEN") } : {}),
        ...(readEnvVar(WEBHOOK_ALLOW_PLAINTEXT_ENV) === "1" ? { allow_plaintext_non_loopback: true } : {}),
      },
    },
  });
  try {
    await client.server_register({ id: env.server_id || "io", kind: "io" }).catch(() => undefined);
  } catch (err) {
    await server.stop().catch(() => undefined);
    throw err;
  }
  return { stop: () => server.stop() };
}

async function startViewSvc(env: SvcEnv): Promise<SvcHandle> {
  const { runtime, client, chan } = loadSvc(env);
  const server = await startSqlViewServer({
    dbPath: runtime.db_path,
    defs: () => runtime.view_defs,
    client,
    serverId: env.server_id || "view",
    chan,
  });
  return { stop: () => server.stop() };
}

export async function startSvcMain(
  argv: readonly string[],
  ctx: { readonly state_dir: string },
): Promise<{ readonly stop: () => Promise<void> } | null> {
  const name = argv[1] ?? "";
  if (!SVC_NAMES.includes(name)) {
    writeStderrText(
      `! err=E_CONTRACT_VIOLATION msg=${JSON.stringify(`unknown __svc ${name}; expected io|view; governance runs embedded in the daemon (capcli up)`)}\n`,
    );
    return null;
  }
  const env = readSvcEnv(ctx.state_dir);
  if (name === "io") return startIoSvc(env);
  return startViewSvc(env);
}

export async function runSvcMain(argv: readonly string[], ctx: { readonly state_dir: string }): Promise<ExitCode> {
  const handle = await startSvcMain(argv, ctx);
  if (handle === null) return EXIT_CODES.ERROR;
  await awaitShutdownStop(handle);
  return EXIT_CODES.OK;
}
