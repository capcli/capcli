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
  type VaultCheckResponse,
  type VaultRef,
  type VaultReloadResponse,
  type VaultScanResponse,
  type VaultSecretSetResponse,
  type WebhookEntry,
  type WebhookServerHandle,
  type WireServerHandle,
  type WireTransport,
  contractError,
  createCapcliError,
  decodeStruct,
  isVaultRef,
  outboxCompleteRequestCore,
  quotaRecordOfLeaseCore,
  stripUndefined,
} from "@capcli/protocol";
import { encodeBase64, nowMs, sleepMs, writeStderrJsonLog } from "@capcli/runtime";
import { type WireClient, handleIpcFrame } from "@capcli/wire";
import type { IoHost, VaultCache, WebhookHost } from "./driver.types.js";
import { runIoOutboxTick } from "./io.wire.js";
import { findVaultLeak, redactVaultLiteralsCore } from "./secret-leak.core.js";
import { createVaultCacheCore } from "./vault-policy.core.js";
import { assertVaultBackendReady, reloadVaultCache, resolveAllVaultLiterals, resolveVaultSecrets, writeVaultSecret } from "./vault.wire.js";
import { type StartWebhookServerOptions, startWebhookServer } from "./webhook.wire.js";

const decodeVaultRefs = (params: JcsObject, method: string): readonly VaultRef[] => {
  const { vault_refs } = decodeStruct(params, { vault_refs: { kind: "array", items: { kind: "string" } } }, { label: `${method} params` });
  const refs = vault_refs.filter(isVaultRef);
  if (refs.length !== vault_refs.length) throw contractError(`${method} vault_refs must be vault:// refs`);
  return refs;
};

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
  const literals = resolveAllVaultLiterals(ctx.stateDir, ctx.vaultRefs(), { backend: ctx.backend() }, ctx.cache);
  const match = findVaultLeak(text, literals, { encodeBase64, shortSecrets: "contextual" });
  if (match === null) return { leaked: false };
  return {
    leaked: true,
    redacted: redactVaultLiteralsCore(text, literals, encodeBase64).text,
    confidence: match.confidence,
    kind: match.kind,
  };
}

export async function handleVaultMethod(ctx: IoVaultContext, method: IpcMethod, params: JcsObject): Promise<JcsValue> {
  switch (method) {
    case "health": {
      decodeStruct(params, { server_id: { kind: "string", optional: true } }, { label: "health params" });
      return { ok: true, high_water_commit_seq: 0 };
    }
    case "vault.scan": {
      const { text } = decodeStruct(params, { text: { kind: "string" } }, { label: "vault.scan params" });
      return stripUndefined({ ...vaultScanText(ctx, text) });
    }
    case "vault.secret_set": {
      const { vault_ref: ref, secret } = decodeStruct(
        params,
        { vault_ref: { kind: "string" }, secret: { kind: "string" } },
        { label: "vault.secret_set params" },
      );
      if (!isVaultRef(ref))
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "vault_ref must be vault:// ref", culprit: "caller" });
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
      const refs = decodeVaultRefs(params, "vault.reload");
      const reloaded = reloadVaultCache(refs, ctx.stateDir, { backend: ctx.backend() }, ctx.cache);
      const res: VaultReloadResponse = {
        reloaded_count: reloaded.reloadedCount,
        vault_backend: reloaded.backend,
        env_sourced_refs: reloaded.envSourcedRefs,
      };
      return stripUndefined({ ...res });
    }
    case "vault.check": {
      const refs = decodeVaultRefs(params, "vault.check");
      resolveVaultSecrets(refs, ctx.stateDir, { backend: ctx.backend() }, ctx.cache);
      const res: VaultCheckResponse = { ok: true, checked_count: refs.length };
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
  readonly handleVault: (method: IpcMethod, params: JcsObject) => Promise<JcsValue>;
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
    : chan.serve((frame) => handleIpcFrame(frame, (request) => handleVaultMethod(vault, request.method, request.params), chan));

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
