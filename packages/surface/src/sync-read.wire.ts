import { isDefaultViewIdCore } from "@capcli/governance";
import {
  type CapcliTransportVerb,
  DiagCode,
  type DiagnosticCode,
  type JcsObject,
  TOKEN_CAGE,
  type VerbResult,
  type ViewFenceSpec,
  type ViewSpec,
  hasRequestedOutFileCore,
} from "@capcli/protocol";
import { type FrameResult, type ViewOptions, bindEntityPolicy, computeScope, createCodec, projectSync } from "@dyffr/codec";
import {
  type CompiledEntityPolicy,
  type EntityRecord,
  type FieldsRegistry,
  type JsonObject,
  type ParsedToken,
  type ScopeMetadata,
  type TransportInvocationInput,
  ViewSigError,
} from "@dyffr/contracts";
import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
import { assertScopeCompatible, assertVisible, createFieldsRegistry, decodeFieldsTag, parseToken } from "@dyffr/viewsig";
import { mergeBoundaryPaginationCore, verbOk, withCursorFooterCore, withFrameMetaCore } from "./policy.core.js";
import type {
  CachedBaselineRecord,
  CapcliTransportDeps,
  EmitPreFlightResult,
  SyncReadCycleInput,
  SyncReadCycleResult,
  SyncScopeMeta,
  SyncSession,
  SyncSnapshotPayload,
} from "./surface.types.js";
import { buildSyncCryptoProvider } from "./sync-cache.wire.js";
import {
  buildAuthzIdentityCore,
  buildAuthzIdentityKeyCore,
  buildQueryFiltersCore,
  buildSyncViewOptionsCore,
  compileEntityPolicyConfigCore,
  enforceHeadlessBudget,
  mapViewSigCode,
  mergeFenceFieldsCore,
  mergeKnownFieldsCore,
} from "./sync.core.js";

export function buildSyncScopeMeta(input: {
  readonly session: SyncSession;
  readonly entry: ViewSpec;
  readonly viewId: string;
  readonly params: JsonObject;
}): SyncScopeMeta {
  const { session, entry, viewId, params } = input;
  const { protocolVer, principal, scopeKey, crypto } = session;
  const policyConfig = compileEntityPolicyConfigCore(entry);
  const policy = bindEntityPolicy(viewId, policyConfig, policyConfig.knownPaths);
  const codec = createCodec(policy, { crypto, protocolVer });
  const authz = buildAuthzIdentityCore(principal, scopeKey);
  const filters = buildQueryFiltersCore(viewId, scopeKey, params);
  const scope = computeScope(protocolVer, viewId, filters, authz, codec.schemaHash);
  return { viewId, registryView: entry, policy, codec, scope };
}

export const isStaleBaseline = (record: CachedBaselineRecord, activeBundleSha: string): boolean => record.bundle_sha !== activeBundleSha;

interface SaveSyncStateInput {
  readonly session: SyncSession;
  readonly scopeMeta: ScopeMetadata;
  readonly fieldsEntry: FrameResult["fieldsEntry"];
  readonly state_digest: string;
  readonly cas: string;
  readonly entities: readonly JsonObject[];
  readonly read_epoch: number;
}

export function saveSyncState(input: SaveSyncStateInput): void {
  const { session, scopeMeta, fieldsEntry, state_digest, cas, entities, read_epoch } = input;
  const knownFields = mergeKnownFieldsCore(scopeMeta.known_fields, fieldsEntry);
  session.syncDb.putState(
    { ...scopeMeta, ...(knownFields !== undefined ? { known_fields: knownFields } : {}) },
    { scope: scopeMeta.scope, state_digest, cas, entities, read_epoch, bundle_sha: session.active_bundle_sha },
  );
}

async function assertSyncScopeCompatible(input: {
  readonly session: SyncSession;
  readonly tokenScope: string | null;
  readonly defaultReadScope: string;
  readonly viewId: string;
  readonly params: JsonObject;
  readonly schemaHash: string;
}): Promise<void> {
  const { session, tokenScope, defaultReadScope, viewId, params, schemaHash } = input;
  await assertScopeCompatible({
    tokenScope,
    defaultReadScope,
    expectedWriteScopeFilters: buildQueryFiltersCore(viewId, session.scopeKey, params),
    expectedAuthzIdentity: buildAuthzIdentityKeyCore(session.principal, session.scopeKey),
    expectedSchemaHash: schemaHash,
    resolveScopeMeta: (scope: string) => session.syncDb.getScopeMeta(scope),
  });
}

interface EntitySyncCfg {
  readonly verb: Extract<CapcliTransportVerb, "query" | "inspect" | "status">;
  readonly viewId: string;
  readonly viewEntry: ViewSpec;
  readonly params: JsonObject;
  readonly principal: string;
  readonly scopeKey: string;
  readonly writeSeq: number;
  readonly effectiveTty: boolean;
  readonly activeBundleSha: string;
  readonly maxBudgetDefault: number;
  readonly next_command: string;
  readonly loadSnapshot: () => Promise<SyncSnapshotPayload>;
  readonly buildData?: ((view_sha256: string, pagination: SyncSnapshotPayload["pagination"]) => JcsObject) | undefined;
}

export async function runEntitySyncCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  cfg: EntitySyncCfg,
): Promise<VerbResult> {
  const hasOut = hasRequestedOutFileCore({ args: input.args, headers: input.headers });
  const viewOpts = {
    ...buildSyncViewOptionsCore(input.sync),
    budget: enforceHeadlessBudget(input.sync.budget, cfg.effectiveTty, hasOut, cfg.maxBudgetDefault),
  };
  const cycle = await runSyncReadCycle(
    {
      session: {
        protocolVer: deps.syncDb.protocolVer,
        principal: cfg.principal,
        scopeKey: cfg.scopeKey,
        crypto: await buildSyncCryptoProvider(deps.syncDbHandle),
        syncDb: deps.syncDbHandle,
        active_bundle_sha: cfg.activeBundleSha,
      },
      viewId: cfg.viewId,
      params: cfg.params,
      currWriteSeq: cfg.writeSeq,
      view: viewOpts,
      sinceToken: input.sync.since,
      haveToken: input.sync.have,
      loadSnapshot: cfg.loadSnapshot,
    },
    cfg.viewEntry,
  );
  const pagination = mergeBoundaryPaginationCore(cycle.frame.json, cycle.pagination, cfg.viewEntry.priority_col, cfg.viewEntry.key_col);
  const sideData: JcsObject = {
    ...(cycle.taint !== undefined ? { taint: cycle.taint } : {}),
    ...(cycle.degraded !== undefined ? { degraded: cycle.degraded } : {}),
    ...(cycle.quarantined_count !== undefined ? { quarantined_count: cycle.quarantined_count } : {}),
    ...(cycle.stale_snapshot !== undefined ? { stale_snapshot: cycle.stale_snapshot } : {}),
  };
  const data = { ...(cfg.buildData ? cfg.buildData(cycle.view_sha256, pagination) : { view: cfg.viewId }), ...sideData };
  return verbOk(cfg.verb, data, cfg.next_command, {
    render_entities: cycle.frame.renderEntities,
    sync_frame:
      cycle.frame.kind === "plan"
        ? undefined
        : {
            kind: cycle.frame.kind,
            token: cycle.frame.token,
            text: withCursorFooterCore(cycle.frame.text, pagination),
            json: withFrameMetaCore(cycle.frame.json, cfg.viewId, pagination, data),
          },
  });
}

export function runQueryEntitySyncCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  cfg: Omit<EntitySyncCfg, "verb" | "writeSeq" | "activeBundleSha" | "maxBudgetDefault" | "next_command"> & {
    readonly verb: Extract<CapcliTransportVerb, "query" | "inspect">;
    readonly meta: { readonly write_seq: number; readonly active_bundle_sha: string | null };
  },
): Promise<VerbResult> {
  const { meta, ...rest } = cfg;
  return runEntitySyncCycle(deps, input, {
    ...rest,
    writeSeq: meta.write_seq,
    activeBundleSha: meta.active_bundle_sha ?? "",
    maxBudgetDefault: TOKEN_CAGE.L3_LEAF_TOKENS,
    next_command: `capcli query ${cfg.viewId}`,
  });
}

const UNCACHEABLE_FAST_VIEWS: readonly string[] = ["caps", "turns"];

interface SinceScopeInput {
  readonly session: SyncSession;
  readonly since: ParsedToken | null;
  readonly scope: string;
  readonly viewId: string;
  readonly params: JsonObject;
  readonly schemaHash: string;
}

async function checkSinceScope(input: SinceScopeInput): Promise<void> {
  const { session, since, scope, viewId, params, schemaHash } = input;
  if (since === null) return;
  await assertSyncScopeCompatible({ session, tokenScope: since.scope, defaultReadScope: scope, viewId, params, schemaHash });
}

function checkHaveAttestation(
  meta: SyncScopeMeta,
  session: SyncSession,
  haveToken: string | undefined,
  entities: readonly JsonObject[],
): boolean {
  if (haveToken === undefined) return true;
  const expected = parseHaveAttestation(haveToken);
  const projected = entities.map((entity) => projectSync(meta.policy, entity, session.crypto));
  const actual = computeAttestation(session.protocolVer, projected, meta.policy.keyField);
  return verifyHaveAttestation(expected, actual);
}

function tryUnchangedFastPath(input: {
  readonly meta: SyncScopeMeta;
  readonly since: ParsedToken | null;
  readonly prevRecord: CachedBaselineRecord | null;
  readonly currWriteSeq: number;
  readonly activeBundleSha: string;
  readonly viewOpts: ViewOptions;
  readonly hasAttestation: boolean;
}): SyncReadCycleResult | null {
  const { meta, since, prevRecord, currWriteSeq, activeBundleSha, viewOpts, hasAttestation } = input;
  if (
    since === null ||
    prevRecord === null ||
    UNCACHEABLE_FAST_VIEWS.includes(meta.viewId) ||
    isStaleBaseline(prevRecord, activeBundleSha) ||
    hasAttestation
  )
    return null;
  const currCas = String(currWriteSeq);
  if (since.cas !== currCas) return null;
  const fast = meta.codec.tryFrameUnchanged({
    scope: meta.scope,
    since,
    currState: prevRecord.state_digest,
    currCas,
    view: viewOpts,
    hasAttestation: false,
  });
  return fast !== null ? { frame: fast, view_sha256: "", pagination: { has_more: false, next_cursor: null } } : null;
}

interface SkipUnchangedInput {
  readonly meta: SyncScopeMeta;
  readonly since: ParsedToken | null;
  readonly prevRecord: CachedBaselineRecord | null;
  readonly prevUsable: boolean;
  readonly currState: string;
  readonly cas: string;
  readonly viewOpts: ViewOptions;
  readonly hasAttestation: boolean;
  readonly haveVerified: boolean;
}

function trySkipUnchangedFrame(input: SkipUnchangedInput): ReturnType<SyncScopeMeta["codec"]["tryFrameUnchanged"]> {
  const { meta, since, prevRecord, prevUsable, currState, cas, viewOpts, hasAttestation, haveVerified } = input;
  if (since === null || (prevRecord !== null && !prevUsable)) return null;
  return meta.codec.tryFrameUnchanged({
    scope: meta.scope,
    since,
    currState,
    currCas: cas,
    view: viewOpts,
    hasAttestation: hasAttestation && haveVerified,
  });
}

function buildPrevFrameState(
  since: ParsedToken | null,
  prevRecord: CachedBaselineRecord | null,
  prevUsable: boolean,
  registry: ReturnType<typeof createFieldsRegistry>,
): {
  readonly state: string;
  readonly cas: string;
  readonly entities: CachedBaselineRecord["entities"];
  readonly viewSig: ParsedToken["viewSig"];
  readonly fieldsRegistry: ReturnType<typeof createFieldsRegistry>;
} | null {
  if (since === null || !prevUsable || prevRecord === null) return null;
  return { state: since.state, cas: since.cas, entities: prevRecord.entities, viewSig: since.viewSig, fieldsRegistry: registry };
}

function buildNextScopeMeta(input: SyncReadCycleInput, meta: SyncScopeMeta, existingScopeMeta: ScopeMetadata | null): ScopeMetadata {
  return {
    scope: meta.scope,
    command: input.viewId,
    canonical_filters: buildQueryFiltersCore(input.viewId, input.session.scopeKey, input.params),
    authz_identity: buildAuthzIdentityKeyCore(input.session.principal, input.session.scopeKey),
    schema_hash: meta.codec.schemaHash,
    ...(existingScopeMeta?.known_fields !== undefined ? { known_fields: existingScopeMeta.known_fields } : {}),
    ...(existingScopeMeta?.issued_views !== undefined ? { issued_views: existingScopeMeta.issued_views } : {}),
  };
}

const sideDataOf = (snapshot: SyncSnapshotPayload): Omit<SyncReadCycleResult, "frame" | "view_sha256" | "pagination"> => ({
  ...(snapshot.taint !== undefined ? { taint: snapshot.taint } : {}),
  ...(snapshot.degraded !== undefined ? { degraded: snapshot.degraded } : {}),
  ...(snapshot.quarantined_count !== undefined ? { quarantined_count: snapshot.quarantined_count } : {}),
  ...(snapshot.stale_snapshot !== undefined ? { stale_snapshot: snapshot.stale_snapshot } : {}),
});

async function runSyncReadCycle(input: SyncReadCycleInput, entry: ViewSpec): Promise<SyncReadCycleResult> {
  const session = input.session;
  const meta = buildSyncScopeMeta({ session, entry, viewId: input.viewId, params: input.params });
  const existingScopeMeta = session.syncDb.getScopeMeta(meta.scope);
  const registry = createFieldsRegistry(existingScopeMeta?.known_fields);
  const viewOpts: ViewOptions = { ...input.view, fields: mergeFenceFieldsCore(input.view.fields, entry), fieldsRegistry: registry };
  const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
  await checkSinceScope({
    session,
    since,
    scope: meta.scope,
    viewId: input.viewId,
    params: input.params,
    schemaHash: meta.codec.schemaHash,
  });
  const prevRecord = since !== null ? session.syncDb.getBaseline(meta.scope, since.state) : null;
  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, session.active_bundle_sha);
  const hasAttestation = input.haveToken !== undefined;
  const fast = tryUnchangedFastPath({
    meta,
    since,
    prevRecord,
    currWriteSeq: input.currWriteSeq,
    activeBundleSha: session.active_bundle_sha,
    viewOpts,
    hasAttestation,
  });
  if (fast !== null) return fast;
  const snapshot = await input.loadSnapshot();
  const currState = meta.codec.hashState(session.protocolVer, snapshot.items);
  const cas = String(snapshot.read_epoch);
  const haveVerified = checkHaveAttestation(meta, session, input.haveToken, snapshot.items);
  const unchanged = trySkipUnchangedFrame({ meta, since, prevRecord, prevUsable, currState, cas, viewOpts, hasAttestation, haveVerified });
  if (unchanged !== null)
    return { frame: unchanged, view_sha256: snapshot.view_sha256, pagination: snapshot.pagination, ...sideDataOf(snapshot) };
  const prev = buildPrevFrameState(since, prevRecord, prevUsable, registry);
  const frame = meta.codec.frame({
    scope: meta.scope,
    prev,
    curr: { state: currState, cas, entities: snapshot.items },
    view: viewOpts,
    forceSnapshot: hasAttestation && !haveVerified,
    hasAttestation: hasAttestation && haveVerified,
  });
  const nextScopeMeta = buildNextScopeMeta(input, meta, existingScopeMeta);
  saveSyncState({
    session,
    scopeMeta: nextScopeMeta,
    fieldsEntry: frame.fieldsEntry,
    state_digest: currState,
    cas,
    entities: snapshot.items,
    read_epoch: snapshot.read_epoch,
  });
  return { frame, view_sha256: snapshot.view_sha256, pagination: snapshot.pagination, ...sideDataOf(snapshot) };
}

function resolveWindowVisible(
  meta: SyncScopeMeta,
  tok: ParsedToken,
  targetKey: string,
  fieldsRegistry: FieldsRegistry,
  entities: readonly EntityRecord[] | null,
): boolean | undefined {
  if (tok.viewSig === null || (tok.viewSig.afterKey === undefined && tok.viewSig.cutKey === undefined)) return undefined;
  if (entities === null) return false;
  return meta.codec.checkWindow({ entities, viewSig: tok.viewSig, fieldsRegistry, targetKey }) === "in";
}

function tryAssertVisible(
  policy: CompiledEntityPolicy<EntityRecord>,
  viewSig: ParsedToken["viewSig"],
  opts: {
    readonly targetKey: string;
    readonly requiredFields: readonly string[];
    readonly fieldsRegistry: FieldsRegistry;
    readonly inWindow: boolean | undefined;
  },
): ViewSigError | null {
  try {
    assertVisible(policy, viewSig, opts);
    return null;
  } catch (err) {
    if (err instanceof ViewSigError) return err;
    throw err;
  }
}

interface DivergenceInput {
  readonly meta: SyncScopeMeta;
  readonly tok: ParsedToken;
  readonly scopeMeta: ScopeMetadata;
  readonly entry: ViewSpec;
  readonly fieldsRegistry: FieldsRegistry;
  readonly prevRecord: CachedBaselineRecord | null;
  readonly currItems: readonly JsonObject[];
  readonly currState: string;
  readonly currentCas: string;
  readonly read_epoch: number;
  readonly session: SyncSession;
  readonly code: DiagnosticCode;
  readonly message: string;
}

function buildDivergenceResult(input: DivergenceInput): EmitPreFlightResult {
  const { meta, tok, scopeMeta, entry, fieldsRegistry, prevRecord, currItems, currState, currentCas, read_epoch, session, code, message } =
    input;
  const prev =
    prevRecord !== null && !isStaleBaseline(prevRecord, session.active_bundle_sha) && tok.viewSig !== null
      ? { state: tok.state, cas: tok.cas, entities: prevRecord.entities, viewSig: tok.viewSig, fieldsRegistry }
      : null;
  const view: ViewOptions = {
    format: "compact",
    fields: mergeFenceFieldsCore(
      tok.viewSig?.fieldsTag !== undefined
        ? (decodeFieldsTag(meta.policy.knownPaths, tok.viewSig.fieldsTag, fieldsRegistry) ?? undefined)
        : undefined,
      entry,
    ),
    fieldsRegistry,
  };
  const divFrame = meta.codec.frame({
    scope: scopeMeta.scope,
    prev,
    curr: { state: currState, cas: currentCas, entities: currItems },
    view,
    forceSnapshot: false,
    hasAttestation: false,
  });
  saveSyncState({
    session,
    scopeMeta,
    fieldsEntry: divFrame.fieldsEntry,
    state_digest: currState,
    cas: currentCas,
    entities: currItems,
    read_epoch,
  });
  return { ok: false, code, message, divergenceText: divFrame.text, nextToken: divFrame.token };
}

function buildEmitWindow(
  tok: ParsedToken,
  entry: ViewSpec,
): { readonly key_cell?: string; readonly after_key?: string; readonly cut_key?: string } | undefined {
  if (tok.viewSig?.afterKey === undefined && tok.viewSig?.cutKey === undefined) return undefined;
  return {
    ...(entry.key_cell !== undefined ? { key_cell: entry.key_cell } : {}),
    ...(tok.viewSig.afterKey !== undefined ? { after_key: tok.viewSig.afterKey } : {}),
    ...(tok.viewSig.cutKey !== undefined ? { cut_key: tok.viewSig.cutKey } : {}),
  };
}

function buildEmitViewFence(
  tok: ParsedToken,
  scopeMeta: ScopeMetadata,
  entry: ViewSpec,
  params: JsonObject,
  resultSha256: string | undefined,
): ViewFenceSpec | undefined {
  if (resultSha256 === undefined || isDefaultViewIdCore(scopeMeta.command)) return undefined;
  const window = buildEmitWindow(tok, entry);
  return { view_id: scopeMeta.command, params, expected_result_sha256: resultSha256, ...(window !== undefined ? { window } : {}) };
}

function resolveDivergenceCodeMessage(input: {
  readonly visErr: ViewSigError | null;
  readonly targetVisible: boolean;
  readonly tok: ParsedToken;
  readonly currentCas: string;
  readonly targetKey: string;
  readonly command: string;
}): { readonly code: DiagnosticCode; readonly message: string } {
  const { visErr, targetVisible, tok, currentCas, targetKey, command } = input;
  if (visErr !== null) return { code: mapViewSigCode(visErr.code), message: visErr.message };
  if (targetVisible) return { code: DiagCode.E_STALE_FENCE, message: `fenced state drifted from ${tok.cas} to ${currentCas}` };
  return { code: DiagCode.E_HIDDEN_TARGET, message: `target ${targetKey} not visible in fenced view ${command}` };
}

interface CheckEmitIfStateInput {
  readonly session: SyncSession;
  readonly tok: ParsedToken;
  readonly scopeMeta: ScopeMetadata;
  readonly entry: ViewSpec;
  readonly params: JsonObject;
  readonly targetKey: string;
  readonly requiredFields: readonly string[];
  readonly currentCas: string;
  readonly loadSnapshot: () => Promise<SyncSnapshotPayload>;
}

export async function checkEmitIfState(input: CheckEmitIfStateInput): Promise<EmitPreFlightResult> {
  const { session, tok, scopeMeta, entry, params, targetKey, requiredFields, currentCas, loadSnapshot } = input;
  const { protocolVer, scopeKey, syncDb } = session;
  const meta = buildSyncScopeMeta({ session, entry, viewId: scopeMeta.command, params });
  await assertSyncScopeCompatible({
    session,
    tokenScope: tok.scope,
    defaultReadScope: meta.scope,
    viewId: scopeMeta.command,
    params,
    schemaHash: meta.codec.schemaHash,
  });
  const fieldsRegistry = createFieldsRegistry(scopeMeta.known_fields);
  const prevRecord = syncDb.getBaseline(scopeMeta.scope, tok.state);
  const snap = await loadSnapshot();
  const currState = meta.codec.hashState(protocolVer, snap.items);
  const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, snap.items);
  const visErr = tryAssertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
  const targetVisible = snap.items.some((item) => String(item[entry.key_col] ?? "") === targetKey);
  if (currState.startsWith(tok.state) && visErr === null && targetVisible) {
    const viewFence = buildEmitViewFence(tok, scopeMeta, entry, params, snap.result_sha256);
    return { ok: true, scopeKey, scopeMeta, ...(viewFence !== undefined ? { viewFence } : {}) };
  }
  const { code, message } = resolveDivergenceCodeMessage({ visErr, targetVisible, tok, currentCas, targetKey, command: scopeMeta.command });
  return buildDivergenceResult({
    meta,
    tok,
    scopeMeta,
    entry,
    fieldsRegistry,
    prevRecord,
    currItems: snap.items,
    currState,
    currentCas,
    read_epoch: snap.read_epoch,
    session,
    code,
    message,
  });
}
