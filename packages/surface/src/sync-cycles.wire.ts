import { readActiveRegistry, readInstanceConfig, readRuntimeMeta, redactSecrets } from "@capcli/engine";
import {
  type AuthenticatedPermit,
  type CapcliTransportVerb,
  DiagCode,
  type ExternalViewSpec,
  FROZEN_LIMITS,
  type JcsObject,
  type QueryRouteRequest,
  type QueryRouteResult,
  RESERVED_VIEW_PARAMS,
  type RegistryJson,
  SecretLeakError,
  type StatusCommandOptions,
  type SyncFrameShape,
  TOKEN_CAGE,
  type VerbResult,
  assertJcsObject,
  assertViewRowLimitCore,
  canonicalizeJcs,
  extractErrCode,
  fromEntries,
  isJcsObject,
  objectEntries,
  parseExternalViewTargetCore,
  parseJcs,
  parseSignalTarget,
  stripUndefined,
} from "@capcli/protocol";
import { readPayloadText, sha256Hex } from "@capcli/runtime";
import { type ScopeMetadata, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
import { parseToken } from "@dyffr/viewsig";
import { createSurfaceBusClient } from "./bus.wire.js";
import {
  assertExternalViewQueryableCore,
  assertFieldsKnownCore,
  assertStatusModuleSliceCore,
  extractFenceTargetKeyCore,
  fail,
} from "./policy.core.js";
import { CAPS_VIEW_ENTRY, computeSnapshotSha, toCapsSyncEntitiesCore } from "./projection.core.js";
import { buildCapsSnapshot } from "./projection.wire.js";
import type { CapcliTransportDeps, EmitPreFlightResult, SyncCycleActor } from "./surface.types.js";
import { buildSyncCryptoProvider } from "./sync-cache.wire.js";
import { checkEmitIfState, runEntitySyncCycle, runQueryEntitySyncCycle } from "./sync-read.wire.js";
import {
  externalViewEntryCore,
  extractScopeParamsCore,
  resolveExternalViewSpecCore,
  resolveRegisteredViewEntryCore,
  scalarFenceColsCore,
} from "./sync.core.js";
import { loadWorkspaceSnapshot } from "./workspace-snapshot.wire.js";

export async function runCapsSyncCycle(args: {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly auth: AuthenticatedPermit;
  readonly scope_key: string;
  readonly opts: StatusCommandOptions;
  readonly effectiveTty: boolean;
}): Promise<VerbResult> {
  const { deps, input, auth, scope_key: scopeKey, opts, effectiveTty } = args;
  assertStatusModuleSliceCore(readActiveRegistry(deps.store), opts);
  const {
    caps: fullCaps,
    writeSeq,
    activeBundleSha,
  } = await buildCapsSnapshot(deps.store, auth, scopeKey, opts, deps.supervisor, Number.MAX_SAFE_INTEGER);
  const caps = opts.attention ? { ...fullCaps, servers: fullCaps.servers.filter((server) => server.status !== "up") } : fullCaps;
  const entities = toCapsSyncEntitiesCore(caps);
  assertFieldsKnownCore("caps", input.sync.fields, CAPS_VIEW_ENTRY);
  const params: JcsObject = {
    attention: Boolean(opts.attention),
    permit_id: auth.id,
    ...(opts.slice !== undefined ? { slice: opts.slice } : {}),
    ...(opts.module !== undefined ? { module: opts.module } : {}),
  };
  return runEntitySyncCycle(deps, input, {
    verb: "status",
    viewId: "caps",
    viewEntry: CAPS_VIEW_ENTRY,
    params,
    principal: auth.principal,
    scope_key: scopeKey,
    writeSeq,
    effectiveTty,
    activeBundleSha,
    maxBudgetDefault: TOKEN_CAGE.L2_CAPS_TOKENS,
    next_command: caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify",
    loadSnapshot: async () => ({
      items: entities,
      read_epoch: writeSeq,
      view_sha256: computeSnapshotSha("caps", entities, sha256Hex),
      pagination: { has_more: false, next_cursor: null },
    }),
    buildData: () => stripUndefined(caps),
  });
}

const RESERVED_PARAM_REMEDIES: Readonly<Record<string, string>> = {
  cursor: "view param cursor is reserved; paginate with --after <next_cursor>",
  cursor_priority: "view param cursor_priority is reserved; paginate with --after <next_cursor>",
  offset: "view param offset is not supported; paginate with --after <next_cursor> and params.limit",
  after: "view param after is not supported; paginate with --after <next_cursor>",
  scope_key: "view param scope_key is reserved; scope with --scope-key",
  cut_key: "view param cut_key is reserved",
};

function assertUnreservedViewParams(explicitParams: JcsObject): void {
  for (const key of Object.keys(RESERVED_PARAM_REMEDIES)) {
    if (Object.hasOwn(explicitParams, key)) fail(DiagCode.E_CONTRACT_VIOLATION, RESERVED_PARAM_REMEDIES[key] ?? key, { culprit: "caller" });
  }
  for (const key of RESERVED_VIEW_PARAMS) {
    if (key !== "limit" && Object.hasOwn(explicitParams, key))
      fail(DiagCode.E_CONTRACT_VIOLATION, `view param ${key} is reserved`, { culprit: "caller" });
  }
}

function resolveQueryParams(
  explicitParams: JcsObject,
  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
  limitArg: number | undefined,
): { readonly params: JcsObject; readonly limit: number | undefined } {
  assertUnreservedViewParams(explicitParams);
  const rawLimit = explicitParams["limit"];
  if (rawLimit === undefined) return { params: explicitParams, limit: limitArg };
  if (verb !== "query") fail(DiagCode.E_CONTRACT_VIOLATION, "params.limit is only valid for query; use --limit", { culprit: "caller" });
  const limit = assertViewRowLimitCore(
    rawLimit,
    DiagCode.E_CONTRACT_VIOLATION,
    `params.limit must be an integer 1..${FROZEN_LIMITS.MAX_VIEW_ROWS}`,
    "caller",
  );
  return { params: fromEntries(objectEntries(explicitParams).filter(([key]) => key !== "limit")), limit };
}

interface QueryCycleInput extends SyncCycleActor {
  readonly verb: Extract<CapcliTransportVerb, "query" | "inspect">;
  readonly viewId: string;
  readonly inspectParams: JcsObject;
}

export async function runQueryCycle(cycle: QueryCycleInput): Promise<VerbResult> {
  const { deps, input, verb, viewId, inspectParams, principal, scope_key: scopeKey, effectiveTty, limit } = cycle;
  const rawParams = input.args["params"];
  let explicitParams: JcsObject = {};
  if (typeof rawParams === "string") {
    try {
      explicitParams = assertJcsObject(parseJcs(rawParams));
    } catch {
      fail(DiagCode.E_CONTRACT_VIOLATION, `invalid params-json for ${verb} ${viewId}; expected a JSON object, @file, or - for stdin`, {
        culprit: "caller",
      });
    }
  } else if (rawParams !== undefined)
    fail(DiagCode.E_CONTRACT_VIOLATION, `invalid params for ${verb} ${viewId}; expected a JSON object`, { culprit: "caller" });
  const resolved = resolveQueryParams(explicitParams, verb, limit);
  if (verb === "query") assertExternalViewQueryableCore(readActiveRegistry(deps.store), viewId);
  if (verb === "query" && parseExternalViewTargetCore(viewId) !== undefined) {
    return runExternalQueryCycle({
      deps,
      input,
      target: viewId,
      params: { ...resolved.params, ...inspectParams },
      principal,
      scope_key: scopeKey,
      effectiveTty,
      limit: resolved.limit,
    });
  }
  const meta = readRuntimeMeta(deps.store);
  const registry = readActiveRegistry(deps.store);
  const viewEntry = resolveRegisteredViewEntryCore(registry, viewId);
  assertFieldsKnownCore(viewId, input.sync.fields, viewEntry);
  const params: JcsObject = { ...resolved.params, ...inspectParams };
  return runQueryEntitySyncCycle(deps, input, {
    verb,
    viewId,
    viewEntry,
    params,
    principal,
    scope_key: scopeKey,
    effectiveTty,
    meta,
    loadSnapshot: () =>
      loadWorkspaceSnapshot({
        store: deps.store,
        state_dir: deps.state_dir,
        viewId,
        scope_key: scopeKey,
        params,
        entry: viewEntry,
        afterKey: input.sync.after,
        activeBundleSha: meta.active_bundle_sha,
        limit: resolved.limit,
        supervisor: deps.supervisor,
      }),
    buildData: (viewSha256, pagination) => ({ view: viewId, view_sha256: viewSha256, pagination: { ...pagination } }),
  });
}

interface ExternalQueryInput extends SyncCycleActor {
  readonly target: string;
  readonly params: JcsObject;
}

async function routeQuery(deps: CapcliTransportDeps, req: QueryRouteRequest): Promise<QueryRouteResult> {
  if (deps.supervisor !== undefined) return deps.supervisor.query_route(req);
  try {
    return await createSurfaceBusClient(deps.state_dir).query_route(req);
  } catch (err) {
    const code = extractErrCode(err);
    if (code !== undefined && code !== DiagCode.E_IO_UPSTREAM) throw err;
    fail(
      DiagCode.E_IO_UPSTREAM,
      `view provider ${req.provider} unavailable: ${err instanceof Error ? err.message : String(err)}; is capcli up?`,
      { culprit: "engine", retryable: true },
    );
  }
}

async function assertNoVaultLeakViaIoServer(deps: CapcliTransportDeps, text: string): Promise<void> {
  const scan =
    deps.supervisor !== undefined
      ? await deps.supervisor.vault_scan(text)
      : await createSurfaceBusClient(deps.state_dir).vault_scan({ text });
  if (scan.leaked)
    throw new SecretLeakError(
      scan.confidence ?? "high",
      scan.kind ?? "raw",
      "engine",
      "external view rows contain a vault secret literal; quarantined by surface leak scan",
    );
}

export async function runExternalQueryCycle(cycle: ExternalQueryInput): Promise<VerbResult> {
  const { deps, input, target, params, principal, scope_key: scopeKey, effectiveTty } = cycle;
  const parsed = parseExternalViewTargetCore(target);
  if (parsed === undefined) fail(DiagCode.E_CONTRACT_VIOLATION, `invalid external view target ${target}`, { culprit: "caller" });
  const registry = readActiveRegistry(deps.store);
  assertExternalViewQueryableCore(registry, target);
  const spec: ExternalViewSpec = resolveExternalViewSpecCore(registry, target);
  const viewEntry = externalViewEntryCore(spec);
  assertFieldsKnownCore(target, input.sync.fields, viewEntry);
  const meta = readRuntimeMeta(deps.store);
  const config = readInstanceConfig(deps.store);
  const server = config.servers.find((entry) => entry.id === parsed.provider);
  const minCommitSeq = server?.read_after_write === true ? meta.commit_seq : undefined;
  const req: QueryRouteRequest = {
    provider: parsed.provider,
    view: parsed.view,
    scope_key: scopeKey,
    params,
    ...(spec.taint_policy === "clean_only" ? { max_taint: "clean" as const } : {}),
    ...(minCommitSeq !== undefined ? { min_commit_seq: minCommitSeq } : {}),
    ...(cycle.limit !== undefined ? { limit: cycle.limit } : {}),
    ...(input.sync.after !== undefined ? { cursor: input.sync.after } : {}),
  };
  const provider = await routeQuery(deps, req);
  if (req.max_taint === "clean" && provider.taint === "untrusted")
    fail(DiagCode.E_TAINT_REJECTED, `view ${target} returned untrusted taint above max_taint clean`, { culprit: "engine" });
  const redactedItems = provider.items.map((item) => {
    const redacted = redactSecrets(item, spec.row);
    return isJcsObject(redacted) ? redacted : item;
  });
  await assertNoVaultLeakViaIoServer(deps, canonicalizeJcs(redactedItems));
  const resultSha256 = sha256Hex(canonicalizeJcs(redactedItems));
  const viewSha256 = sha256Hex(canonicalizeJcs(stripUndefined({ ...spec, sim_mock: undefined })));
  const envelope: JcsObject = {
    view: target,
    view_sha256: viewSha256,
    result_sha256: resultSha256,
    read_epoch: provider.read_epoch,
    pagination: { ...provider.pagination },
  };
  return runQueryEntitySyncCycle(deps, input, {
    verb: "query",
    viewId: target,
    viewEntry,
    params,
    principal,
    scope_key: scopeKey,
    effectiveTty,
    meta,
    loadSnapshot: async () => ({
      items: redactedItems,
      read_epoch: provider.read_epoch,
      view_sha256: viewSha256,
      result_sha256: resultSha256,
      pagination: provider.pagination,
      taint: provider.taint,
      degraded: provider.degraded === true,
      quarantined_count: provider.quarantined_count ?? 0,
      stale_snapshot: provider.stale_snapshot === true,
    }),
    buildData: () => envelope,
  });
}

function resolveEmitFencePayload(input: {
  readonly rawPayload: JcsObject[string] | undefined;
  readonly fixtureName: JcsObject[string] | undefined;
  readonly target: string;
  readonly workspace_dir: string;
  readonly registry: RegistryJson | null;
  readonly remote: boolean;
}): JcsObject {
  const { rawPayload, fixtureName, target, workspace_dir, registry, remote } = input;
  if (typeof rawPayload === "string" && rawPayload.length > 0) {
    if (remote && rawPayload.startsWith("@")) {
      fail(DiagCode.E_CONTRACT_VIOLATION, "remote emit cannot reference server @file payloads", { culprit: "caller" });
    }
    const text = rawPayload.startsWith("@") ? readPayloadText(rawPayload.slice(1), workspace_dir) : rawPayload;
    return assertJcsObject(parseJcs(text));
  }
  if (isJcsObject(rawPayload)) return rawPayload;
  return resolveFixtureFencePayload(fixtureName, target, registry);
}

function resolveFixtureFencePayload(fixtureName: JcsObject[string] | undefined, target: string, registry: RegistryJson | null): JcsObject {
  if (typeof fixtureName !== "string" || registry === null || target.length === 0) return {};
  const parsedTarget = parseSignalTarget(target);
  if (parsedTarget.kind !== "cell") return {};
  const hit = registry.cells[parsedTarget.cell_id]?.fixtures.find((f) => f.name === fixtureName);
  if (hit === undefined) fail(DiagCode.E_NEEDS_INPUT, `unknown fixture ${fixtureName} on ${parsedTarget.cell_id}`);
  return isJcsObject(hit.payload) ? hit.payload : {};
}

export async function checkEmitPreFlight(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  principal: string,
  scopeKey: string,
): Promise<EmitPreFlightResult> {
  const meta = readRuntimeMeta(deps.store);
  const registry = readActiveRegistry(deps.store);
  const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
  const payloadObj = resolveEmitFencePayload({
    rawPayload: input.args["payload"],
    fixtureName: input.args["fixture"],
    target,
    workspace_dir: deps.workspace_dir,
    registry,
    remote: deps.mode === "remote",
  });
  const tok = parseToken(input.sync.ifState ?? "");
  if (tok === null) throw new ViewSigError("INVALID_TOKEN", "--if-state token is not a valid view signature token");
  const scope = tok.scope;
  if (scope === null || scope.length === 0) {
    throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
  }
  const sync_db = deps.sync_db_handle;
  const scopeMeta = sync_db.getScopeMeta(scope);
  if (scopeMeta === null) {
    throw new ViewSigError("SCOPE_MISMATCH", `unknown scope ${scope}`);
  }
  if (scopeMeta.command === "caps" || scopeMeta.command === "turns") {
    throw new ViewSigError("SCOPE_MISMATCH", `${scopeMeta.command} token cannot be used as --if-state fence`);
  }
  assertExternalViewQueryableCore(registry, scopeMeta.command);
  const viewEntry = resolveRegisteredViewEntryCore(registry, scopeMeta.command);
  const targetKey = extractFenceTargetKeyCore(target, payloadObj, viewEntry, registry);
  const scopedParams = extractScopeParamsCore(scopeMeta);
  return checkEmitIfState({
    session: {
      protocol_ver: deps.sync_db.protocol_ver,
      principal,
      scope_key: scopeKey,
      crypto: await buildSyncCryptoProvider(deps.sync_db_handle),
      sync_db: sync_db,
      active_bundle_sha: meta.active_bundle_sha ?? "",
    },
    tok,
    scopeMeta,
    entry: viewEntry,
    params: scopedParams,
    targetKey,
    requiredFields: scalarFenceColsCore(viewEntry),
    currentCas: String(meta.write_seq),
    loadSnapshot: () =>
      loadWorkspaceSnapshot({
        store: deps.store,
        state_dir: deps.state_dir,
        viewId: scopeMeta.command,
        scope_key: scopeKey,
        params: scopedParams,
        entry: viewEntry,
        afterKey: tok.viewSig?.afterKey,
        activeBundleSha: meta.active_bundle_sha,
        supervisor: deps.supervisor,
      }),
  });
}

export async function runPostEmitSyncFrame(args: {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly scopeMeta: ScopeMetadata;
  readonly principal: string;
  readonly scope_key: string;
  readonly effectiveTty: boolean;
}): Promise<{ readonly sync_frame: SyncFrameShape | undefined; readonly entities: readonly JcsObject[] | undefined }> {
  const { deps, input, scopeMeta, principal, scope_key: scopeKey, effectiveTty } = args;
  const viewId = scopeMeta.command;
  const nextInput: TransportInvocationInput = {
    ...input,
    args: { ...(input.args["out"] !== undefined ? { out: input.args["out"] } : {}), params: extractScopeParamsCore(scopeMeta) },
    sync: { ...input.sync, since: input.sync.ifState, ifState: undefined },
  };
  const cycle = await runQueryCycle({
    deps,
    input: nextInput,
    verb: "query",
    viewId,
    inspectParams: {},
    principal,
    scope_key: scopeKey,
    effectiveTty,
  });
  return { sync_frame: cycle.sync_frame, entities: cycle.render_entities };
}
