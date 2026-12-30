import {
  type BundleSwapRequest,
  type BundleSwapResponse,
  CapcliDomainError,
  DiagCode,
  type IpcMethod,
  type IpcRequestFrame,
  type JcsObject,
  type JcsValue,
  type JournalOutcome,
  type OutboxClaimRequest,
  type ServerHealth,
  type ServerRegisterResponse,
  type VaultScanResponse,
  contractError,
  contractFail,
  createCapcliError,
  decodeIpcFrames,
  decodeIpcRequestFrame,
  decodeSchemaMetaMapCore,
  encodeIpcFrame,
  isJcsObject,
  optField,
  optNum,
  optStr,
  optStrArr,
  parseSignalTarget,
  queryRouteRequestOfParamsCore,
  reqStr,
  serverHealthOfRawCore,
  toErrorPayload,
  toJcsValue,
  unknownArrayOf,
} from "@capcli/protocol";
import { timingSafeTokenEq } from "@capcli/runtime";
import { type BusPeersOptions, type EmbeddedServerHandler, createBusPeers, healthStatusOf } from "./bus-peers.wire.js";
import { assertBusRightCore, hasOutboxClaimRightCore, markServerRegisteredCore, rightsForServerKindCore } from "./bus.core.js";
import { commitCutoverAtomic } from "./cutover.wire.js";
import { admitSignal } from "./dispatch-admit.wire.js";
import { requireRegistryMessageSpecCore } from "./dispatch-shared.core.js";
import type { EngineHandleOptions, MirrorBinding } from "./driver.types.js";
import type { PeerOps } from "./driver.types.js";
import { handleLogSnapshot, handleLogTail } from "./log.wire.js";
import { shipMirrorForWrite } from "./mirror.wire.js";
import { authorizeOutbox, claimOutboxLeases, completeOutboxRequest } from "./outbox-ops.wire.js";
import { readWebhookPermit } from "./permit-table.wire.js";
import { assertPermitRowActiveCore } from "./permit.core.js";
import { readAppliedBundle, readRuntimeMeta } from "./store-meta.wire.js";
import type { EngineStore, ServerEntry } from "./store.types.js";
import { readActiveRegistry, readStoreCommitSeq } from "./store.wire.js";

export type { EmbeddedServerHandler };

export interface KernelBusOptions extends BusPeersOptions {
  readonly onBundleSwap?: ((req: BundleSwapRequest) => Promise<BundleSwapResponse>) | undefined;
  readonly flushMirror?: (() => Promise<void>) | undefined;
  readonly vaultHandler?: ((method: IpcMethod, params: JcsObject) => Promise<JcsValue>) | undefined;
  readonly busToken?: string | undefined;
  readonly mirror?: MirrorBinding | undefined;
}

interface BusCallerContext {
  readonly serverId?: string | undefined;
  readonly rights?: readonly string[] | undefined;
}

interface KernelBus extends PeerOps {
  readonly handle: (method: IpcMethod, params: JcsObject, ctx?: BusCallerContext) => Promise<JcsValue>;
  readonly handleFrame: (frame: Uint8Array) => Promise<Uint8Array>;
  readonly servers: () => readonly ServerEntry[];
  readonly peerRequest: (serverId: string, method: IpcMethod, params: JcsObject) => Promise<JcsValue>;
  readonly start: () => Promise<void>;
}

const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
  "committed",
  "denied",
  "cell_fault",
  "engine_fault",
  "cancelled",
  "cancelled_revoked",
  "dlq",
  "expired",
  "ambiguous",
];

const outcomesParam = (params: JcsObject): readonly JournalOutcome[] | undefined => {
  const raw: JcsValue | undefined = params["outcomes"];
  if (raw === undefined) return undefined;
  const rawItems: readonly unknown[] = unknownArrayOf(raw);
  const values = optStrArr(params, "outcomes");
  if (values === undefined || values.length !== rawItems.length)
    throw contractError("log.tail outcomes must be an array of journal outcome strings");
  for (const value of values) {
    if (!JOURNAL_OUTCOMES.some((outcome) => outcome === value))
      throw contractError(`log.tail outcomes entry ${value} is not a journal outcome`);
  }
  return JOURNAL_OUTCOMES.filter((outcome) => values.includes(outcome));
};

const logModeOf = (params: JcsObject): "state" | "history" => {
  const raw = params["mode"];
  if (raw === undefined || raw === "state") return "state";
  if (raw === "history") return "history";
  throw contractError(`log mode ${JSON.stringify(raw)} must be state or history`);
};

export function createKernelBus(store: EngineStore, options: KernelBusOptions): KernelBus {
  if (options.profile === "isolated" && options.vaultHandler !== undefined)
    throw contractError("vaultHandler is embedded-only; profile isolated routes vault operations to the io peer process");
  const peers = createBusPeers(store, options);
  const { entries, tokens, now } = peers;

  const vaultMethod = async (method: IpcMethod, params: JcsObject): Promise<JcsValue> => {
    if (options.profile !== "isolated" && options.vaultHandler !== undefined) return options.vaultHandler(method, params);
    const io = [...entries.values()].find((entry) => entry.config.kind === "io");
    if (io === undefined)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: "no io-server registered for vault operation",
        culprit: "engine",
        retryable: true,
      });
    return peers.peerRequest(io.config, method, params);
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
  const engineOptions: EngineHandleOptions = {
    ...(busMirror !== undefined ? { mirror: busMirror } : {}),
    vaultScan: async (text): Promise<VaultScanResponse> => {
      const raw = await vaultMethod("vault.scan", { text });
      const obj = isJcsObject(raw) ? raw : {};
      return {
        leaked: obj["leaked"] === true,
        ...(typeof obj["redacted"] === "string" ? { redacted: obj["redacted"] } : {}),
        ...(obj["confidence"] === "high" || obj["confidence"] === "low" ? { confidence: obj["confidence"] } : {}),
        ...(typeof obj["kind"] === "string" ? { kind: obj["kind"] } : {}),
      };
    },
  };

  const logFilterParams = (params: JcsObject) => {
    const cellTypes = optStrArr(params, "cell_types");
    const scopeKeys = optStrArr(params, "scope_keys");
    const metaTags = decodeSchemaMetaMapCore(params["meta_tags"]);
    return {
      ...(cellTypes !== undefined ? { cell_types: cellTypes } : {}),
      ...(scopeKeys !== undefined ? { scope_keys: scopeKeys } : {}),
      ...(metaTags !== undefined ? { meta_tags: metaTags } : {}),
    };
  };

  const logSnapshot = (params: JcsObject): JcsValue => {
    const limit = optNum(params, "limit");
    const afterKey = optStr(params, "after_key");
    const maxTaintRaw = optStr(params, "max_taint");
    if (maxTaintRaw !== undefined && maxTaintRaw !== "clean" && maxTaintRaw !== "untrusted")
      throw contractError(`log.snapshot max_taint ${JSON.stringify(maxTaintRaw)} must be clean or untrusted`);
    return toJcsValue(
      handleLogSnapshot(store, {
        mode: logModeOf(params),
        ...logFilterParams(params),
        ...optField("limit", limit),
        ...optField("after_key", afterKey),
        ...optField<"max_taint", "clean" | "untrusted">("max_taint", maxTaintRaw),
      }),
    );
  };

  const logTail = (params: JcsObject): JcsValue => {
    const outcomes = outcomesParam(params);
    return toJcsValue(
      handleLogTail(store, {
        after_seq: optNum(params, "after_seq") ?? 0,
        limit: optNum(params, "limit") ?? 100,
        mode: logModeOf(params),
        ...logFilterParams(params),
        ...(outcomes !== undefined ? { outcomes } : {}),
      }),
    );
  };

  const outboxClaim = async (params: JcsObject): Promise<JcsValue> => {
    const req: OutboxClaimRequest = {
      resource_ids: optStrArr(params, "resource_ids") ?? [],
      limit: optNum(params, "limit") ?? 1,
    };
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
    return toJcsValue({ leases });
  };

  const bundleSwap = async (params: JcsObject): Promise<JcsValue> => {
    const req: BundleSwapRequest = {
      bundle_sha256: reqStr(params, "bundle_sha256"),
      direction: params["direction"] === "rollback" ? "rollback" : "forward",
      schema_hash: reqStr(params, "schema_hash"),
    };
    if (options.onBundleSwap !== undefined) return toJcsValue(await options.onBundleSwap(req));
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
      if (entry.config.kind === "view" || entry.config.kind === "sql_view") entries.set(id, { ...entry, status: "rebuilding" });
    }
    const res: BundleSwapResponse = {
      commit_seq: result.commitSeq,
      from_sha: result.fromSha,
      to_sha: req.bundle_sha256,
      direction: req.direction,
      schema_hash: req.schema_hash,
    };
    return toJcsValue(res);
  };

  const serverRegister = (params: JcsObject): JcsValue => {
    const reqId = reqStr(params, "id");
    const reqKind = reqStr(params, "kind");
    const entry = peers.entryOf(reqId);
    if (entry.config.kind !== reqKind)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `server ${reqId} registered kind ${reqKind} != configured ${entry.config.kind}`,
        culprit: "caller",
      });
    const views = optStrArr(params, "views");
    if (entry.config.kind === "sink" && views !== undefined && views.length > 0)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `server ${reqId} kind sink must not register views`,
        culprit: "caller",
      });
    const registered = markServerRegisteredCore(entry, views, now());
    const rawHealth = params["health"];
    if (isJcsObject(rawHealth)) {
      const heartbeat: ServerHealth = {
        ...serverHealthOfRawCore(reqId, rawHealth),
        status: healthStatusOf(rawHealth),
      };
      entries.set(reqId, { ...registered, status: heartbeat.status ?? "up", health: heartbeat });
    } else {
      entries.set(reqId, registered);
    }
    const res: ServerRegisterResponse = { registered: true, commit_seq: readStoreCommitSeq(store) };
    return toJcsValue(res);
  };

  const webhookAdmit = async (params: JcsObject): Promise<JcsValue> => {
    const resourceId = reqStr(params, "resource_id");
    const target = reqStr(params, "target");
    const nowMs = optNum(params, "now_ms") ?? now();
    const permit = assertPermitRowActiveCore(readWebhookPermit(store, resourceId), "webhook permit", nowMs);
    const msgSpec = requireRegistryMessageSpecCore(
      readActiveRegistry(store),
      parseSignalTarget(target),
      `webhook.admit target ${target} has no registry message schema`,
    );
    const dedupKey = optStr(params, "dedup_key");
    const admitted = await admitSignal(
      store,
      {
        target,
        payload: params["payload"] ?? null,
        schema: msgSpec.schema,
        permit_id: permit.id,
        signal_id: reqStr(params, "signal_id"),
        taint: "untrusted",
        require_clean: msgSpec.require_clean,
        scope_key: reqStr(params, "scope_key"),
        ...(dedupKey !== undefined ? { dedup_key: dedupKey, dedup_global: true } : {}),
      },
      nowMs,
      engineOptions,
    );
    return toJcsValue(admitted);
  };

  type MethodHandler = (params: JcsObject, rights: readonly string[]) => Promise<JcsValue>;
  const handlers: Readonly<Record<IpcMethod, MethodHandler>> = {
    "log.snapshot": async (params) => logSnapshot(params),
    "log.tail": async (params) => logTail(params),
    "outbox.claim": outboxClaim,
    "outbox.complete": async (params) =>
      completeOutboxRequest(store, params, {
        mirror: busMirror,
        nowMs: now(),
        ...(options.flushMirror !== undefined ? { flushMirror: options.flushMirror } : {}),
      }),
    "outbox.authorize": async (params, rights) => {
      const result = authorizeOutbox(store, reqStr(params, "io_id"), now());
      if (result.resource_id !== null && !hasOutboxClaimRightCore(rights, result.resource_id))
        throw createCapcliError({
          code: DiagCode.E_PERMISSION_DENIED,
          remedy: `bus caller missing right outbox:claim:${result.resource_id}`,
          culprit: "caller",
        });
      return toJcsValue({
        authorized: result.authorized,
        ...(result.error_code !== undefined ? { error_code: result.error_code } : {}),
      });
    },
    "bundle.swap": bundleSwap,
    "server.register": async (params) => serverRegister(params),
    "query.route": async (params) => toJcsValue(await peers.queryRoute(queryRouteRequestOfParamsCore(params))),
    health: async (params) => toJcsValue(await peers.health(optStr(params, "server_id"))),
    repair: async (params) =>
      toJcsValue(
        await peers.repair({ provider: reqStr(params, "provider"), ...(params["drop_poison"] === true ? { drop_poison: true } : {}) }),
      ),
    "vault.scan": (params) => vaultMethod("vault.scan", params),
    "vault.secret_set": (params) => vaultMethod("vault.secret_set", params),
    "vault.reload": (params) => vaultMethod("vault.reload", params),
    "vault.check": (params) => vaultMethod("vault.check", params),
    "webhook.admit": webhookAdmit,
  };

  const handle = async (method: IpcMethod, params: JcsObject, ctx: BusCallerContext = {}): Promise<JcsValue> => {
    const rights =
      ctx.rights ??
      (ctx.serverId !== undefined && entries.has(ctx.serverId) ? rightsForServerKindCore(peers.entryOf(ctx.serverId).config.kind) : ["*"]);
    assertBusRightCore(rights, method, params);
    return handlers[method](params, rights);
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
      if (value === undefined || decoded.rest.byteLength > 0) contractFail("ipc transport must carry exactly one frame");
      const request: IpcRequestFrame = decodeIpcRequestFrame(value);
      id = request.id;
      response = { id, ok: true, result: await handle(request.method, request.params, callerContextOf(request)) };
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
    peerRequest: (serverId, method, params) => peers.peerRequest(peers.entryOf(serverId).config, method, params),
    restartServer: peers.restartServer,
  };
}
