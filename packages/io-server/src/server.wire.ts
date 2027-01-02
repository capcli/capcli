import { DEFAULT_SYSTEM_LIMITS, type EndpointBinding, type IoOutboxQuotaRecord, type IpcResponseMap } from "@capcli/protocol";
import type { JcsObject, ResourceSpec, RuntimeEnv, SimMode, SystemLimits, VaultBackend } from "@capcli/protocol";
import type { VaultMethod, VaultRef, VaultScanResponse, WebhookEntry, WebhookServerHandle } from "@capcli/protocol";
import { type WireServerHandle, type WireTransport, ioUpstreamRetryableError, outboxCompleteRequestCore } from "@capcli/protocol";
import { quotaRecordOfLeaseCore } from "@capcli/protocol";
import { nowMs, sha256Hex, sleepMs, writeStderrJsonLog } from "@capcli/runtime";
import { type IpcHandlerTable, type WireClient, createIpcServerRouter } from "@capcli/wire";
import type { IoHost, VaultCache, WebhookHost } from "./driver.types.js";
import { runIoOutboxTick } from "./io.wire.js";
import { createVaultCacheCore, findVaultLeak, redactVaultFormsCore } from "./vault.core.js";
import { assertVaultBackendReady, reloadVaultCache, resolveAllVaultLeakForms, resolveVaultSecrets } from "./vault.wire.js";
import { writeVaultSecret } from "./vault.wire.js";
import { type StartWebhookServerOptions, deriveWebhookDedupKeyCore, startWebhookServer } from "./webhook.wire.js";

export const deriveWebhookDedupKey = (resourceId: string, rawBody: string): string =>
  deriveWebhookDedupKeyCore(resourceId, {}, rawBody, sha256Hex);

type IoVaultContext = {
  readonly state_dir: string;
  readonly backend: () => VaultBackend;
  readonly cache: VaultCache;
  readonly vaultRefs: () => readonly VaultRef[];
};

export function createIoVaultContext(input: {
  readonly state_dir: string;
  readonly backend: VaultBackend | (() => VaultBackend);
  readonly vaultRefs?: (() => readonly VaultRef[]) | undefined;
  readonly cache?: VaultCache | undefined;
}): IoVaultContext {
  const backendInput = input.backend;
  return {
    state_dir: input.state_dir,
    backend: typeof backendInput === "function" ? backendInput : () => backendInput,
    cache: input.cache ?? createVaultCacheCore(),
    vaultRefs: input.vaultRefs ?? (() => []),
  };
}

export function vaultScanText(ctx: IoVaultContext, text: string): VaultScanResponse {
  const bundles = resolveAllVaultLeakForms(ctx.state_dir, ctx.vaultRefs(), { backend: ctx.backend() }, ctx.cache);
  const match = findVaultLeak(text, bundles, { shortSecrets: "contextual" });
  if (match === null) return { leaked: false };
  return { leaked: true, redacted: redactVaultFormsCore(text, bundles).text, confidence: match.confidence, kind: match.kind };
}

const vaultHandlers = (ctx: IoVaultContext): IpcHandlerTable<VaultMethod> => ({
  health: (req) => ({
    ...(req.server_id !== undefined ? { id: req.server_id } : {}),
    status: "up",
    ok: true,
    high_water_commit_seq: 0,
    lag_commit_seq: 0,
    quarantined_count: 0,
    degraded: false,
    rebuilding: false,
  }),
  "vault.scan": (req) => vaultScanText(ctx, req.text),
  "vault.secret_set": (req) => {
    writeVaultSecret(ctx.state_dir, req.vault_ref, req.secret, { backend: ctx.backend() }, ctx.cache);
    return {
      vault_ref: req.vault_ref,
      set: true,
      vault_backend: assertVaultBackendReady(ctx.state_dir, ctx.backend()),
      source: "vault_file",
    };
  },
  "vault.reload": (req) => {
    const reloaded = reloadVaultCache(req.vault_refs, ctx.state_dir, { backend: ctx.backend() }, ctx.cache);
    return { reloaded_count: reloaded.reloadedCount, vault_backend: reloaded.backend, env_sourced_refs: reloaded.envSourcedRefs };
  },
  "vault.check": (req) => {
    resolveVaultSecrets(req.vault_refs, ctx.state_dir, { backend: ctx.backend() }, ctx.cache);
    return { ok: true, checked_count: req.vault_refs.length };
  },
});

const vaultRouter = (ctx: IoVaultContext, chan?: Pick<WireTransport, "token" | "compare_token">) =>
  createIpcServerRouter<VaultMethod>(vaultHandlers(ctx), {
    server_label: "io-server",
    token: chan?.token,
    compare_token: chan?.compare_token,
  });

export async function handleVaultMethod<M extends VaultMethod>(
  ctx: IoVaultContext,
  method: M,
  params: JcsObject,
): Promise<IpcResponseMap[M]> {
  return vaultRouter(ctx).handle(method, params);
}

type StartIoServerOptions = {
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
  readonly chan?: Pick<WireTransport, "serve" | "token" | "compare_token"> | undefined;
  readonly pollMs?: number | undefined;
  readonly nowMsOf?: (() => number) | undefined;
};
type IoServerHandle = WireServerHandle & {
  readonly host: IoHost;
  readonly tick: () => Promise<{ readonly processed: number }>;
  readonly vaultScan: (text: string) => VaultScanResponse;
  readonly handleVault: <M extends VaultMethod>(method: M, params: JcsObject) => Promise<IpcResponseMap[M]>;
};

const buildIoHost = (options: StartIoServerOptions, vault: IoVaultContext): IoHost => {
  const client = options.client;
  const authorizeOutbox =
    options.host?.authorizeOutbox ??
    (client === undefined ? undefined : async (outboxId: string) => client.outbox_authorize({ io_id: outboxId }));
  return {
    settle:
      options.host?.settle ??
      (async (outboxId, result, _nowMs, generation) => {
        if (client === undefined) throw ioUpstreamRetryableError("io-server settle requires a kernel client or embedded host");
        await client.outbox_complete(outboxCompleteRequestCore(outboxId, result, generation));
      }),
    ...(authorizeOutbox !== undefined ? { authorizeOutbox } : {}),
    ...(options.host?.revokePermit !== undefined ? { revokePermit: options.host.revokePermit } : {}),
    ...(options.host?.flushAtMostOnce !== undefined ? { flushAtMostOnce: options.host.flushAtMostOnce } : {}),
    vaultSecrets:
      options.host?.vaultSecrets ?? ((refs) => resolveVaultSecrets(refs, vault.state_dir, { backend: vault.backend() }, vault.cache)),
    leakFormsCache: options.host?.leakFormsCache ?? vault.cache.leakForms,
    limits: options.host?.limits ?? options.limitsOf ?? (() => DEFAULT_SYSTEM_LIMITS),
    env: options.host?.env ?? options.envOf ?? (() => "sim"),
  };
};

const buildIoClaim = (options: StartIoServerOptions): ((limit: number, nowMs: number) => Promise<readonly IoOutboxQuotaRecord[]>) => {
  if (options.claim !== undefined) return options.claim;
  const client = options.client;
  return async (limit: number): Promise<readonly IoOutboxQuotaRecord[]> => {
    if (client === undefined) throw ioUpstreamRetryableError("io-server claim requires a kernel client or embedded claim callback");
    const resourceIds = Object.keys(options.resourcesOf());
    if (resourceIds.length === 0) return [];
    const { leases } = await client.outbox_claim({ resource_ids: resourceIds, limit });
    return leases.map(quotaRecordOfLeaseCore);
  };
};

export async function startIoServer(options: StartIoServerOptions): Promise<IoServerHandle> {
  const now = options.nowMsOf ?? nowMs;
  const vault = options.vault;
  const host = buildIoHost(options, vault);
  const claim = buildIoClaim(options);
  const router = vaultRouter(vault, options.chan);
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
  if (options.webhook !== undefined)
    webhookHandle = await startWebhookServer(
      options.webhook.host,
      options.webhook.addr,
      options.webhook.entries(),
      options.webhook.options,
    );
  const chanHandle = options.chan === undefined ? null : await options.chan.serve(router.handle_frame);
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
    handleVault: (method, params) => router.handle(method, params),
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
      input.client.webhook_admit({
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
