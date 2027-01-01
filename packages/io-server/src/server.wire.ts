import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type EndpointBinding,
  type IoOutboxQuotaRecord,
  type IpcRequestMap,
  type IpcResponseMap,
  type JcsObject,
  type ResourceSpec,
  type RuntimeEnv,
  type SimMode,
  type SystemLimits,
  type VaultBackend,
  type VaultRef,
  type VaultScanResponse,
  type WebhookEntry,
  type WebhookServerHandle,
  type WireServerHandle,
  type WireTransport,
  createCapcliError,
  decodeIpcRequest,
  outboxCompleteRequestCore,
  quotaRecordOfLeaseCore,
  stripUndefined,
} from "@capcli/protocol";
import { nowMs, sleepMs, writeStderrJsonLog } from "@capcli/runtime";
import { type WireClient, handleIpcFrame } from "@capcli/wire";
import type { IoHost, VaultCache, WebhookHost } from "./driver.types.js";
import { runIoOutboxTick } from "./io.wire.js";
import { findVaultLeak, redactVaultFormsCore } from "./secret-leak.core.js";
import { createVaultCacheCore } from "./vault-policy.core.js";
import {
  assertVaultBackendReady,
  reloadVaultCache,
  resolveAllVaultLeakForms,
  resolveVaultSecrets,
  writeVaultSecret,
} from "./vault.wire.js";
import { type StartWebhookServerOptions, startWebhookServer } from "./webhook.wire.js";

export type VaultMethod = "health" | "vault.scan" | "vault.secret_set" | "vault.reload" | "vault.check";

interface IoVaultContext {
  readonly stateDir: string;
  readonly backend: () => VaultBackend;
  readonly cache: VaultCache;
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
  const bundles = resolveAllVaultLeakForms(ctx.stateDir, ctx.vaultRefs(), { backend: ctx.backend() }, ctx.cache);
  const match = findVaultLeak(text, bundles, { shortSecrets: "contextual" });
  if (match === null) return { leaked: false };
  return {
    leaked: true,
    redacted: redactVaultFormsCore(text, bundles).text,
    confidence: match.confidence,
    kind: match.kind,
  };
}

type VaultHandlers = {
  readonly [M in VaultMethod]: (ctx: IoVaultContext, req: IpcRequestMap[M]) => IpcResponseMap[M];
};

const VAULT_HANDLERS: VaultHandlers = {
  health: (_ctx, req) => ({
    ...(req.server_id !== undefined ? { id: req.server_id } : {}),
    status: "up",
    ok: true,
    high_water_commit_seq: 0,
    lag_commit_seq: 0,
    quarantined_count: 0,
    degraded: false,
    rebuilding: false,
  }),
  "vault.scan": (ctx, req) => vaultScanText(ctx, req.text),
  "vault.secret_set": (ctx, req) => {
    writeVaultSecret(ctx.stateDir, req.vault_ref, req.secret, { backend: ctx.backend() }, ctx.cache);
    return {
      vault_ref: req.vault_ref,
      set: true,
      vault_backend: assertVaultBackendReady(ctx.stateDir, ctx.backend()),
      source: "vault_file",
    };
  },
  "vault.reload": (ctx, req) => {
    const reloaded = reloadVaultCache(req.vault_refs, ctx.stateDir, { backend: ctx.backend() }, ctx.cache);
    return {
      reloaded_count: reloaded.reloadedCount,
      vault_backend: reloaded.backend,
      env_sourced_refs: reloaded.envSourcedRefs,
    };
  },
  "vault.check": (ctx, req) => {
    resolveVaultSecrets(req.vault_refs, ctx.stateDir, { backend: ctx.backend() }, ctx.cache);
    return { ok: true, checked_count: req.vault_refs.length };
  },
};

export async function handleVaultMethod<M extends VaultMethod>(
  ctx: IoVaultContext,
  method: M,
  params: JcsObject,
): Promise<IpcResponseMap[M]> {
  return VAULT_HANDLERS[method](ctx, decodeIpcRequest(method, params));
}

interface StartIoServerOptions {
  readonly vault: IoVaultContext;
  readonly resourcesOf: () => Readonly<Record<string, ResourceSpec>>;
  readonly endpointsOf: () => Readonly<Record<string, EndpointBinding>>;
  readonly simModeOf: () => SimMode;
  readonly limitsOf?: (() => SystemLimits) | undefined;
  readonly envOf?: (() => RuntimeEnv) | undefined;
  readonly maxWorkersOf?: (() => number) | undefined;
  readonly client?: WireClient | undefined;
  readonly claim?: ((limit: number, nowMs: number) => Promise<readonly IoOutboxQuotaRecord[]>) | undefined;
  readonly host?: Partial<IoHost> | undefined;
  readonly webhook?:
    | {
        readonly addr: string;
        readonly entries: () => readonly WebhookEntry[];
        readonly host: WebhookHost;
        readonly options: StartWebhookServerOptions;
      }
    | undefined;
  readonly chan?: Pick<WireTransport, "serve" | "token" | "compareToken"> | undefined;
  readonly pollMs?: number | undefined;
  readonly nowMsOf?: (() => number) | undefined;
}

interface IoServerHandle extends WireServerHandle {
  readonly host: IoHost;
  readonly tick: () => Promise<{ readonly processed: number }>;
  readonly vaultScan: (text: string) => VaultScanResponse;
  readonly handleVault: <M extends VaultMethod>(method: M, params: JcsObject) => Promise<IpcResponseMap[M]>;
}

const authorizeOutboxSlot = (options: StartIoServerOptions): Pick<IoHost, "authorizeOutbox"> => {
  if (options.host?.authorizeOutbox !== undefined) return { authorizeOutbox: options.host.authorizeOutbox };
  const client = options.client;
  if (client === undefined) return {};
  return { authorizeOutbox: async (outboxId: string) => client.outboxAuthorize({ io_id: outboxId }) };
};

const buildIoHost = (options: StartIoServerOptions, vault: IoVaultContext): IoHost => {
  const client = options.client;
  return {
    settle:
      options.host?.settle ??
      (async (outboxId, result, _nowMs, generation) => {
        if (client === undefined)
          throw createCapcliError({
            code: DiagCode.E_IO_UPSTREAM,
            remedy: "io-server settle requires a kernel client or embedded host",
            culprit: "engine",
            retryable: true,
          });
        await client.outboxComplete(outboxCompleteRequestCore(outboxId, result, generation));
      }),
    ...authorizeOutboxSlot(options),
    ...(options.host?.revokePermit !== undefined ? { revokePermit: options.host.revokePermit } : {}),
    ...(options.host?.flushAtMostOnce !== undefined ? { flushAtMostOnce: options.host.flushAtMostOnce } : {}),
    vaultSecrets:
      options.host?.vaultSecrets ?? ((refs) => resolveVaultSecrets(refs, vault.stateDir, { backend: vault.backend() }, vault.cache)),
    leakFormsCache: options.host?.leakFormsCache ?? vault.cache.leakForms,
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

const serveVaultChan = async (vault: IoVaultContext, chan: StartIoServerOptions["chan"]): Promise<WireServerHandle | null> =>
  chan === undefined
    ? null
    : chan.serve((frame) =>
        handleIpcFrame(
          frame,
          async (request) => {
            switch (request.method) {
              case "health":
              case "vault.scan":
              case "vault.secret_set":
              case "vault.reload":
              case "vault.check":
                return stripUndefined({ ...(await handleVaultMethod(vault, request.method, request.params)) });
              default:
                throw createCapcliError({
                  code: DiagCode.E_CONTRACT_VIOLATION,
                  remedy: `io-server does not serve ${request.method}`,
                  culprit: "caller",
                });
            }
          },
          chan,
        ),
      );

export async function startIoServer(options: StartIoServerOptions): Promise<IoServerHandle> {
  const now = options.nowMsOf ?? nowMs;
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

  const chanHandle = await serveVaultChan(vault, options.chan);

  const pollMs = options.pollMs ?? 250;
  const pollLoop = async (): Promise<void> => {
    while (!stopped) {
      try {
        await tick();
      } catch (err) {
        writeStderrJsonLog("io_tick_failed", { error: err instanceof Error ? err.message : String(err) });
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
