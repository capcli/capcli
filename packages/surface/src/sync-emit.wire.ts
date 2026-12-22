import type { DiagnosticCode, RegistryViewEntry, ViewFenceSpec } from "@capcli/protocol";
import type { ViewOptions } from "@dyffr/codec";
import {
  type CompiledEntityPolicy,
  type CryptoProvider,
  type EntityRecord,
  type FieldsRegistry,
  type JsonObject,
  type ParsedToken,
  type ProtocolVersion,
  type ScopeMetadata,
  ViewSigError,
} from "@dyffr/contracts";
import { assertScopeCompatible, assertVisible, createFieldsRegistry, decodeFieldsTag } from "@dyffr/viewsig";
import { isDefaultViewIdCore } from "./default-views.core.js";
import type { CachedBaselineRecord, EmitPreFlightResult, SyncDbHandle, SyncScopeMeta, SyncSnapshotPayload } from "./dyffr.types.js";
import { mapViewSigCodeCore } from "./error-map.core.js";
import { buildAuthzIdentityKeyCore, buildQueryFiltersCore, mergeFenceFieldsCore } from "./sync-cache.core.js";
import { buildSyncScopeMeta, isStaleBaseline, saveSyncState } from "./sync-scope.wire.js";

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

function buildDivergenceResult(
  meta: SyncScopeMeta,
  tok: ParsedToken,
  scopeMeta: ScopeMetadata,
  entry: RegistryViewEntry,
  fieldsRegistry: FieldsRegistry,
  prevRecord: CachedBaselineRecord | null,
  currItems: readonly JsonObject[],
  currState: string,
  currentCas: string,
  readEpoch: number,
  activeBundleSha: string,
  syncDb: SyncDbHandle,
  code: DiagnosticCode,
  message: string,
): EmitPreFlightResult {
  const prev =
    prevRecord !== null && !isStaleBaseline(prevRecord, activeBundleSha) && tok.viewSig !== null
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
  saveSyncState(syncDb, scopeMeta, divFrame.fieldsEntry, currState, currentCas, currItems, readEpoch, activeBundleSha);
  return { ok: false, code, message, divergenceText: divFrame.text, nextToken: divFrame.token };
}

function buildEmitWindow(
  tok: ParsedToken,
  entry: RegistryViewEntry,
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
  entry: RegistryViewEntry,
  params: JsonObject,
  resultSha256: string | undefined,
): ViewFenceSpec | undefined {
  if (resultSha256 === undefined || isDefaultViewIdCore(scopeMeta.command)) return undefined;
  const window = buildEmitWindow(tok, entry);
  return {
    view_id: scopeMeta.command,
    params,
    expected_result_sha256: resultSha256,
    ...(window !== undefined ? { window } : {}),
  };
}

function resolveDivergenceCodeMessage(
  visErr: ViewSigError | null,
  targetVisible: boolean,
  tok: ParsedToken,
  currentCas: string,
  targetKey: string,
  command: string,
): { readonly code: DiagnosticCode; readonly message: string } {
  if (visErr !== null) return { code: mapViewSigCodeCore(visErr.code), message: visErr.message };
  if (targetVisible) return { code: "E_STALE_FENCE", message: `fenced state drifted from ${tok.cas} to ${currentCas}` };
  return { code: "E_HIDDEN_TARGET", message: `target ${targetKey} not visible in fenced view ${command}` };
}

export async function checkEmitIfState(
  protocolVer: ProtocolVersion,
  tok: ParsedToken,
  scopeMeta: ScopeMetadata,
  entry: RegistryViewEntry,
  principal: string,
  scopeKey: string,
  params: JsonObject,
  crypto: CryptoProvider,
  targetKey: string,
  requiredFields: readonly string[],
  currentCas: string,
  activeBundleSha: string,
  syncDb: SyncDbHandle,
  loadSnapshot: () => SyncSnapshotPayload,
): Promise<EmitPreFlightResult> {
  const meta = buildSyncScopeMeta(protocolVer, entry, scopeMeta.command, principal, scopeKey, params, crypto);
  await assertScopeCompatible({
    tokenScope: tok.scope,
    defaultReadScope: meta.scope,
    expectedWriteScopeFilters: buildQueryFiltersCore(scopeMeta.command, scopeKey, params),
    expectedAuthzIdentity: buildAuthzIdentityKeyCore(principal, scopeKey),
    expectedSchemaHash: meta.codec.schemaHash,
    resolveScopeMeta: (s) => syncDb.getScopeMeta(s),
  });
  const fieldsRegistry = createFieldsRegistry(scopeMeta.known_fields);
  const prevRecord = syncDb.getBaseline(scopeMeta.scope, tok.state);
  const snap = loadSnapshot();
  const currState = meta.codec.hashState(protocolVer, snap.items);
  const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, snap.items);
  const visErr = tryAssertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
  const targetVisible = snap.items.some((item) => String(item[entry.key_col] ?? "") === targetKey);
  if (currState.startsWith(tok.state) && visErr === null && targetVisible) {
    const viewFence = buildEmitViewFence(tok, scopeMeta, entry, params, snap.resultSha256);
    return { ok: true, scopeKey, scopeMeta, ...(viewFence !== undefined ? { viewFence } : {}) };
  }
  const { code, message } = resolveDivergenceCodeMessage(visErr, targetVisible, tok, currentCas, targetKey, scopeMeta.command);
  return buildDivergenceResult(
    meta,
    tok,
    scopeMeta,
    entry,
    fieldsRegistry,
    prevRecord,
    snap.items,
    currState,
    currentCas,
    snap.readEpoch,
    activeBundleSha,
    syncDb,
    code,
    message,
  );
}
