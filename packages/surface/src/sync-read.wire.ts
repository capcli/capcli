import type { ViewSpec } from "@capcli/protocol";
import { type ViewOptions, projectSync } from "@dyffr/codec";
import type { JsonObject, ParsedToken, ScopeMetadata } from "@dyffr/contracts";
import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
import { createFieldsRegistry, parseToken } from "@dyffr/viewsig";
import { mergeFenceFieldsCore } from "./sync-entity-policy.core.js";
import { buildAuthzIdentityKeyCore, buildQueryFiltersCore } from "./sync-scope-meta.core.js";
import { assertSyncScopeCompatible, buildSyncScopeMeta, isStaleBaseline, saveSyncState } from "./sync-scope.wire.js";
import type {
  CachedBaselineRecord,
  SyncReadCycleInput,
  SyncReadCycleResult,
  SyncScopeMeta,
  SyncSession,
  SyncSnapshotPayload,
} from "./transport.types.js";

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

export async function runSyncReadCycle(input: SyncReadCycleInput, entry: ViewSpec): Promise<SyncReadCycleResult> {
  const session = input.session;
  const meta = buildSyncScopeMeta({ session, entry, viewId: input.viewId, params: input.params });
  const existingScopeMeta = session.syncDb.getScopeMeta(meta.scope);
  const registry = createFieldsRegistry(existingScopeMeta?.known_fields);
  const viewOpts: ViewOptions = {
    ...input.view,
    fields: mergeFenceFieldsCore(input.view.fields, entry),
    fieldsRegistry: registry,
  };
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
  const unchanged = trySkipUnchangedFrame({
    meta,
    since,
    prevRecord,
    prevUsable,
    currState,
    cas,
    viewOpts,
    hasAttestation,
    haveVerified,
  });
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
