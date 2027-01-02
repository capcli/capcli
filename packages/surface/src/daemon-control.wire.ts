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
import { loadStagedBundle } from "@capcli/engine";
import { emitContractsDtsCore } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  DiagCode,
  type JcsObject,
  type OutputFormat,
  SKILL_MD_FILE,
  type UpCommandOptions,
  type VerbResult,
  assertSha256Hex,
  contractFail,
  decodeStruct,
  pickJsonField,
  stripBearerPrefix,
  utf8Bytes,
} from "@capcli/protocol";
import { decodeBase64, encodeBase64, nowMs, registerShutdownHook, writeConfinedFile } from "@capcli/runtime";
import { SKILL_MD_CARD } from "./assets.wire.js";
import { openExistingStore, scheduleAfterReply } from "./bus.wire.js";
import { resolveWorkspaceMirror } from "./daemon-runtime.wire.js";
import { runUpDaemon } from "./daemon.wire.js";
import { uploadWorkspaceBlob } from "./data.wire.js";
import { assertKnownSliceOrModuleCore, fail, moduleIdsOfRegistryCore, toJcsObjectCore, verbOk } from "./policy.core.js";
import { parseBundleSchemaPayloadCore, projectBundleSchemaCore } from "./projection.core.js";
import { resolveDaemonBindSocket, trustedUidFromPeer } from "./rpc.wire.js";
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
} as const;

const HANDLER_DECODED_VERBS: readonly string[] = ["bundle.schema", "log.snapshot", "log.tail"];

const controlPayloadSpecOf = (verb: string): (typeof CONTROL_PAYLOAD_SPECS)[keyof typeof CONTROL_PAYLOAD_SPECS] | undefined => {
  for (const [known, spec] of Object.entries(CONTROL_PAYLOAD_SPECS)) if (known === verb) return spec;
  return undefined;
};

function assertControlPayload(verb: string, payload: JcsObject): void {
  if (HANDLER_DECODED_VERBS.includes(verb)) return;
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
    bundleSha !== undefined ? loadStagedBundle(`${ctx.state_dir}/public/bundles`, bundleSha, readInstanceConfig(activeStore).env) : null;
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
      client_files: { [SKILL_MD_FILE]: encodeBase64(utf8Bytes(SKILL_MD_CARD)) },
    },
  };
};

const handleBundleSchema = (activeStore: EngineStore, auth: AuthenticatedPermit, payload: JcsObject) => {
  const filters = parseBundleSchemaPayloadCore(payload);
  const registry = readActiveRegistry(activeStore);
  const projection = projectBundleSchemaCore({
    registry,
    bundle_sha256: registry?.bundle_sha256 ?? null,
    scope_key: auth.scope_key,
    filters,
    match_right: (requiredRight) => matchPermitRightCore(auth.rights, requiredRight),
  });
  return { state_modified: false, data: toJcsObjectCore({ ...projection }) };
};

const assertJournalRight = (auth: AuthenticatedPermit, verb: string): void => {
  if (!matchPermitRightCore(auth.rights, "view:journal")) fail(DiagCode.E_PERMISSION_DENIED, `${verb} requires the view:journal right`);
};

interface LogControlParams {
  readonly scope_key?: string | undefined;
  readonly cell_types?: readonly string[] | undefined;
  readonly limit: number;
  readonly max_taint: "clean" | "untrusted";
}

function parseLogPayloadCore(
  verb: "log.snapshot" | "log.tail",
  payload: JcsObject,
): LogControlParams & {
  readonly after_key?: string | undefined;
  readonly after_seq: number;
} {
  const decoded =
    verb === "log.snapshot"
      ? decodeStruct(payload, { ...LOG_SPEC_BASE, after_key: OPT_NON_EMPTY_STR }, { label: `${verb} payload` })
      : decodeStruct(payload, { ...LOG_SPEC_BASE, after_seq: { kind: "int", optional: true, min: 0 } }, { label: `${verb} payload` });
  if (decoded.mode === "history")
    fail(DiagCode.E_PERMISSION_DENIED, `${verb} mode history is not available on the control RPC; use mode state`, { culprit: "caller" });
  if (decoded.mode !== undefined && decoded.mode !== "state") contractFail(`${verb} payload mode must be "state"`);
  if (decoded.cell_types !== undefined && (decoded.cell_types.length === 0 || decoded.cell_types.some((item) => item.length === 0)))
    contractFail(`${verb} payload cell_types must be a non-empty array of non-empty strings`);
  if (decoded.max_taint !== undefined && decoded.max_taint !== "clean" && decoded.max_taint !== "untrusted")
    contractFail(`${verb} payload max_taint must be "clean" or "untrusted"`);
  return {
    ...(decoded.scope_key !== undefined ? { scope_key: decoded.scope_key } : {}),
    ...(decoded.cell_types !== undefined ? { cell_types: decoded.cell_types } : {}),
    limit: decoded.limit ?? 200,
    max_taint: decoded.max_taint === "untrusted" ? "untrusted" : "clean",
    ...("after_key" in decoded && decoded.after_key !== undefined ? { after_key: decoded.after_key } : {}),
    after_seq: "after_seq" in decoded ? (decoded.after_seq ?? 0) : 0,
  };
}

const logScopeKeys = (auth: AuthenticatedPermit, requestedScope: string | undefined): readonly string[] | undefined => {
  const effective = narrowScopeKey(auth.scope_key, requestedScope);
  return effective === "*" ? undefined : [effective];
};

const logRequestBase = (params: LogControlParams, scopeKeys: readonly string[] | undefined) => ({
  mode: "state" as const,
  limit: params.limit,
  max_taint: params.max_taint,
  ...(params.cell_types !== undefined ? { cell_types: params.cell_types } : {}),
  ...(scopeKeys !== undefined ? { scope_keys: scopeKeys } : {}),
});

const handleLogSnapshotVerb = (activeStore: EngineStore, auth: AuthenticatedPermit, payload: JcsObject) => {
  const params = parseLogPayloadCore("log.snapshot", payload);
  assertJournalRight(auth, "log.snapshot");
  const result = handleLogSnapshot(activeStore, {
    ...logRequestBase(params, logScopeKeys(auth, params.scope_key)),
    ...(params.after_key !== undefined ? { after_key: params.after_key } : {}),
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
  const params = parseLogPayloadCore("log.tail", payload);
  assertJournalRight(auth, "log.tail");
  const result = handleLogTail(activeStore, {
    ...logRequestBase(params, logScopeKeys(auth, params.scope_key)),
    after_seq: params.after_seq,
  });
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
  const auth = authenticatePermit(activeStore, { bearer_token: stripBearerPrefix(token), host_uid: ctx.host_uid }, nowMs());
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
  const { webhook_addr, rpc_addr: rpcAddr, tls, allow_plaintext_non_loopback } = bind;
  const mirrorUri = resolveWorkspaceMirror(ctx.workspace_dir, opts.mirror);
  const store = openExistingStore(ctx, opts.env);
  let sync_db_handle: SyncDbHandle | undefined;
  let detach: (() => void) | undefined;
  let daemonStop: (() => Promise<void>) | undefined;
  try {
    sync_db_handle = await openSyncCacheDb(buildSyncDbConfig(ctx.state_dir));
    const handle = sync_db_handle;
    const env = assertEnvMatch(store, opts.env);
    const rpc_endpoint = resolveDaemonBindSocket(ctx.state_dir, rpcAddr);
    const daemonCtx: SurfaceContext = { ...ctx, mode: "remote", endpoint: rpc_endpoint, host_uid: undefined };
    const d = await runUpDaemon(
      store,
      {
        env,
        workspace_dir: ctx.workspace_dir,
        state_dir: ctx.state_dir,
        mirror_uri: mirrorUri,
        webhook_addr: webhook_addr,
        rpc_addr: rpcAddr,
        recovery: opts.recovery,
        tls,
        allow_plaintext_non_loopback,
        ...(ctx.self_exe !== undefined ? { self_exe: ctx.self_exe } : {}),
      },
      (input, archive, activeStore, supervisor, mirror, peerUid) =>
        invokeCapcliTransportWithFiles(
          buildTransportDeps({
            store: activeStore ?? store,
            sync_db_handle: handle,
            ctx: { ...daemonCtx, host_uid: trustedUidFromPeer(peerUid), supervisor, mirror },
            headers: {},
            is_tty: false,
            mode: "remote",
            render_text: emit.render,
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
          ctx: { ...ctx, mode: "remote", host_uid: trustedUidFromPeer(peerUid), supervisor, mirror },
          stopFn: daemonStop,
        }),
    );
    daemonStop = d.stop;
    detach = registerShutdownHook(() => d.stop());
    const ready: VerbResult = verbOk("up", { rpc: d.rpc_endpoint, webhook: d.webhook_addr }, "capcli status");
    const readyData = opts.pick !== undefined ? { picked: pickJsonField(ready.data, opts.pick) } : ready.data;
    if (opts.out !== undefined)
      writeConfinedFile(ctx.workspace_dir, opts.out, utf8Bytes(JSON.stringify(readyData)), { mode: 0o644, dirMode: 0o755 });
    const readyText = renderReadyText({ opts, format, ready, readyData, emit, is_tty: ctx.is_tty });
    if (!opts.quiet) emit.write_line(readyText);
    await d.wait_until_stopped();
    return verbOk("up", { stopped: true }, "capcli up");
  } catch (err) {
    await daemonStop?.().catch(() => undefined);
    throw err;
  } finally {
    detach?.();
    try {
      sync_db_handle?.close();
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
  readonly is_tty: boolean;
}): string {
  const { opts, format, ready, readyData, emit, is_tty } = input;
  if (opts.out !== undefined) return format === "json" ? JSON.stringify({ out: opts.out }) : `out=${JSON.stringify(opts.out)}`;
  if (format === "json") return JSON.stringify(readyData);
  return emit.render({ ...ready, data: readyData }, is_tty && opts.no_color !== true);
}
