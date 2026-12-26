import { DiagCode, EXIT_CODES, type ExitCode, FROZEN_LIMITS, createCapcliError } from "@capcli/protocol";
import { readEnvVar, serveIpcSocket, sleepMs, timingSafeTokenEq, writeStderrText } from "@capcli/runtime";
import { type SurfaceContext, loadSvcRuntime } from "@capcli/surface";

/**
 * Hidden multi-call server entrypoints: `capcli __svc io|view|gov|surface`.
 * Not a public verb: absent from help and the verb contract, rejected by the
 * public parser. Supervisor spawns these with the channel env contract
 * (CAPCLI_CHAN_SOCKET / CAPCLI_CHAN_TOKEN / CAPCLI_SERVER_DATA_DIR /
 * CAPCLI_KERNEL_SOCKET / CAPCLI_STATE_DIR / CAPCLI_SERVER_ID).
 * io/view load the real registry/instance from the state dir (read-only)
 * and serve vault/webhooks and SQL view defs respectively. gov verify/apply
 * runs embedded in the surface daemon (signing key stays daemon-side), so
 * `__svc gov` is a registered health peer only; `__svc surface` is the
 * daemon itself (`capcli up`).
 */

export const SVC_NAMES: readonly string[] = ["io", "view", "gov", "surface"];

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
    ...(runtime.webhooks.length > 0
      ? {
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
              // Engine metrics rendering is surface-owned; isolated io serves
              // an empty exposition rather than fabricating numbers.
              renderMetrics: () => "# capcli io-server (isolated): engine metrics are served by the surface daemon\n",
            },
          },
        }
      : {}),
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

async function runGovSvc(env: SvcEnv): Promise<ExitCode> {
  // gov-server verify/apply runs embedded in the surface daemon (signing key
  // stays daemon-side); the multi-call peer serves health on its channel,
  // registers with the kernel, and stays supervised.
  const { createIoKernelClient, handleIpcFrame } = await import("@capcli/io-server");
  if (env.chanSocket.length > 0) {
    await serveIpcSocket(env.chanSocket, (frame) =>
      handleIpcFrame(
        frame,
        async (request) => {
          if (request.method === "health") return { ok: true, high_water_commit_seq: 0 };
          throw createCapcliError({
            code: DiagCode.E_CONTRACT_VIOLATION,
            remedy: `gov peer does not serve ${request.method}; governance runs embedded in the daemon`,
            culprit: "caller",
          });
        },
        {
          ...(env.chanToken.length > 0 ? { token: env.chanToken } : {}),
          compareToken: timingSafeTokenEq,
        },
      ),
    );
  }
  const client = createIoKernelClient({
    kernelSocketPath: env.kernelSocket,
    dataDir: env.dataDir,
    ...(env.chanToken.length > 0 ? { token: env.chanToken } : {}),
  });
  await client.serverRegister({ id: env.serverId || "gov", kind: "gov" }).catch(() => undefined);
  return stayAlive();
}

export async function runSvcMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
  const name = argv[1] ?? "";
  if (!SVC_NAMES.includes(name)) {
    writeStderrText(`! err=E_CONTRACT_VIOLATION msg=${JSON.stringify(`unknown __svc ${name}; expected io|view|gov|surface`)}\n`);
    return EXIT_CODES.ERROR;
  }
  if (name === "surface") {
    // surface-server is the daemon itself (`capcli up`); supervisor spawns that directly.
    writeStderrText(`! err=E_CONTRACT_VIOLATION msg=${JSON.stringify("__svc surface is capcli up")}\n`);
    return EXIT_CODES.ERROR;
  }
  const env = readSvcEnv(ctx.stateDir);
  if (name === "io") return runIoSvc(env);
  if (name === "view") return runViewSvc(env);
  return runGovSvc(env);
}
