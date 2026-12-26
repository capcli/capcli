import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type EndpointBinding,
  type IoOutboxQuotaRecord,
  type IpcMethod,
  type JcsObject,
  type JcsValue,
  type ResourceSpec,
  type RuntimeEnv,
  type SimMode,
  type SystemLimits,
  type VaultBackend,
  type VaultRef,
  type VaultReloadResponse,
  type VaultScanResponse,
  type VaultSecretSetResponse,
  type WebhookServerHandle,
  createCapcliError,
  isVaultRef,
  outboxCompleteRequestCore,
  quotaRecordOfLeaseCore,
  stripUndefined,
  unknownArrayOf,
} from "@capcli/protocol";
import {
  ensurePrivateSocketDir,
  kernelSocketTransport,
  nowMs as runtimeNowMs,
  serveIpcSocket,
  sleepMs,
  stderrLog,
  timingSafeTokenEq,
} from "@capcli/runtime";
import { type WireClient, createWireClient, handleIpcFrame } from "@capcli/wire";
import type { IoHost, VaultCache, WebhookHost } from "./driver.types.js";
import { runIoOutboxTick } from "./io.wire.js";
import { findVaultLeakCore, redactVaultLiteralsCore } from "./secret-leak.core.js";
import {
  assertVaultBackendReady,
  createVaultCacheCore,
  reloadVaultCache,
  resolveAllVaultLiterals,
  resolveVaultSecrets,
  writeVaultSecret,
} from "./vault.wire.js";
import { type StartWebhookServerOptions, type WebhookServerEntry, startWebhookServer } from "./webhook.wire.js";

/**
 * io-server: sole vault.key owner, sole HTTP egress. Polls outbox.claim on
 * the kernel bus, decrypts vault secrets locally, runs IP-pinned HTTP with
 * the assertNoVaultLeak pre-reply gate, settles via outbox.complete
 * (E_SECRET_LEAK when the upstream echoes a secret). Also serves
 * vault.scan / vault.secret_set / vault.reload and the webhook + metrics
 * HTTP listener. Embedded mode injects store-backed claim/settle callbacks;
 * isolated mode (`__svc io`) talks to the kernel socket only.
 */

export interface IoVaultContext {
  readonly stateDir: string;
  readonly backend: () => VaultBackend;
  readonly cache: VaultCache;
  /** Vault refs declared by the active registry (scan covers files + these). */
  readonly vaultRefs: () => readonly VaultRef[];
}

export function createIoVaultContext(input: {
  readonly stateDir: string;
  readonly backend: VaultBackend | (() => VaultBackend);
  readonly vaultRefs?: (() => readonly VaultRef[]) | undefined;
  readonly cache?: VaultCache | undefined;
}): IoVaultContext {
  const backendInput = input.backend;
  return {
    stateDir: input.stateDir,
    backend: typeof backendInput === "function" ? backendInput : () => backendInput,
    cache: input.cache ?? createVaultCacheCore(),
    vaultRefs: input.vaultRefs ?? (() => []),
  };
}

export function vaultScanText(ctx: IoVaultContext, text: string): VaultScanResponse {
  const literals = resolveAllVaultLiterals(ctx.stateDir, ctx.vaultRefs(), { backend: ctx.backend() }, ctx.cache);
  const match = findVaultLeakCore(text, literals);
  if (match === null) return { leaked: false };
  return { leaked: true, redacted: redactVaultLiteralsCore(text, literals).text };
}

export async function handleVaultMethod(ctx: IoVaultContext, method: IpcMethod, params: JcsObject): Promise<JcsValue> {
  switch (method) {
    case "vault.scan": {
      const text = typeof params["text"] === "string" ? params["text"] : "";
      return stripUndefined({ ...vaultScanText(ctx, text) });
    }
    case "vault.secret_set": {
      const ref = typeof params["vault_ref"] === "string" ? params["vault_ref"] : "";
      if (!isVaultRef(ref))
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "vault_ref must be vault:// ref", culprit: "caller" });
      const secret = typeof params["secret"] === "string" ? params["secret"] : "";
      writeVaultSecret(ctx.stateDir, ref, secret, { backend: ctx.backend() }, ctx.cache);
      const res: VaultSecretSetResponse = {
        vault_ref: ref,
        set: true,
        vault_backend: assertVaultBackendReady(ctx.stateDir, ctx.backend()),
        source: "vault_file",
      };
      return stripUndefined({ ...res });
    }
    case "vault.reload": {
      const refs = unknownArrayOf(params["vault_refs"]).filter((v): v is VaultRef => typeof v === "string" && isVaultRef(v));
      const reloaded = reloadVaultCache(refs, ctx.stateDir, { backend: ctx.backend() }, ctx.cache);
      const res: VaultReloadResponse = {
        reloaded_count: reloaded.reloadedCount,
        vault_backend: reloaded.backend,
        env_sourced_refs: reloaded.envSourcedRefs,
      };
      return stripUndefined({ ...res });
    }
    default:
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `io-server does not serve ${method}`,
        culprit: "caller",
      });
  }
}

export interface StartIoServerOptions {
  readonly vault: IoVaultContext;
  readonly resourcesOf: () => Readonly<Record<string, ResourceSpec>>;
  readonly endpointsOf: () => Readonly<Record<string, EndpointBinding>>;
  readonly simModeOf: () => SimMode;
  readonly limitsOf?: (() => SystemLimits) | undefined;
  readonly envOf?: (() => RuntimeEnv) | undefined;
  readonly maxWorkersOf?: (() => number) | undefined;
  /** Kernel bus client (isolated). Embedded mode passes claim/host instead. */
  readonly client?: WireClient | undefined;
  readonly claim?: ((limit: number, nowMs: number) => Promise<readonly IoOutboxQuotaRecord[]>) | undefined;
  /** Embedded host overrides (settle/revoke/flush); vaultSecrets default to local vault. */
  readonly host?: Partial<IoHost> | undefined;
  readonly webhook?:
    | {
        readonly addr: string;
        readonly entries: () => readonly WebhookServerEntry[];
        readonly host: WebhookHost;
        readonly options: StartWebhookServerOptions;
      }
    | undefined;
  /** Serve vault.* + health on this chan socket (isolated peer channel). */
  readonly chanSocketPath?: string | undefined;
  readonly chanToken?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly pollMs?: number | undefined;
  readonly nowMsOf?: (() => number) | undefined;
}

export interface IoServerHandle {
  readonly host: IoHost;
  readonly tick: () => Promise<{ readonly processed: number }>;
  readonly vaultScan: (text: string) => VaultScanResponse;
  readonly handleVault: (method: IpcMethod, params: JcsObject) => Promise<JcsValue>;
  readonly stop: () => Promise<void>;
}

const buildIoHost = (options: StartIoServerOptions, vault: IoVaultContext): IoHost => {
  const client = options.client;
  return {
    settle:
      options.host?.settle ??
      (async (outboxId, result) => {
        if (client === undefined)
          throw createCapcliError({
            code: DiagCode.E_IO_UPSTREAM,
            remedy: "io-server settle requires a kernel client or embedded host",
            culprit: "engine",
            retryable: true,
          });
        await client.outboxComplete(outboxCompleteRequestCore(outboxId, result));
      }),
    ...(options.host?.revokePermit !== undefined ? { revokePermit: options.host.revokePermit } : {}),
    ...(options.host?.flushAtMostOnce !== undefined ? { flushAtMostOnce: options.host.flushAtMostOnce } : {}),
    vaultSecrets:
      options.host?.vaultSecrets ?? ((refs) => resolveVaultSecrets(refs, vault.stateDir, { backend: vault.backend() }, vault.cache)),
    limits: options.host?.limits ?? options.limitsOf ?? (() => DEFAULT_SYSTEM_LIMITS),
    env: options.host?.env ?? options.envOf ?? (() => "sim"),
  };
};

const buildIoClaim = (options: StartIoServerOptions): ((limit: number, nowMs: number) => Promise<readonly IoOutboxQuotaRecord[]>) => {
  if (options.claim !== undefined) return options.claim;
  const client = options.client;
  return async (limit: number): Promise<readonly IoOutboxQuotaRecord[]> => {
    if (client === undefined)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: "io-server claim requires a kernel client or embedded claim callback",
        culprit: "engine",
        retryable: true,
      });
    const resourceIds = Object.keys(options.resourcesOf());
    if (resourceIds.length === 0) return [];
    const { leases } = await client.outboxClaim({ resource_ids: resourceIds, limit });
    return leases.map(quotaRecordOfLeaseCore);
  };
};

export async function startIoServer(options: StartIoServerOptions): Promise<IoServerHandle> {
  const now = options.nowMsOf ?? runtimeNowMs;
  const vault = options.vault;
  const host = buildIoHost(options, vault);
  const claim = buildIoClaim(options);
  const tick = (): Promise<{ readonly processed: number }> =>
    runIoOutboxTick({
      host,
      claim,
      resources: options.resourcesOf(),
      endpoints: options.endpointsOf(),
      simMode: options.simModeOf(),
      maxWorkers: options.maxWorkersOf?.() ?? 4,
      nowMs: now(),
    });

  let stopped = false;
  let webhookHandle: WebhookServerHandle | null = null;
  if (options.webhook !== undefined) {
    webhookHandle = await startWebhookServer(
      options.webhook.host,
      options.webhook.addr,
      options.webhook.entries(),
      options.webhook.options,
    );
  }

  let chanHandle: { readonly stop: () => Promise<void> } | null = null;
  if (options.chanSocketPath !== undefined) {
    ensurePrivateSocketDir(options.dataDir ?? vault.stateDir);
    chanHandle = await serveIpcSocket(options.chanSocketPath, (frame) =>
      handleIpcFrame(
        frame,
        async (request) => {
          if (request.method === "health") return { ok: true, high_water_commit_seq: 0 };
          return handleVaultMethod(vault, request.method, request.params);
        },
        {
          ...(options.chanToken !== undefined ? { token: options.chanToken } : {}),
          compareToken: timingSafeTokenEq,
        },
      ),
    );
  }

  const pollMs = options.pollMs ?? 250;
  const pollLoop = async (): Promise<void> => {
    while (!stopped) {
      try {
        await tick();
      } catch (err) {
        stderrLog("io_tick_failed", { error: err instanceof Error ? err.message : String(err) });
      }
      await sleepMs(pollMs);
    }
  };
  const pollDone: Promise<void> | null = pollMs > 0 ? pollLoop() : null;

  return {
    host,
    tick,
    vaultScan: (text) => vaultScanText(vault, text),
    handleVault: (method, params) => handleVaultMethod(vault, method, params),
    stop: async () => {
      stopped = true;
      if (pollDone !== null) await Promise.race([pollDone, sleepMs(2_000)]);
      if (webhookHandle !== null) await webhookHandle.stop();
      if (chanHandle !== null) await chanHandle.stop();
    },
  };
}

/** Kernel bus client for isolated io-server from supervisor env. */
export function createIoKernelClient(input: {
  readonly kernelSocketPath: string;
  readonly dataDir: string;
  readonly token?: string | undefined;
}): WireClient {
  return createWireClient(kernelSocketTransport(input));
}

/**
 * Isolated webhook admission host: signature verification stays in
 * io-server; permit resolution + admission go over `webhook.admit` to the
 * kernel, which resolves the webhook permit by resource and checks it.
 */
export function createIsolatedWebhookHost(input: {
  readonly client: WireClient;
  readonly vaultSecrets: WebhookHost["vaultSecrets"];
  readonly maxWebhookBytes: () => number;
}): WebhookHost {
  return {
    resolveWebhookPermit: async (resourceId) => resourceId,
    admit: async (admission, nowMs) =>
      input.client.webhookAdmit({
        resource_id: admission.permit_id,
        target: admission.target,
        payload: admission.payload,
        signal_id: admission.signal_id,
        scope_key: admission.scope_key,
        ...(admission.dedup_key !== undefined ? { dedup_key: admission.dedup_key } : {}),
        now_ms: nowMs,
      }),
    vaultSecrets: input.vaultSecrets,
    maxWebhookBytes: input.maxWebhookBytes,
  };
}
