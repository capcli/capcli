import {
  type EngineStore,
  assertEnvMatch,
  authenticatePermit,
  handleLogSnapshot,
  handleLogTail,
  matchPermitRightCore,
  narrowScopeKey,
  readActiveBundle,
  readActiveRegistry,
  readInstanceConfig,
} from "@capcli/engine";
import { emitContractsDtsCore, loadStagedBundle } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  DiagCode,
  type JcsObject,
  type OutputFormat,
  SKILL_MD_FILE,
  type UpCommandOptions,
  type VerbResult,
  assertSha256Hex,
  decodeStruct,
  pickJsonField,
  stripBearerPrefix,
  utf8Bytes,
} from "@capcli/protocol";
import { decodeBase64, encodeBase64, nowMs, registerShutdownHook, writeConfinedFile } from "@capcli/runtime";
import { renderSkillMd } from "./assets.wire.js";
import { resolveWorkspaceMirror } from "./daemon-runtime.wire.js";
import { runUpDaemon } from "./daemon.wire.js";
import { uploadWorkspaceBlob } from "./data.wire.js";
import {
  assertKnownSliceOrModuleCore,
  fail,
  moduleIdsOfRegistryCore,
  parseLogSnapshotPayloadCore,
  parseLogTailPayloadCore,
  toJcsObjectCore,
  verbOk,
} from "./policy.core.js";
import { parseBundleSchemaPayloadCore, projectBundleSchemaCore } from "./projection.core.js";
import { openExistingStore, resolveDaemonBindSocket, scheduleAfterReply, trustedUidFromPeer } from "./rpc.wire.js";
import type { SurfaceContext, SyncDbHandle, UpBindPlan, UpCommandEmit } from "./surface.types.js";
import { openSyncCacheDb } from "./sync-cache.wire.js";
import { buildSyncDbConfig } from "./sync.core.js";
import { buildTransportDeps, invokeCapcliTransportWithFiles } from "./transport.wire.js";

const OPT_NON_EMPTY_STR = { kind: "string", optional: true, non_empty: true } as const;
const OPT_STR_ARR = { kind: "array", optional: true, items: { kind: "string", non_empty: true } } as const;

const LOG_SPEC_BASE = {
  scope_key: OPT_NON_EMPTY_STR,
  cell_types: OPT_STR_ARR,
  mode: OPT_NON_EMPTY_STR,
  limit: { kind: "int", optional: true, min: 1, max: 200 },
  max_taint: OPT_NON_EMPTY_STR,
} as const;

const CONTROL_PAYLOAD_SPECS = {
  blob_put: { b64: { kind: "string", non_empty: true }, scope_key: OPT_NON_EMPTY_STR, mime: OPT_NON_EMPTY_STR },
  worktree_sync: { bundle_sha: { kind: "string", optional: true, nullable: true }, slice: OPT_NON_EMPTY_STR },
  down: { mirror: { kind: "string", optional: true, nullable: true, non_empty: true } },
  "bundle.schema": { cell_types: OPT_STR_ARR, views: OPT_STR_ARR },
  "log.snapshot": { ...LOG_SPEC_BASE, after_key: OPT_NON_EMPTY_STR },
  "log.tail": { ...LOG_SPEC_BASE, after_seq: { kind: "int", optional: true, min: 0 } },
} as const;

const controlPayloadSpecOf = (verb: string): (typeof CONTROL_PAYLOAD_SPECS)[keyof typeof CONTROL_PAYLOAD_SPECS] | undefined => {
  for (const [known, spec] of Object.entries(CONTROL_PAYLOAD_SPECS)) if (known === verb) return spec;
  return undefined;
};

function assertControlPayload(verb: string, payload: JcsObject): void {
  const spec = controlPayloadSpecOf(verb);
  if (spec === undefined)
    fail(
      DiagCode.E_CONTRACT_VIOLATION,
      `unsupported control verb ${JSON.stringify(verb)}; valid verbs: blob_put|worktree_sync|down|bundle.schema|log.snapshot|log.tail`,
      { culprit: "caller" },
    );
  decodeStruct(payload, spec, { label: `${verb} payload` });
}

function handleDaemonBlobPut(store: EngineStore, permitScope: string, payload: JcsObject): JcsObject {
  const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
  if (b64.length === 0) fail(DiagCode.E_CONTRACT_VIOLATION, "blob_put requires non-empty b64", { culprit: "caller" });
  const reqScope = typeof payload["scope_key"] === "string" ? payload["scope_key"] : undefined;
  const mime = typeof payload["mime"] === "string" && payload["mime"].length > 0 ? payload["mime"] : undefined;
  const scopeKey = narrowScopeKey(permitScope, reqScope);
  return { sha256: uploadWorkspaceBlob(store, scopeKey, decodeBase64(b64), mime) };
}

function resolveWorktreeBundleSha(payload: JcsObject): string | undefined {
  const rawSha = payload["bundle_sha"];
  if (rawSha !== undefined && rawSha !== null && typeof rawSha !== "string")
    fail(DiagCode.E_CONTRACT_VIOLATION, "invalid bundle_sha", { culprit: "caller" });
  return typeof rawSha === "string" && rawSha.length > 0 ? assertSha256Hex(rawSha, "caller") : undefined;
}

const handleWorktreeSync = (activeStore: EngineStore, ctx: SurfaceContext, authRights: readonly string[], payload: JcsObject) => {
  if (!matchPermitRightCore(authRights, "verify") && !matchPermitRightCore(authRights, "apply")) {
    fail(DiagCode.E_PERMISSION_DENIED, "missing right verify or apply for worktree_sync");
  }
  const bundleSha = resolveWorktreeBundleSha(payload);
  const staged =
    bundleSha !== undefined ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha, readInstanceConfig(activeStore).env) : null;
  const activeBundle = staged === null ? readActiveBundle(activeStore).bundle : null;
  const reg = staged?.registry ?? readActiveRegistry(activeStore);
  const slice = typeof payload["slice"] === "string" && payload["slice"].length > 0 ? payload["slice"] : undefined;
  if (slice !== undefined)
    assertKnownSliceOrModuleCore(new Set(Object.keys(reg?.cells ?? {})), new Set(moduleIdsOfRegistryCore(reg)), slice);
  const sliceModule = slice !== undefined && moduleIdsOfRegistryCore(reg).includes(slice) ? slice : undefined;
  const contractsDts =
    sliceModule !== undefined && reg !== null
      ? emitContractsDtsCore(reg, { kind: "module", module_id: sliceModule }, reg.modules)
      : (staged?.contracts_dts ?? activeBundle?.contracts_dts ?? "");
  return {
    state_modified: false,
    data: {
      contracts_dts: contractsDts,
      ...(slice !== undefined ? { slice } : {}),
      ...(sliceModule !== undefined ? { module: sliceModule } : {}),
      client_files: { [SKILL_MD_FILE]: encodeBase64(utf8Bytes(renderSkillMd())) },
    },
  };
};

const handleBundleSchema = (activeStore: EngineStore, auth: AuthenticatedPermit, payload: JcsObject) => {
  const filters = parseBundleSchemaPayloadCore(payload);
  const registry = readActiveRegistry(activeStore);
  const projection = projectBundleSchemaCore({
    registry,
    bundle_sha256: registry?.bundle_sha256 ?? null,
    scopeKey: auth.scope_key,
    filters,
    matchRight: (requiredRight) => matchPermitRightCore(auth.rights, requiredRight),
  });
  return { state_modified: false, data: toJcsObjectCore({ ...projection }) };
};

const assertJournalRight = (auth: AuthenticatedPermit, verb: string): void => {
  if (!matchPermitRightCore(auth.rights, "view:journal")) fail(DiagCode.E_PERMISSION_DENIED, `${verb} requires the view:journal right`);
};

const logScopeKeys = (auth: AuthenticatedPermit, requestedScope: string | undefined): readonly string[] | undefined => {
  const effective = narrowScopeKey(auth.scope_key, requestedScope);
  return effective === "*" ? undefined : [effective];
};

const logRequestBase = (
  params: { readonly limit: number; readonly maxTaint: "clean" | "untrusted"; readonly cellTypes?: readonly string[] | undefined },
  scopeKeys: readonly string[] | undefined,
) => ({
  mode: "state" as const,
  limit: params.limit,
  max_taint: params.maxTaint,
  ...(params.cellTypes !== undefined ? { cell_types: params.cellTypes } : {}),
  ...(scopeKeys !== undefined ? { scope_keys: scopeKeys } : {}),
});

const handleLogSnapshotVerb = (activeStore: EngineStore, auth: AuthenticatedPermit, payload: JcsObject) => {
  const params = parseLogSnapshotPayloadCore(payload);
  assertJournalRight(auth, "log.snapshot");
  const result = handleLogSnapshot(activeStore, {
    ...logRequestBase(params, logScopeKeys(auth, params.scopeKey)),
    ...(params.afterKey !== undefined ? { after_key: params.afterKey } : {}),
  });
  return {
    state_modified: false,
    data: toJcsObjectCore({
      entries: result.entries,
      snapshot_commit_seq: result.snapshot_commit_seq,
      bundle_sha: result.bundle_sha,
      has_more: result.has_more ?? false,
      next_cursor: result.next_cursor ?? null,
    }),
  };
};

const handleLogTailVerb = (activeStore: EngineStore, auth: AuthenticatedPermit, payload: JcsObject) => {
  const params = parseLogTailPayloadCore(payload);
  assertJournalRight(auth, "log.tail");
  const result = handleLogTail(activeStore, { ...logRequestBase(params, logScopeKeys(auth, params.scopeKey)), after_seq: params.afterSeq });
  return { state_modified: false, data: toJcsObjectCore({ entries: result.entries, high_water_commit_seq: result.high_water_commit_seq }) };
};

export async function handleDaemonControlVerb(input: {
  readonly verb: string;
  readonly payload: JcsObject;
  readonly token: string | undefined;
  readonly activeStore: EngineStore;
  readonly ctx: SurfaceContext;
  readonly stopFn: (() => Promise<void>) | undefined;
}): Promise<{ readonly state_modified: boolean; readonly data: JcsObject }> {
  const { verb, payload, token, activeStore, ctx, stopFn } = input;
  const auth = authenticatePermit(activeStore, { bearer_token: stripBearerPrefix(token), host_uid: ctx.hostUid }, nowMs());
  assertControlPayload(verb, payload);
  const handlers: Readonly<Record<string, () => { readonly state_modified: boolean; readonly data: JcsObject }>> = {
    blob_put: () => {
      if (!matchPermitRightCore(auth.rights, "blob:put") && !auth.rights.some((r) => r === "*")) {
        fail(DiagCode.E_PERMISSION_DENIED, "blob_put requires the blob:put right");
      }
      return { state_modified: true, data: handleDaemonBlobPut(activeStore, auth.scope_key, payload) };
    },
    worktree_sync: () => handleWorktreeSync(activeStore, ctx, auth.rights, payload),
    "bundle.schema": () => handleBundleSchema(activeStore, auth, payload),
    "log.snapshot": () => handleLogSnapshotVerb(activeStore, auth, payload),
    "log.tail": () => handleLogTailVerb(activeStore, auth, payload),
    down: () => {
      if (auth.principal !== "human") fail(DiagCode.E_SCOPE_DENIED, "daemon shutdown requires human principal");
      if (auth.scope_key !== "*") fail(DiagCode.E_SCOPE_DENIED, "daemon shutdown requires root scope");
      if (stopFn === undefined)
        fail(DiagCode.E_IO_UPSTREAM, "daemon is still booting; down was not accepted, retry capcli down", {
          culprit: "engine",
          retryable: true,
        });
      scheduleAfterReply(stopFn);
      return { state_modified: false, data: { stopped: true } };
    },
  };
  const hit = Object.hasOwn(handlers, verb) ? handlers[verb] : undefined;
  if (hit === undefined) fail(DiagCode.E_CONTRACT_VIOLATION, `unsupported control verb ${verb}`);
  return hit();
}

export async function runUpCommand(
  ctx: SurfaceContext,
  opts: UpCommandOptions,
  format: OutputFormat | undefined,
  bind: UpBindPlan,
  emit: UpCommandEmit,
): Promise<VerbResult> {
  const { webhookAddr, rpcAddr, tls, allow_plaintext_non_loopback } = bind;
  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
  const store = openExistingStore(ctx, opts.env);
  let syncDbHandle: SyncDbHandle | undefined;
  let detach: (() => void) | undefined;
  let daemonStop: (() => Promise<void>) | undefined;
  try {
    syncDbHandle = await openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
    const handle = syncDbHandle;
    const env = assertEnvMatch(store, opts.env);
    const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, rpcAddr);
    const daemonCtx: SurfaceContext = { ...ctx, mode: "remote", endpoint: rpcEndpoint, hostUid: undefined };
    const d = await runUpDaemon(
      store,
      {
        env,
        workspaceDir: ctx.workspaceDir,
        stateDir: ctx.stateDir,
        mirrorUri,
        webhookAddr,
        rpcAddr,
        recovery: opts.recovery,
        tls,
        allow_plaintext_non_loopback,
        ...(ctx.selfExe !== undefined ? { selfExe: ctx.selfExe } : {}),
      },
      (input, archive, activeStore, supervisor, mirror, peerUid) =>
        invokeCapcliTransportWithFiles(
          buildTransportDeps({
            store: activeStore ?? store,
            syncDbHandle: handle,
            ctx: { ...daemonCtx, hostUid: trustedUidFromPeer(peerUid), supervisor, mirror },
            headers: {},
            isTty: false,
            mode: "remote",
            renderText: emit.render,
          }),
          input,
          archive,
        ),
      (verb, payload, token, activeStore, supervisor, mirror, peerUid) =>
        handleDaemonControlVerb({
          verb,
          payload,
          token,
          activeStore,
          ctx: { ...ctx, mode: "remote", hostUid: trustedUidFromPeer(peerUid), supervisor, mirror },
          stopFn: daemonStop,
        }),
    );
    daemonStop = d.stop;
    detach = registerShutdownHook(() => d.stop());
    const ready: VerbResult = verbOk("up", { rpc: d.rpcEndpoint, webhook: d.webhookAddr }, "capcli status");
    const readyData = opts.pick !== undefined ? { picked: pickJsonField(ready.data, opts.pick) } : ready.data;
    if (opts.out !== undefined)
      writeConfinedFile(ctx.workspaceDir, opts.out, utf8Bytes(JSON.stringify(readyData)), { mode: 0o644, dirMode: 0o755 });
    const readyText = renderReadyText({ opts, format, ready, readyData, emit, isTty: ctx.isTty });
    if (!opts.quiet) emit.writeLine(readyText);
    await d.waitUntilStopped();
    return verbOk("up", { stopped: true }, "capcli up");
  } catch (err) {
    await daemonStop?.().catch(() => undefined);
    throw err;
  } finally {
    detach?.();
    try {
      syncDbHandle?.close();
    } finally {
      store.close();
    }
  }
}

function renderReadyText(input: {
  readonly opts: UpCommandOptions;
  readonly format: OutputFormat | undefined;
  readonly ready: VerbResult;
  readonly readyData: VerbResult["data"];
  readonly emit: UpCommandEmit;
  readonly isTty: boolean;
}): string {
  const { opts, format, ready, readyData, emit, isTty } = input;
  if (opts.out !== undefined) return format === "json" ? JSON.stringify({ out: opts.out }) : `out=${JSON.stringify(opts.out)}`;
  if (format === "json") return JSON.stringify(readyData);
  return emit.render({ ...ready, data: readyData }, isTty && opts.no_color !== true);
}
