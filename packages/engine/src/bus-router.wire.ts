import {
  type BundleSwapRequest,
  type BundleSwapResponse,
  CapcliDomainError,
  DiagCode,
  type IpcMethod,
  type IpcRequestFrame,
  type IpcRequestMap,
  type IpcResponseMap,
  type JcsObject,
  type JcsValue,
  type ServerHealth,
  type ServerRegisterResponse,
  contractError,
  contractFail,
  createCapcliError,
  decodeIpcFrames,
  decodeIpcRequest,
  decodeIpcRequestFrame,
  decodeIpcResponse,
  encodeIpcFrame,
  optField,
  parseSignalTarget,
  toErrorPayload,
  toJcsValue,
} from "@capcli/protocol";
import { timingSafeTokenEq } from "@capcli/runtime";
import { type BusPeersOptions, createBusPeers } from "./bus-peers.wire.js";
import {
  type BusLifecycle,
  type IpcHandlerTable,
  type KernelBusHandler,
  type VaultIpcMethod,
  type VaultMethodCaller,
  assertBusRightCore,
  decodeIpcResponseOrUpstreamCore,
  hasOutboxClaimRightCore,
  ipcParamsOfCore,
  markServerRegisteredCore,
  rebuildingHealthCore,
  rightsForServerKindCore,
} from "./bus.core.js";
import { commitCutoverAtomic } from "./cutover.wire.js";
import { admitSignal } from "./dispatch-admit.wire.js";
import { requireRegistryMessageSpecCore } from "./dispatch-shared.core.js";
import type { EngineExecDeps, MirrorBinding } from "./driver.types.js";
import { handleLogSnapshot, handleLogTail } from "./log.wire.js";
import { shipMirrorForWrite } from "./mirror.wire.js";
import { authorizeOutbox, claimOutboxLeases, completeOutboxRequest } from "./outbox-ops.wire.js";
import { readWebhookPermit } from "./permit-table.wire.js";
import { assertPermitRowActiveCore } from "./permit.core.js";
import { readAppliedBundle, readRuntimeMeta } from "./store-meta.wire.js";
import type { EngineStore, ServerEntry } from "./store.types.js";
import { readActiveRegistry, readStoreCommitSeq } from "./store.wire.js";

export interface KernelBusOptions extends BusPeersOptions {
  readonly onBundleSwap?: ((req: BundleSwapRequest) => Promise<BundleSwapResponse>) | undefined;
  readonly flushMirror?: (() => Promise<void>) | undefined;
  readonly vaultHandler?: KernelBusHandler | undefined;
  readonly busToken?: string | undefined;
  readonly mirror?: MirrorBinding | undefined;
}

interface BusCallerContext {
  readonly serverId?: string | undefined;
  readonly rights?: readonly string[] | undefined;
}

interface KernelBus extends BusLifecycle {
  readonly handle: <M extends IpcMethod>(method: M, params: JcsObject, ctx?: BusCallerContext) => Promise<IpcResponseMap[M]>;
  readonly handleFrame: (frame: Uint8Array) => Promise<Uint8Array>;
  readonly servers: () => readonly ServerEntry[];
  readonly peerRequest: <M extends IpcMethod>(serverId: string, method: M, req: IpcRequestMap[M]) => Promise<IpcResponseMap[M]>;
  readonly kernelSocketPath: string;
  readonly start: () => Promise<void>;
}

export async function callEmbeddedVaultHandler<M extends VaultIpcMethod>(
  handler: KernelBusHandler,
  method: M,
  req: IpcRequestMap[M],
  rights: readonly string[],
): Promise<IpcResponseMap[M]> {
  const result = await handler[method](req, rights);
  return decodeIpcResponseOrUpstreamCore(method, toJcsValue(result), `vault handler ${method}`);
}

export function createKernelBus(store: EngineStore, options: KernelBusOptions): KernelBus {
  if (options.profile === "isolated" && options.vaultHandler !== undefined)
    throw contractError("vaultHandler is embedded-only; profile isolated routes vault operations to the io peer process");
  const peers = createBusPeers(store, options);
  const { entries, tokens, now } = peers;

  const vaultMethod: VaultMethodCaller = async (method, req, rights) => {
    if (options.profile !== "isolated" && options.vaultHandler !== undefined)
      return callEmbeddedVaultHandler(options.vaultHandler, method, req, rights);
    const io = [...entries.values()].find((entry) => entry.config.kind === "io");
    if (io === undefined)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: "no io-server registered for vault operation",
        culprit: "engine",
        retryable: true,
      });
    return peers.peerRequest(io.config, method, req);
  };

  const mirrorState = options.mirror === undefined ? undefined : { lease: options.mirror.lease };
  const busMirror: MirrorBinding | undefined =
    options.mirror === undefined || mirrorState === undefined
      ? undefined
      : {
          config: options.mirror.config,
          s3: options.mirror.s3,
          get lease() {
            return mirrorState.lease;
          },
          onLease: (lease) => {
            mirrorState.lease = lease;
            options.mirror?.onLease?.(lease);
          },
        };
  const engineDeps: EngineExecDeps = {
    mode: "isolated",
    mirror: busMirror ?? null,
    vaultScan: (text) => vaultMethod("vault.scan", { text }, ["vault:*"]),
    sqlViewQuery: null,
    requireVaultScan: false,
  };

  const outboxClaim: IpcHandlerTable["outbox.claim"] = async (req) => {
    const registry = readActiveRegistry(store);
    const flushMirror =
      options.flushMirror ??
      (busMirror !== undefined
        ? async (): Promise<void> => {
            await shipMirrorForWrite(store, busMirror, now());
          }
        : undefined);
    const leases = await claimOutboxLeases(store, req.resource_ids, req.limit, now(), {
      ...(flushMirror !== undefined ? { flushMirror } : {}),
      deliveryOf: (resourceId, op) => registry?.resources[resourceId]?.operations[op]?.delivery,
      rateLimitOf: (resourceId) => registry?.resources[resourceId]?.http.rate_limit,
    });
    return { leases };
  };

  const bundleSwap: IpcHandlerTable["bundle.swap"] = async (req) => {
    if (options.onBundleSwap !== undefined) return options.onBundleSwap(req);
    const meta = readRuntimeMeta(store);
    const applied = readAppliedBundle(store, req.bundle_sha256);
    if (applied === null)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `bundle.swap target ${req.bundle_sha256} is not an applied bundle; governance must stage it first`,
        culprit: "caller",
      });
    const result = await commitCutoverAtomic(
      store,
      {
        bundle: {
          bundle_sha256: applied.bundle_sha256,
          registry_json: applied.registry_json,
          contracts_dts: applied.contracts_dts,
          artifacts_zst: applied.artifacts_zst,
        },
        expected_base_sha: meta.active_bundle_sha,
        cell_upgrades: [],
        signal_upgrades: [],
        cell_indexes: {},
        cell_schema_vers: {},
        max_indexes: 0,
        now_ms: now(),
      },
      { direction: req.direction, schemaHash: req.schema_hash },
      busMirror,
    );
    for (const [id, entry] of entries) {
      if (entry.config.kind === "view" || entry.config.kind === "sql_view")
        entries.set(id, {
          ...entry,
          status: "rebuilding",
          health: entry.health === null ? null : rebuildingHealthCore(entry.health),
        });
    }
    const res: BundleSwapResponse = {
      commit_seq: result.commitSeq,
      from_sha: result.fromSha,
      to_sha: req.bundle_sha256,
      direction: req.direction,
      schema_hash: req.schema_hash,
    };
    return res;
  };

  const serverRegister: IpcHandlerTable["server.register"] = async (req) => {
    const entry = peers.entryOf(req.id);
    if (entry.config.kind !== req.kind)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `server ${req.id} registered kind ${req.kind} != configured ${entry.config.kind}`,
        culprit: "caller",
      });
    if (entry.config.kind === "sink" && req.views !== undefined && req.views.length > 0)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `server ${req.id} kind sink must not register views`,
        culprit: "caller",
      });
    if (req.health !== undefined && req.health.id !== undefined && req.health.id !== req.id)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `server ${req.id} heartbeat health id ${req.health.id} does not match`,
        culprit: "caller",
      });
    const registered = markServerRegisteredCore(entry, req.views, now());
    if (req.health !== undefined) {
      const heartbeat: ServerHealth = { ...req.health, id: req.id };
      entries.set(req.id, { ...registered, status: heartbeat.status, health: heartbeat });
    } else {
      entries.set(req.id, registered);
    }
    const res: ServerRegisterResponse = { registered: true, commit_seq: readStoreCommitSeq(store) };
    return res;
  };

  const webhookAdmit: IpcHandlerTable["webhook.admit"] = async (req) => {
    const permit = assertPermitRowActiveCore(readWebhookPermit(store, req.resource_id), "webhook permit", req.now_ms);
    const msgSpec = requireRegistryMessageSpecCore(
      readActiveRegistry(store),
      parseSignalTarget(req.target),
      `webhook.admit target ${req.target} has no registry message schema`,
    );
    return admitSignal(
      store,
      {
        target: req.target,
        payload: req.payload,
        schema: msgSpec.schema,
        permit_id: permit.id,
        signal_id: req.signal_id,
        taint: "untrusted",
        require_clean: msgSpec.require_clean,
        scope_key: req.scope_key,
        ...(req.dedup_key !== undefined ? { dedup_key: req.dedup_key, dedup_global: true } : {}),
      },
      req.now_ms,
      engineDeps,
    );
  };

  const handlers: IpcHandlerTable = {
    "log.snapshot": async (req) => handleLogSnapshot(store, req),
    "log.tail": async (req) => handleLogTail(store, req),
    "outbox.claim": outboxClaim,
    "outbox.complete": async (req) =>
      decodeIpcResponse(
        "outbox.complete",
        await completeOutboxRequest(store, ipcParamsOfCore("outbox.complete", req), {
          mirror: busMirror,
          nowMs: now(),
          ...(options.flushMirror !== undefined ? { flushMirror: options.flushMirror } : {}),
        }),
      ),
    "outbox.authorize": async (req, rights) => {
      const result = authorizeOutbox(store, req.io_id, now());
      if (result.resource_id !== null && !hasOutboxClaimRightCore(rights, result.resource_id))
        throw createCapcliError({
          code: DiagCode.E_PERMISSION_DENIED,
          remedy: `bus caller missing right outbox:claim:${result.resource_id}`,
          culprit: "caller",
        });
      return {
        authorized: result.authorized,
        ...optField("error_code", result.error_code),
      };
    },
    "bundle.swap": bundleSwap,
    "server.register": serverRegister,
    "query.route": async (req) => peers.queryRoute(req),
    health: async (req) => peers.health(req.server_id),
    repair: async (req) => peers.repair(req),
    "vault.scan": (req, rights) => vaultMethod("vault.scan", req, rights),
    "vault.secret_set": (req, rights) => vaultMethod("vault.secret_set", req, rights),
    "vault.reload": (req, rights) => vaultMethod("vault.reload", req, rights),
    "vault.check": (req, rights) => vaultMethod("vault.check", req, rights),
    "webhook.admit": webhookAdmit,
  };

  const handle = async <M extends IpcMethod>(method: M, params: JcsObject, ctx: BusCallerContext = {}): Promise<IpcResponseMap[M]> => {
    const rights =
      ctx.rights ??
      (ctx.serverId !== undefined && entries.has(ctx.serverId) ? rightsForServerKindCore(peers.entryOf(ctx.serverId).config.kind) : ["*"]);
    assertBusRightCore(rights, method, params);
    const req = decodeIpcRequest(method, params);
    return handlers[method](req, rights);
  };

  const callerContextOf = (request: IpcRequestFrame): BusCallerContext => {
    if (request.token === undefined) {
      if (options.busToken !== undefined || tokens.size > 0)
        throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "ipc channel token required", culprit: "caller" });
      return {};
    }
    const busMatch = options.busToken !== undefined && timingSafeTokenEq(options.busToken, request.token);
    let owner: string | undefined;
    for (const [token, serverId] of tokens) {
      if (timingSafeTokenEq(token, request.token)) owner = serverId;
    }
    if (busMatch) return { rights: ["*"] };
    if (owner !== undefined) return { serverId: owner };
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "ipc channel token mismatch", culprit: "caller" });
  };

  const handleFrame = async (frame: Uint8Array): Promise<Uint8Array> => {
    let id = "";
    let response: JcsValue;
    try {
      const decoded = decodeIpcFrames(frame);
      const value = decoded.values[0];
      if (value === undefined || decoded.values.length !== 1 || decoded.rest.byteLength > 0)
        contractFail("ipc transport must carry exactly one frame");
      const request: IpcRequestFrame = decodeIpcRequestFrame(value);
      id = request.id;
      const result = await handle(request.method, request.params, callerContextOf(request));
      response = { id, ok: true, result: toJcsValue(result) };
    } catch (err) {
      response = {
        id,
        ok: false,
        error: toJcsValue(toErrorPayload(err, { retryable: err instanceof CapcliDomainError ? err.diagnostic.retryable === true : true })),
      };
    }
    return encodeIpcFrame(response);
  };

  return {
    handle,
    handleFrame,
    registerEmbedded: peers.registerEmbedded,
    start: () => peers.start(handleFrame),
    stop: peers.stop,
    servers: () => [...entries.values()],
    kernelSocketPath: peers.kernelSocketPath,
    queryRoute: peers.queryRoute,
    health: peers.health,
    repair: peers.repair,
    peerRequest: (serverId, method, req) => peers.peerRequest(peers.entryOf(serverId).config, method, req),
    restartServer: peers.restartServer,
  };
}
